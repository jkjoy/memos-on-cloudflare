import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Env, UserPayload } from "../types";
import { createAccessToken, createRefreshToken, verifyRefreshToken } from "../auth/jwt";
import { hashPassword, verifyPassword } from "../auth/password";
import { exchangeOAuthCode } from "../auth/oauth";
import { authOptional, authRequired } from "../middleware/auth";
import { findUserByUsername, findUserById, createUser, countUsers } from "../db/user";
import type { UserRow } from "../db/user";
import * as settingDB from "../db/setting";
import { createErrorBody } from "../error";
import { extractIdentityProviderUid } from "../idp";
import { formatUser } from "./users";

type AuthApp = { Bindings: Env; Variables: { user: UserPayload } };

export const authRoutes = new Hono<AuthApp>();

const REFRESH_COOKIE_NAME = "memos_refresh";
const SESSION_HINT_COOKIE_NAME = "memos_session_hint";
const SESSION_COOKIE_PATH = "/";
const SESSION_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const SESSION_COOKIE_OPTIONS = {
  secure: true,
  sameSite: "Lax" as const,
  path: SESSION_COOKIE_PATH,
};

function setSessionCookies(c: Context<AuthApp>, refreshToken: string) {
  setCookie(c, REFRESH_COOKIE_NAME, refreshToken, {
    ...SESSION_COOKIE_OPTIONS,
    httpOnly: true,
    maxAge: SESSION_COOKIE_MAX_AGE,
  });
  setCookie(c, SESSION_HINT_COOKIE_NAME, "1", {
    ...SESSION_COOKIE_OPTIONS,
    maxAge: SESSION_COOKIE_MAX_AGE,
  });
}

function clearSessionCookies(c: Context<AuthApp>) {
  deleteCookie(c, REFRESH_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
  deleteCookie(c, SESSION_HINT_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
}

const getGeneralSetting = async (db: D1Database) => {
  const setting = await settingDB.getInstanceSetting(db, "GENERAL");
  if (!setting) {
    return {};
  }

  try {
    return JSON.parse(setting.value) || {};
  } catch {
    return {};
  }
};

function toISODateTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function tokenResponse(c: Context<AuthApp>, accessToken: string, expiresAt: number) {
  const accessTokenExpireTime = toISODateTime(expiresAt);
  return {
    accessToken,
    accessTokenExpireTime,
    ...(c.req.path.startsWith("/api/v1/") ? {
      expiresAt: accessTokenExpireTime,
      expiresAtSeconds: expiresAt,
      accessTokenExpiresAt: accessTokenExpireTime,
    } : {}),
  };
}

async function establishSession(c: Context<AuthApp>, user: UserRow) {
  const payload: UserPayload = { id: user.id, username: user.username, role: user.role, status: user.row_status };
  const tokenId = crypto.randomUUID();
  const { token: refreshToken, expiresAt: refreshExpiresAt } = await createRefreshToken(payload, tokenId, c.env.JWT_SECRET);
  const { token: accessToken, expiresAt } = await createAccessToken(payload, c.env.JWT_SECRET);
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM auth_session WHERE expires_ts <= ?").bind(Math.floor(Date.now() / 1000)),
    db.prepare("INSERT INTO auth_session (token_id, user_id, expires_ts) VALUES (?, ?, ?)").bind(tokenId, user.id, refreshExpiresAt),
  ]);
  setSessionCookies(c, refreshToken);
  const legacy = c.req.path.startsWith("/api/v1/");
  const formattedUser = formatUser(user, { includeEmail: true, legacy });
  return {
    ...(legacy ? formattedUser : {}),
    user: formattedUser,
    ...tokenResponse(c, accessToken, expiresAt),
  };
}

async function buildCurrentUserResponse(db: D1Database, userId: number, legacy = true) {
  const user = await findUserById(db, userId);
  if (!user) {
    return null;
  }

  const formattedUser = formatUser(user, { includeEmail: true, legacy });
  return {
    user: formattedUser,
    ...formattedUser,
  };
}

authRoutes.post("/signin", async (c) => {
  const body = await c.req.json();
  const legacy = c.req.path.startsWith("/api/v1/");

  let user: Awaited<ReturnType<typeof findUserByUsername>>;

  const sso = body.ssoCredentials ?? body.sso_credentials ?? (body.credentials?.case === "ssoCredentials" ? body.credentials.value : undefined);
  if (sso) {
    const idpUid = extractIdentityProviderUid(sso.identityProvider ?? sso.identity_provider ?? sso.idpName);
    const code = sso.code;
    const redirectUri = sso.redirectUri ?? sso.redirect_uri;
    const codeVerifier = sso.codeVerifier ?? sso.code_verifier;
    if (!idpUid || !code) {
      return c.json({ error: "Missing IDP name or authorization code" }, 400);
    }

    let oauthUser;
    try {
      oauthUser = await exchangeOAuthCode(c.env.DB, idpUid, code, redirectUri, codeVerifier);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to authenticate with identity provider";
      console.error("Failed to exchange OAuth code during sign-in:", error);
      const status =
        message.includes("Identity provider not found") ||
        message.includes("configuration is incomplete") ||
        message.includes("Token exchange failed") ||
        message.includes("OAuth error:") ||
        message.includes("No access_token") ||
        message.includes("User info request failed") ||
        message.includes("Could not extract user identifier") ||
        message.includes("does not match the allowed pattern")
          ? 400
          : 500;
      return c.json(createErrorBody(message), status);
    }

    const identity = await c.env.DB.prepare(
      "SELECT * FROM user_identity WHERE provider = ? AND extern_uid = ?"
    ).bind(idpUid, oauthUser.identifier).first<{ user_id: number }>();

    if (identity) {
      user = await findUserById(c.env.DB, identity.user_id);
    } else {
      const generalSetting = await getGeneralSetting(c.env.DB);
      if (await countUsers(c.env.DB) > 0 && generalSetting.disallowUserRegistration) {
        return c.json(createErrorBody("User registration is disabled", { errorKey: "message.user-registration-disabled" }), 403);
      }
      let username = sanitizeUsername(oauthUser.identifier);
      const existing = await findUserByUsername(c.env.DB, username);
      if (existing) {
        username = username + "_" + crypto.randomUUID().slice(0, 6);
      }

      const userCount = await countUsers(c.env.DB);
      const role = userCount === 0 ? "ADMIN" : "USER";
      const randomPassword = await hashPassword(crypto.randomUUID());

      user = await createUser(c.env.DB, { username, passwordHash: randomPassword, role });

      if (oauthUser.email || oauthUser.displayName || oauthUser.avatarUrl) {
        const updates: string[] = [];
        const params: string[] = [];
        if (oauthUser.email) { updates.push("email = ?"); params.push(oauthUser.email); }
        if (oauthUser.displayName) { updates.push("nickname = ?"); params.push(oauthUser.displayName); }
        if (oauthUser.avatarUrl) { updates.push("avatar_url = ?"); params.push(oauthUser.avatarUrl); }
        if (updates.length > 0) {
          await c.env.DB.prepare(`UPDATE user SET ${updates.join(", ")} WHERE id = ?`).bind(...params, user!.id).run();
          user = await findUserById(c.env.DB, user!.id);
        }
      }

      await c.env.DB.prepare(
        "INSERT INTO user_identity (user_id, provider, extern_uid) VALUES (?, ?, ?)"
      ).bind(user!.id, idpUid, oauthUser.identifier).run();
    }

    if (!user) {
      return c.json({ error: "Failed to find or create user" }, 500);
    }
  } else {
    const credentials = body.passwordCredentials ?? body.password_credentials ?? body.credentials?.value ?? body;
    const { username, password } = credentials;
    if (typeof username !== "string" || !username || typeof password !== "string" || !password) {
      return c.json({ error: "Username and password required" }, 400);
    }

    const generalSetting = await getGeneralSetting(c.env.DB);
    if (legacy && generalSetting.disallowPasswordAuth) {
      return c.json(createErrorBody("Password authentication is disabled", { errorKey: "message.password-auth-disabled" }), 403);
    }

    user = await findUserByUsername(c.env.DB, username);
    if (!user || !await verifyPassword(password, user.password_hash)) {
      return c.json({ error: legacy ? "Invalid credentials" : "unmatched username and password" }, legacy ? 401 : 400);
    }

    if (user.row_status !== "NORMAL") {
      return c.json({ error: "User is archived" }, 403);
    }

    if (generalSetting.disallowPasswordAuth && user.role !== "ADMIN") {
      return c.json(createErrorBody("Password authentication is disabled", { errorKey: "message.password-auth-disabled" }), 403);
    }
  }

  if (user!.row_status !== "NORMAL") {
    return c.json({ error: "User is archived" }, 403);
  }

  return c.json(await establishSession(c, user!));
});

function sanitizeUsername(identifier: string): string {
  return identifier.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 32) || "user";
}

authRoutes.post("/signup", async (c) => {
  const body = await c.req.json<{ username: string; password: string }>();
  const { username, password } = body;

  if (!username || !password) {
    return c.json({ error: "Username and password required" }, 400);
  }

  if (password.length < 6) {
    return c.json({ error: "Password must be at least 6 characters" }, 400);
  }

  const existing = await findUserByUsername(c.env.DB, username);
  if (existing) {
    return c.json({ error: "Username already taken" }, 409);
  }

  const userCount = await countUsers(c.env.DB);
  const role = userCount === 0 ? "ADMIN" : "USER";

  if (userCount > 0) {
    const generalSetting = await getGeneralSetting(c.env.DB);
    if (generalSetting.disallowUserRegistration || generalSetting.disallowPasswordAuth) {
      return c.json(createErrorBody("User registration is disabled", { errorKey: "message.user-registration-disabled" }), 403);
    }
  }

  const passwordHash = await hashPassword(password);
  const user = await createUser(c.env.DB, { username, passwordHash, role });

  return c.json(await establishSession(c, user));
});

authRoutes.post("/signout", async (c) => {
  const refreshToken = getCookie(c, REFRESH_COOKIE_NAME);
  if (refreshToken) {
    const claims = await verifyRefreshToken(refreshToken, c.env.JWT_SECRET).catch(() => null);
    if (claims?.tid) {
      const userId = Number(claims.sub);
      if (claims.sessionVersion === 2) {
        await c.env.DB.prepare("DELETE FROM auth_session WHERE token_id = ? AND user_id = ?").bind(claims.tid, userId).run();
      } else {
        await c.env.DB.prepare(`INSERT INTO auth_session (token_id, user_id, expires_ts)
          SELECT ?, id, ? FROM user WHERE id = ? ON CONFLICT(token_id) DO NOTHING`)
          .bind(`legacy:${claims.tid}`, claims.exp, userId).run();
      }
    }
  }
  clearSessionCookies(c);
  return c.json({});
});

authRoutes.post("/refresh", async (c) => {
  const refreshToken = getCookie(c, REFRESH_COOKIE_NAME);
  if (!refreshToken) {
    clearSessionCookies(c);
    return c.json({ error: "No refresh token" }, 401);
  }

  const claims = await verifyRefreshToken(refreshToken, c.env.JWT_SECRET).catch(() => null);
  const user = claims?.tid && await findUserById(c.env.DB, Number(claims.sub));
  if (!claims?.tid || !user || user.row_status !== "NORMAL") {
    clearSessionCookies(c);
    return c.json({ error: "Invalid refresh token" }, 401);
  }
  const payload: UserPayload = { id: user.id, username: user.username, role: user.role, status: user.row_status };
  const tokenId = crypto.randomUUID();
  const replacement = await createRefreshToken(payload, tokenId, c.env.JWT_SECRET);
  const { token: accessToken, expiresAt } = await createAccessToken(payload, c.env.JWT_SECRET);
  const db = c.env.DB;
  let rotated: D1Result;
  if (claims.sessionVersion === 2) {
    rotated = await db.prepare("UPDATE auth_session SET token_id = ?, expires_ts = ? WHERE token_id = ? AND user_id = ? AND expires_ts > ?")
      .bind(tokenId, replacement.expiresAt, claims.tid, user.id, Math.floor(Date.now() / 1000)).run();
  } else {
    // Cookies issued before sessions were persisted can be exchanged once.
    [rotated] = await db.batch([
      db.prepare("INSERT INTO auth_session (token_id, user_id, expires_ts) VALUES (?, ?, ?) ON CONFLICT(token_id) DO NOTHING")
        .bind(`legacy:${claims.tid}`, user.id, claims.exp),
      db.prepare("INSERT INTO auth_session (token_id, user_id, expires_ts) SELECT ?, ?, ? WHERE changes() = 1")
        .bind(tokenId, user.id, replacement.expiresAt),
    ]);
  }
  if (!rotated.meta.changes) return c.json({ error: "Invalid or revoked refresh token" }, 401);
  setSessionCookies(c, replacement.token);
  return c.json(tokenResponse(c, accessToken, expiresAt));
});

authRoutes.get("/me", authOptional, async (c) => {
  const currentUser = c.get("user");
  const legacy = c.req.path.startsWith("/api/v1/");
  const response = currentUser && await buildCurrentUserResponse(c.env.DB, currentUser.id, legacy);
  if (!response) {
    clearSessionCookies(c);
    return c.json({ code: 16, message: "user not found", details: [] }, 401);
  }

  return c.json(legacy ? response : { user: response.user });
});

authRoutes.get("/status", authRequired, async (c) => {
  const currentUser = c.get("user");
  const response = await buildCurrentUserResponse(c.env.DB, currentUser.id);
  if (!response) {
    return c.json({ error: "User not found" }, 404);
  }

  return c.json({
    ok: true,
    authenticated: true,
    ...response,
  });
});

authRoutes.post("/status", authRequired, async (c) => {
  const currentUser = c.get("user");
  const response = await buildCurrentUserResponse(c.env.DB, currentUser.id);
  if (!response) {
    return c.json({ error: "User not found" }, 404);
  }

  return c.json({
    ok: true,
    authenticated: true,
    ...response,
  });
});

authRoutes.get("/sessions/current", authRequired, async (c) => {
  const currentUser = c.get("user");
  const response = await buildCurrentUserResponse(c.env.DB, currentUser.id);
  if (!response) {
    return c.json({ error: "User not found" }, 404);
  }

  return c.json({
    session: {
      user: response.user,
    },
    ...response,
  });
});

const methodNotAllowed = (c: any) =>
  c.json({ code: 12, message: "Method Not Allowed", details: [] }, 405);

authRoutes.all("/signin", methodNotAllowed);
authRoutes.all("/signup", methodNotAllowed);
authRoutes.all("/signout", methodNotAllowed);
authRoutes.all("/refresh", methodNotAllowed);
authRoutes.all("/me", methodNotAllowed);
authRoutes.all("/status", methodNotAllowed);
authRoutes.all("/sessions/current", methodNotAllowed);
