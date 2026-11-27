import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Env, UserPayload } from "../types";
import { authRequired, authOptional } from "../middleware/auth";
import * as userDB from "../db/user";
import * as settingDB from "../db/setting";
import * as memoDB from "../db/memo";
import * as webhookDB from "../db/webhook";
import { hashPassword } from "../auth/password";
import { generatePAT, hashPAT } from "../auth/pat";
import { exchangeOAuthCode } from "../auth/oauth";
import { createErrorBody } from "../error";
import { buildIdentityProviderName, extractIdentityProviderUid } from "../idp";
import { deleteCachedKeys, getCachedJson, putCachedJson } from "../cache";
import { generateWebhookSigningSecret, getWebhookSecretValidationError, getWebhookUrlValidationError, normalizeWebhookUrl } from "../webhook";
import { buildMemoFilterWhere, MemoFilterError } from "../filter/memo-filter";
import { memoViewRoutes } from "./shortcuts";
import { memoImportRoutes } from "./memo-transfer";
import { isEmailAddress } from "../smtp";
import { verifyRefreshToken } from "../auth/jwt";
import { countUserMemos, getUserLimits, sumUserStorage } from "../db/usage";

type UserApp = { Bindings: Env; Variables: { user: UserPayload } };

export const userRoutes = new Hono<UserApp>();
userRoutes.route("/", memoViewRoutes);

function isLegacy(c: Context<UserApp>) {
  return c.req.path.startsWith("/api/v1/");
}

function maskedFields<T extends Record<string, any>>(c: Context<UserApp>, body: T, fieldDefaults: Record<string, unknown>): T {
  const mask = c.req.query("updateMask");
  if (!mask || isLegacy(c)) return body;
  return Object.fromEntries(mask.split(",").flatMap((path) => {
    const field = path.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    return Object.hasOwn(fieldDefaults, field) ? [[field, body[field] ?? fieldDefaults[field]]] : [];
  })) as T;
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

export function formatUser(user: userDB.UserRow, options: { includeEmail?: boolean; legacy?: boolean } = {}) {
  const legacy = options.legacy ?? true;
  return {
    name: `users/${user.username}`,
    username: user.username,
    role: user.role,
    displayName: user.nickname,
    email: options.includeEmail ? user.email : "",
    avatarUrl: user.avatar_url,
    description: user.description,
    state: user.row_status,
    createTime: new Date(user.created_ts * 1000).toISOString(),
    updateTime: new Date(user.updated_ts * 1000).toISOString(),
    ...(legacy ? { id: user.id, nickname: user.nickname, rowStatus: user.row_status } : {}),
  };
}

function formatPersonalAccessToken(username: string, token: {
  hash: string;
  description?: string;
  createdAt?: string;
  expiresAt?: string | null;
  lastUsedAt?: string;
}) {
  return {
    name: `users/${username}/personalAccessTokens/${token.hash}`,
    description: token.description || "",
    createdAt: token.createdAt || new Date().toISOString(),
    expiresAt: token.expiresAt || undefined,
    lastUsedAt: token.lastUsedAt || undefined,
    hash: token.hash,
    createTime: token.createdAt,
    expireTime: token.expiresAt || undefined,
    lastUseTime: token.lastUsedAt,
  };
}

const USER_STATS_CACHE_SCOPES = ["public", "authenticated", "owner"] as const;

function getUserStatsCacheKeys(username: string) {
  return [
    `user:stats:${username}`,
    ...USER_STATS_CACHE_SCOPES.map((scope) => `user:stats:${username}:${scope}`),
  ];
}

function getUserStatsVisibilityScope(targetUserId: number, currentUser: UserPayload | undefined) {
  if (currentUser?.id === targetUserId) {
    return "owner";
  }
  return currentUser ? "authenticated" : "public";
}

function appendStatsVisibilityFilter(conditions: string[], targetUserId: number, currentUser: UserPayload | undefined) {
  const scope = getUserStatsVisibilityScope(targetUserId, currentUser);
  if (scope === "public") {
    conditions.push("visibility = 'PUBLIC'");
  } else if (scope === "authenticated") {
    conditions.push("visibility IN ('PUBLIC', 'PROTECTED')");
  }
  return scope;
}

// List users
userRoutes.get("/", authOptional, async (c) => {
  const currentUser = c.get("user");
  const includeEmail = currentUser?.role === "ADMIN";
  if (isLegacy(c)) {
    const users = await userDB.listUsers(c.env.DB, { rowStatus: "NORMAL" });
    return c.json({ users: users.map((user) => formatUser(user, { includeEmail })), nextPageToken: "", totalSize: users.length });
  }
  if (!currentUser) return c.json({ error: "Authentication required" }, 401);
  if (!includeEmail) return c.json({ error: "Admin only" }, 403);
  const filter = c.req.query("filter");
  let users: userDB.UserRow[];
  if (filter) {
    const match = /^username\s*==\s*(["'])([a-zA-Z0-9-]+)\1$/.exec(filter.trim());
    if (!match) return c.json({ error: "Unsupported user filter" }, 400);
    users = await userDB.findUsersByUsernames(c.env.DB, [match[2]]);
  } else {
    users = await userDB.listUsers(c.env.DB);
  }
  const page = getPage(c);
  if (!page) return c.json({ error: "Invalid page size or token" }, 400);
  return c.json({
    users: users.slice(page.offset, page.end).map((user) => formatUser(user, { includeEmail, legacy: false })),
    nextPageToken: page.end < users.length ? String(page.end) : "",
  });
});

function getPage(c: Context<UserApp>) {
  const size = Number(c.req.query("pageSize") || 50);
  const offset = Number(c.req.query("pageToken") || 0);
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0) return undefined;
  return { offset, end: offset + Math.min(size || 50, 1000) };
}

// Batch get users
export async function batchGetUsers(c: Context<UserApp>) {
  if (!isLegacy(c) && !c.get("user") && !await memoDB.allowsAnonymousMemoAccess(c.env.DB)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  const body = await c.req.json<{ usernames?: string[]; names?: string[] }>();
  const names = (body.names ?? []).filter(Boolean);
  if (names.length > 100 || names.some((name) => !/^users\/[^/]+$/.test(name))) {
    return c.json({ error: "Invalid or too many user names" }, 400);
  }
  const usernames = body.usernames ?? [...new Set(names.map((name) => name.slice("users/".length)))];
  const users = (await userDB.findUsersByUsernames(c.env.DB, usernames)).filter((user) => user.row_status === "NORMAL");
  return c.json({ users: users.map((user) => formatUser(user, { legacy: isLegacy(c) })) });
}
userRoutes.post("/batchGet", authOptional, batchGetUsers);
userRoutes.route("/", memoImportRoutes);

type MemoStatsRow = {
  creator_id: number;
  uid: string;
  created_ts: number;
  updated_ts: number;
  payload: string;
  pinned: number;
};

function formatUserStats(username: string, memos: MemoStatsRow[]) {
  const tagCounts: Record<string, number> = Object.create(null);
  const memoTypeStats = { linkCount: 0, codeCount: 0, todoCount: 0, undoCount: 0 };
  for (const memo of memos) {
    const payload = JSON.parse(memo.payload);
    for (const tag of new Set<string>(payload.tags ?? [])) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
    if (payload.property?.hasLink) memoTypeStats.linkCount++;
    if (payload.property?.hasCode) memoTypeStats.codeCount++;
    if (payload.property?.hasTaskList) memoTypeStats.todoCount++;
    if (payload.property?.hasIncompleteTask || payload.property?.hasIncompleteTasks) memoTypeStats.undoCount++;
  }
  return {
    name: `users/${username}/stats`,
    totalMemoCount: memos.length,
    memoTypeStats,
    tagCounts,
    pinnedMemos: memos.filter((memo) => memo.pinned).map((memo) => `memos/${memo.uid}`),
    memoCreatedTimestamps: memos.map((memo) => new Date(memo.created_ts * 1000).toISOString()),
    memoUpdatedTimestamps: memos.map((memo) => new Date(memo.updated_ts * 1000).toISOString()),
  };
}

async function getOfficialStats(c: Context<UserApp>, username: string, list: boolean) {
  const caller = c.get("user");
  const target = list && username === "-" ? undefined : await userDB.findUserByUsername(c.env.DB, username);
  if (target === null) return c.json({ error: "User not found" }, 404);
  const state = list ? c.req.query("state") : undefined;
  if (state && !["NORMAL", "ARCHIVED", "STATE_UNSPECIFIED", "0", "1", "2"].includes(state)) {
    return c.json({ error: "Invalid memo state" }, 400);
  }
  const archived = state === "ARCHIVED" || state === "2";
  if (archived && !caller) return c.json({ userStats: [] });
  const conditions = ["memo.row_status = ?"];
  const params: unknown[] = [archived ? "ARCHIVED" : "NORMAL"];
  if (archived && caller) {
    conditions.push("memo.creator_id = ?");
    params.push(caller.id);
  }
  if (target) {
    conditions.push("memo.creator_id = ?");
    params.push(target.id);
  }
  if (!caller && !await memoDB.allowsAnonymousMemoAccess(c.env.DB)) return c.json({ error: "Authentication required" }, 401);
  const readable = memoDB.readableMemoCondition(caller);
  conditions.push(readable.sql);
  params.push(...readable.params);
  const filter = c.req.query("filter");
  if (filter) {
    try {
      const compiled = await buildMemoFilterWhere(c.env.DB, filter);
      conditions.push(`(${compiled.sql})`);
      params.push(...compiled.params);
    } catch (error) {
      if (!(error instanceof MemoFilterError)) throw error;
      return c.json({ error: error.message }, 400);
    }
  }
  const { results } = await c.env.DB.prepare(
    `SELECT memo.creator_id, memo.uid, memo.created_ts, memo.updated_ts, memo.payload, memo.pinned, user.username
     FROM memo JOIN user ON user.id = memo.creator_id WHERE ${conditions.join(" AND ")}
     ORDER BY memo.created_ts DESC, memo.id DESC`
  ).bind(...params).all<MemoStatsRow & { username: string }>();
  if (!list) {
    const storage = target && caller?.id === target.id
      ? await c.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM attachment WHERE creator_id = ?").bind(target.id).first<{ bytes: number }>()
      : undefined;
    return c.json({ ...formatUserStats(username, results), attachmentStorageBytes: storage ? String(storage.bytes) : undefined });
  }
  const byUser = new Map<string, MemoStatsRow[]>();
  for (const memo of results) {
    const group = byUser.get(memo.username);
    if (group) group.push(memo);
    else byUser.set(memo.username, [memo]);
  }
  return c.json({ userStats: Array.from(byUser, ([name, memos]) => formatUserStats(name, memos)) });
}

// Get user stats
userRoutes.get("/:username/stats", authOptional, async (c) => {
  const username = c.req.param("username");
  if (!isLegacy(c)) return getOfficialStats(c, username, true);
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);

  const currentUser = c.get("user");
  const conditions = ["creator_id = ?", "row_status = 'NORMAL'"];
  const scope = appendStatsVisibilityFilter(conditions, user.id, currentUser);
  const cacheKey = `user:stats:${username}:${scope}`;
  const cached = scope === "owner" ? undefined : await getCachedJson(c.env.CACHE, cacheKey);
  if (cached) {
    return c.json(cached);
  }

  const { results: memos } = await c.env.DB.prepare(
    `SELECT created_ts, updated_ts, payload, pinned FROM memo WHERE ${conditions.join(" AND ")}`
  ).bind(user.id).all<{ created_ts: number; updated_ts: number; payload: string; pinned: number }>();

  const tagCounts: Record<string, number> = {};
  let linkCount = 0, codeCount = 0, todoCount = 0, undoCount = 0;
  const pinnedMemos: number[] = [];

  for (const m of memos) {
    const payload = JSON.parse(m.payload || "{}");
    if (payload.tags) {
      for (const tag of payload.tags) {
        tagCounts[tag] = (tagCounts[tag] || 0) + 1;
      }
    }
    if (payload.property?.hasLink) linkCount++;
    if (payload.property?.hasCode) codeCount++;
    if (payload.property?.hasTaskList) todoCount++;
    if (payload.property?.hasIncompleteTask) undoCount++;
    if (m.pinned) pinnedMemos.push(m.created_ts);
  }

  const response = {
    name: `users/${username}/stats`,
    memoCount: memos.length,
    tagCount: tagCounts,
    memoTypeStats: { linkCount, codeCount, todoCount, undoCount },
    pinnedMemos,
    memoCreatedTimestamps: memos.map((m) => ({ seconds: m.created_ts, nanos: 0 })),
    memoUpdatedTimestamps: memos.map((m) => ({ seconds: m.updated_ts, nanos: 0 })),
  };

  if (scope !== "owner") {
    await putCachedJson(c.env.CACHE, cacheKey, response, 60);
  }
  return c.json(response);
});

// Get all user stats
userRoutes.get("/:action", authOptional, async (c) => {
  const action = c.req.param("action");
  if (!isLegacy(c) && !c.get("user") && !await memoDB.allowsAnonymousMemoAccess(c.env.DB)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  if (!isLegacy(c) && action.endsWith(":getStats")) {
    return getOfficialStats(c, action.slice(0, -":getStats".length), false);
  }
  if (action === "stats") {
    const cached = await getCachedJson(c.env.CACHE, "user:stats:all:public");
    if (cached) {
      return c.json(cached);
    }

    const users = await userDB.listUsers(c.env.DB, { rowStatus: "NORMAL" });
    const { results: memos } = await c.env.DB.prepare(
      "SELECT creator_id, payload FROM memo WHERE row_status = 'NORMAL' AND visibility = 'PUBLIC'"
    ).all<{ creator_id: number; payload: string }>();

    const memoStatsByUserId = new Map<number, { memoCount: number; tagCount: Record<string, number> }>();
    for (const memo of memos) {
      const stats = memoStatsByUserId.get(memo.creator_id) || { memoCount: 0, tagCount: {} };
      stats.memoCount += 1;
      const payload = JSON.parse(memo.payload || "{}");
      if (payload.tags) {
        for (const tag of payload.tags) {
          stats.tagCount[tag] = (stats.tagCount[tag] || 0) + 1;
        }
      }
      memoStatsByUserId.set(memo.creator_id, stats);
    }

    const stats = users.map((user) => {
      const memoStats = memoStatsByUserId.get(user.id) || { memoCount: 0, tagCount: {} };
      return {
        name: `users/${user.username}/stats`,
        username: user.username,
        memoCount: memoStats.memoCount,
        tagCount: memoStats.tagCount,
      };
    });
    const response = { stats };
    await putCachedJson(c.env.CACHE, "user:stats:all:public", response, 60);
    return c.json(response);
  }

  // Get user by username (or numeric ID as fallback)
  const username = action;
  let user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user && /^\d+$/.test(username)) {
    user = await c.env.DB.prepare("SELECT * FROM user WHERE id = ?").bind(Number(username)).first<userDB.UserRow>();
  }
  if (!user) return c.json({ error: "User not found" }, 404);
  const currentUser = c.get("user");
  if (user.row_status !== "NORMAL" && currentUser?.id !== user.id && currentUser?.role !== "ADMIN") {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json(formatUser(user, { includeEmail: currentUser?.id === user.id || currentUser?.role === "ADMIN", legacy: isLegacy(c) }));
});

// Create user (admin, or self-registration when allowed)
userRoutes.post("/", authOptional, async (c) => {
  const userCount = await userDB.countUsers(c.env.DB);
  const body = await c.req.json();
  const userData = body.user || body;
  const username = userData.username;
  const password = userData.password;
  if (typeof username !== "string" || !username || typeof password !== "string" || !password) {
    return c.json({ error: "Username and password required" }, 400);
  }
  const legacy = isLegacy(c);
  if (!legacy && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/.test(username)) {
    return c.json({ error: "Invalid username" }, 400);
  }
  const userId = c.req.query("userId");
  if (userId && userId !== username) return c.json({ error: "User ID must equal the username" }, 400);
  const email = legacy ? "" : normalizeEmail(userData.email);
  if (email === undefined) return c.json({ error: "Invalid email address" }, 400);
  const nickname = !legacy && typeof userData.displayName === "string" ? userData.displayName : "";
  if (email && await emailInUse(c.env.DB, email)) return c.json({ error: "Email already in use" }, 409);

  const generalSetting = await getGeneralSetting(c.env.DB);
  const disallowRegistration = generalSetting.disallowUserRegistration === true;
  const disallowPasswordAuth = generalSetting.disallowPasswordAuth === true;
  const isAdmin = c.get("user")?.role === "ADMIN";

  if (userCount > 0 && !isAdmin && (disallowRegistration || disallowPasswordAuth)) {
    return c.json(createErrorBody("User registration is disabled", { errorKey: "message.user-registration-disabled" }), 403);
  }

  const existing = await userDB.findUserByUsername(c.env.DB, username);
  if (existing) return c.json({ error: "Username taken" }, 409);

  const role = userCount === 0 || (isAdmin && (userData.role === "ADMIN" || userData.role === (legacy ? 2 : 1))) ? "ADMIN" : "USER";
  if (!legacy && c.req.query("validateOnly") === "true") {
    return c.json({ username, email, displayName: nickname, role });
  }
  const passwordHash = await hashPassword(password);
  const user = userCount === 0
    ? await userDB.createInitialAdmin(c.env.DB, username, passwordHash, email, nickname)
    : await userDB.createUser(c.env.DB, { username, passwordHash, role, email, nickname });
  if (!user) return c.json({ error: "An initial administrator already exists. Retry the request." }, 409);
  await deleteCachedKeys(c.env.CACHE, ["instance:profile", "user:stats:all", "user:stats:all:public"]);

  return c.json(formatUser(user, { includeEmail: true, legacy }), legacy ? 201 : 200);
});

// Update user
userRoutes.patch("/:username", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");

  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);

  if (user.id !== currentUser.id && currentUser.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const body = maskedFields(c, await c.req.json(), {
    username: "", displayName: "", email: "", avatarUrl: "", description: "", password: "", role: 0, state: 0,
  });
  const legacy = isLegacy(c);
  if (!legacy && !c.req.query("updateMask")) return c.json({ error: "Update mask is required" }, 400);
  const updateData: Parameters<typeof userDB.updateUser>[2] = {};

  const generalSetting = await getGeneralSetting(c.env.DB);

  if (body.nickname !== undefined || body.displayName !== undefined) {
    if (user.id === currentUser.id && currentUser.role !== "ADMIN" && generalSetting.disallowChangeNickname === true) {
      return c.json(createErrorBody("Changing nickname is disabled", { errorKey: "message.nickname-change-disabled" }), 403);
    }
    updateData.nickname = body.nickname ?? body.displayName;
  }
  if (body.email !== undefined) {
    const email = legacy ? body.email : normalizeEmail(body.email);
    if (email === undefined) return c.json({ error: "Invalid email address" }, 400);
    if (!legacy && email && await emailInUse(c.env.DB, email, user.id)) {
      return c.json({ error: "Email already in use" }, 409);
    }
    updateData.email = email;
  }
  if (body.avatarUrl !== undefined) updateData.avatar_url = body.avatarUrl;
  if (body.description !== undefined) updateData.description = body.description;
  if (!legacy && body.password !== undefined && !body.password) return c.json({ error: "Password is required" }, 400);
  if (body.password) updateData.password_hash = await hashPassword(body.password);
  if (body.role !== undefined) {
    if (currentUser.role !== "ADMIN" && !legacy) return c.json({ error: "Admin only" }, 403);
    if (currentUser.role === "ADMIN") {
      const role = body.role === 1 || body.role === "ADMIN" ? "ADMIN" : body.role === 2 || body.role === "USER" ? "USER" : undefined;
      if (!role) return c.json({ error: "Invalid user role" }, 400);
      updateData.role = legacy && typeof body.role === "number" ? (body.role === 2 ? "ADMIN" : "USER") : role;
    }
  }
  if (body.state !== undefined && !legacy) {
    if (currentUser.role !== "ADMIN") return c.json({ error: "Admin only" }, 403);
    if (body.state === 1 || body.state === "NORMAL") updateData.row_status = "NORMAL";
    else if (body.state === 2 || body.state === "ARCHIVED") updateData.row_status = "ARCHIVED";
    else return c.json({ error: "Invalid user state" }, 400);
  }
  if (legacy && body.rowStatus !== undefined) updateData.row_status = body.rowStatus;
  if (body.username !== undefined) {
    if (currentUser.role === "ADMIN" || (!legacy && generalSetting.disallowChangeUsername !== true)) {
      if (!legacy && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/.test(body.username)) {
        return c.json({ error: "Invalid username" }, 400);
      }
      const existing = await userDB.findUserByUsername(c.env.DB, body.username);
      if (existing && existing.id !== user.id) return c.json({ error: "Username taken" }, 409);
      updateData.username = body.username;
    } else if (user.id === currentUser.id) {
      if (generalSetting.disallowChangeUsername === true) {
        return c.json(createErrorBody("Changing username is disabled", { errorKey: "message.username-change-disabled" }), 403);
      }
      if (body.username !== user.username) {
        return c.json(createErrorBody("Changing username requires admin privileges", { errorKey: "message.username-change-admin-only" }), 403);
      }
    }
  }

  if (!legacy && user.role === "ADMIN" && user.row_status === "NORMAL" &&
      ((updateData.role && updateData.role !== "ADMIN") || updateData.row_status === "ARCHIVED") &&
      !await hasOtherAdmin(c.env.DB, user.id)) {
    return c.json({ error: "The last active administrator cannot be demoted or archived" }, 412);
  }
  const updated = await userDB.updateUser(c.env.DB, user.id, updateData);
  if (!updated) return c.json({ error: "Update failed" }, 500);
  if (!legacy && updateData.password_hash) {
    const refresh = getCookie(c, "memos_refresh");
    const claims = refresh && currentUser.id === user.id ? await verifyRefreshToken(refresh, c.env.JWT_SECRET).catch(() => null) : null;
    const keep = Number(claims?.sub) === user.id ? claims?.tid ?? "" : "";
    await c.env.DB.prepare("DELETE FROM auth_session WHERE user_id = ? AND token_id <> ?").bind(user.id, keep).run();
  }
  await deleteCachedKeys(c.env.CACHE, [
    "instance:profile",
    "user:stats:all",
    "user:stats:all:public",
    ...getUserStatsCacheKeys(user.username),
    ...getUserStatsCacheKeys(updated.username),
  ]);

  return c.json(formatUser(updated, { includeEmail: true, legacy }));
});

async function hasOtherAdmin(db: D1Database, userId: number) {
  return db.prepare("SELECT id FROM user WHERE role = 'ADMIN' AND row_status = 'NORMAL' AND id <> ? LIMIT 1")
    .bind(userId).first();
}

function normalizeEmail(value: unknown) {
  if (value === undefined) return "";
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return !email || isEmailAddress(email) ? email : undefined;
}

async function emailInUse(db: D1Database, email: string, exceptId = 0) {
  return db.prepare("SELECT id FROM user WHERE lower(trim(email)) = ? AND id <> ?").bind(email, exceptId).first();
}

// Delete user
userRoutes.delete("/:username", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");

  if (currentUser.role !== "ADMIN" && (isLegacy(c) || currentUser.username !== username)) {
    return c.json({ error: "Admin only" }, 403);
  }

  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (!isLegacy(c)) {
    if (user.role === "ADMIN" && user.row_status === "NORMAL" && !await hasOtherAdmin(c.env.DB, user.id)) {
      return c.json({ error: "The last active administrator cannot be deleted" }, 412);
    }
    if (await c.env.DB.prepare("SELECT user_id FROM space_member WHERE user_id = ? LIMIT 1").bind(user.id).first()) {
      return c.json({ error: "A user who belongs to a space cannot be deleted" }, 412);
    }
  }

  await userDB.deleteUser(c.env.DB, user.id);
  await deleteCachedKeys(c.env.CACHE, ["instance:profile", "user:stats:all", "user:stats:all:public", ...getUserStatsCacheKeys(user.username)]);
  return c.json({});
});

// --- User Settings ---
const USER_SETTING_FIELDS = {
  GENERAL: "generalSetting",
  TAGS: "tagsSetting",
  EDITOR: "editorSetting",
  WEBHOOKS: "webhooksSetting",
} as const;
type UserSettingKey = keyof typeof USER_SETTING_FIELDS;
const DEFAULT_USER_GENERAL = { locale: "en", memoVisibility: "PRIVATE", theme: "" };

function formatUserSetting(username: string, key: UserSettingKey, value: Record<string, unknown>) {
  return { name: `users/${username}/settings/${key}`, [USER_SETTING_FIELDS[key]]: value };
}

function readUserSettingValue(key: UserSettingKey, setting: settingDB.UserSettingRow | null) {
  const value = JSON.parse(setting?.value ?? "{}");
  return key === "GENERAL" ? { ...DEFAULT_USER_GENERAL, ...value } : value;
}

userRoutes.get("/:username/settings", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const settings = await settingDB.listUserSettings(c.env.DB, user.id);
  if (isLegacy(c)) return c.json({ settings });
  const userSettings = (["GENERAL", "TAGS", "EDITOR"] as const).flatMap((key) => {
    const setting = settings.find((row) => row.key === key) ?? null;
    return setting || key === "GENERAL" ? [formatUserSetting(username, key, readUserSettingValue(key, setting))] : [];
  });
  return c.json({ userSettings });
});

userRoutes.get("/:username/settings/:key", authRequired, async (c) => {
  const username = c.req.param("username");
  const key = c.req.param("key");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const setting = await settingDB.getUserSetting(c.env.DB, user.id, key);
  if (isLegacy(c)) return c.json({ setting: setting || { key, value: "" } });
  if (!Object.hasOwn(USER_SETTING_FIELDS, key)) return c.json({ error: "Unknown user setting" }, 400);
  if (key === "WEBHOOKS") {
    const webhooks = await webhookDB.listWebhooksByCreatorId(c.env.DB, user.id);
    return c.json(formatUserSetting(username, key, { webhooks: webhooks.map((webhook) => formatWebhook(webhook, username)) }));
  }
  return c.json(formatUserSetting(username, key as UserSettingKey, readUserSettingValue(key as UserSettingKey, setting)));
});

userRoutes.patch("/:username/settings/:key", authRequired, async (c) => {
  const username = c.req.param("username");
  const key = c.req.param("key");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const body = await c.req.json<Record<string, any>>();
  if (!isLegacy(c)) {
    if (key !== "GENERAL" && key !== "TAGS" && key !== "EDITOR") {
      return c.json({ error: "Unsupported user setting" }, 400);
    }
    const incoming = body[USER_SETTING_FIELDS[key]];
    if (!incoming || typeof incoming !== "object" || !c.req.query("updateMask")) {
      return c.json({ error: "Setting value and update mask are required" }, 400);
    }
    const defaults = key === "GENERAL" ? { ...DEFAULT_USER_GENERAL, locale: "", memoVisibility: "", saveMediaMetadata: false } :
      key === "TAGS" ? { tags: {} } : { sourceMode: false };
    const patch = maskedFields(c, incoming, defaults);
    if (patch.memoVisibility !== undefined && !["PRIVATE", "PROTECTED", "PUBLIC"].includes(patch.memoVisibility)) {
      return c.json({ error: "Invalid memo visibility" }, 400);
    }
    const existing = await settingDB.getUserSetting(c.env.DB, user.id, key);
    const value = { ...readUserSettingValue(key, existing), ...patch };
    await settingDB.setUserSetting(c.env.DB, user.id, key, JSON.stringify(value));
    return c.json(formatUserSetting(username, key, value));
  }
  const newValue = typeof body.value === "string" ? JSON.parse(body.value) : (body.value || {});

  // Merge with existing setting value
  const existing = await settingDB.getUserSetting(c.env.DB, user.id, key);
  let merged = newValue;
  if (existing) {
    try {
      const existingValue = JSON.parse(existing.value);
      merged = { ...existingValue, ...newValue };
    } catch {
      merged = newValue;
    }
  }

  const valueStr = JSON.stringify(merged);
  await settingDB.setUserSetting(c.env.DB, user.id, key, valueStr);
  return c.json({ setting: { key, value: valueStr } });
});

userRoutes.get("/:username/usage", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  if (currentUser.username !== username && currentUser.role !== "ADMIN") return c.json({ error: "Permission denied" }, 403);
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  const [memoCount, storageBytes, { limits, limitIndex }] = await Promise.all([
    countUserMemos(c.env.DB, user.id),
    sumUserStorage(c.env.DB, user.id),
    getUserLimits(c.env.DB, username),
  ]);
  return c.json({
    name: `users/${username}/usage`,
    memoCount: String(memoCount),
    storageBytes: String(storageBytes),
    limits,
    limitIndex,
  });
});

// --- Personal Access Tokens ---
userRoutes.get("/:username/personalAccessTokens", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (isLegacy(c) || currentUser.role !== "ADMIN")) return c.json({ error: "Permission denied" }, 403);

  const setting = await settingDB.getUserSetting(c.env.DB, user.id, "personal_access_tokens");
  const tokens = setting ? JSON.parse(setting.value) : [];
  const page = getPage(c);
  if (!page) return c.json({ error: "Invalid page size or token" }, 400);
  const paginated = isLegacy(c) ? tokens : tokens.slice(page.offset, page.end);
  return c.json({
    personalAccessTokens: paginated.map((token: {
      hash: string;
      description?: string;
      createdAt?: string;
      expiresAt?: string | null;
      lastUsedAt?: string;
    }) => formatPersonalAccessToken(username, token)),
    nextPageToken: !isLegacy(c) && page.end < tokens.length ? String(page.end) : "",
    totalSize: tokens.length,
  });
});

userRoutes.post("/:username/personalAccessTokens", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id) return c.json({ error: "Permission denied" }, 403);

  let body: { description?: string; expiresAt?: string; expiresInDays?: number } = {};
  try { body = await c.req.json(); } catch {}
  const token = generatePAT();
  const hash = await hashPAT(token);

  let expiresAt = body.expiresAt || null;
  if (!expiresAt && body.expiresInDays && body.expiresInDays > 0) {
    const d = new Date();
    d.setDate(d.getDate() + body.expiresInDays);
    expiresAt = d.toISOString();
  }

  const setting = await settingDB.getUserSetting(c.env.DB, user.id, "personal_access_tokens");
  const tokens = setting ? JSON.parse(setting.value) : [];
  const tokenRecord = {
    hash,
    description: body.description || "",
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  tokens.push(tokenRecord);

  await settingDB.setUserSetting(c.env.DB, user.id, "personal_access_tokens", JSON.stringify(tokens));

  return c.json({
    token,
    description: body.description || "",
    personalAccessToken: formatPersonalAccessToken(username, tokenRecord),
  });
});

userRoutes.delete("/:username/personalAccessTokens/:tokenHash", authRequired, async (c) => {
  const username = c.req.param("username");
  const tokenHash = c.req.param("tokenHash");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id) return c.json({ error: "Permission denied" }, 403);

  const setting = await settingDB.getUserSetting(c.env.DB, user.id, "personal_access_tokens");
  if (setting) {
    const tokens = JSON.parse(setting.value).filter((t: { hash: string }) => t.hash !== tokenHash);
    await settingDB.setUserSetting(c.env.DB, user.id, "personal_access_tokens", JSON.stringify(tokens));
  }

  return c.json({});
});

// --- Linked Identities ---
type IdentityRow = { id: number; user_id: number; provider: string; extern_uid: string };

function formatLinkedIdentity(row: IdentityRow, username: string, legacy: boolean) {
  const identityProvider = buildIdentityProviderName(row.provider);
  const name = `users/${username}/linkedIdentities/${legacy ? row.id : row.provider}`;
  return legacy ? { name, idpName: identityProvider, externUid: row.extern_uid } : { name, identityProvider, externalUid: row.extern_uid };
}

userRoutes.get("/:username/linkedIdentities", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && currentUser.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const { results } = await c.env.DB.prepare(
    "SELECT * FROM user_identity WHERE user_id = ?"
  ).bind(user.id).all<IdentityRow>();

  const linkedIdentities = results.map((row) => formatLinkedIdentity(row, username, isLegacy(c)));

  return c.json({ linkedIdentities });
});

userRoutes.get("/:username/linkedIdentities/:identityId", authRequired, async (c) => {
  const { username, identityId } = c.req.param();
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && currentUser.role !== "ADMIN") return c.json({ error: "Permission denied" }, 403);
  const legacy = isLegacy(c);
  const identity = await c.env.DB.prepare(legacy
    ? "SELECT * FROM user_identity WHERE id = ? AND user_id = ?"
    : "SELECT * FROM user_identity WHERE provider = ? AND user_id = ?")
    .bind(identityId, user.id).first<IdentityRow>();
  if (!identity) return c.json({ error: "Linked identity not found" }, 404);
  return c.json(formatLinkedIdentity(identity, username, legacy));
});

userRoutes.post("/:username/linkedIdentities", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const body = await c.req.json<{ identityProvider?: string; idpName?: string; code?: string; redirectUri?: string; codeVerifier?: string }>();
  const idpUid = extractIdentityProviderUid(body.identityProvider ?? body.idpName);
  if (!idpUid || !body.code) {
    return c.json({ error: "Missing IDP name or authorization code" }, 400);
  }

  let oauthUser;
  try {
    oauthUser = await exchangeOAuthCode(c.env.DB, idpUid, body.code, body.redirectUri || "", body.codeVerifier);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to link identity provider";
    console.error("Failed to exchange OAuth code for linked identity:", error);
    const status =
      message.includes("already linked")
        ? 409
        : message.includes("Identity provider not found") ||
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

  const existing = await c.env.DB.prepare(
    "SELECT id FROM user_identity WHERE provider = ? AND (extern_uid = ? OR user_id = ?)"
  ).bind(idpUid, oauthUser.identifier, user.id).first<{ id: number }>();
  if (existing) {
    return c.json({ error: "This identity is already linked to another account" }, 409);
  }

  const result = await c.env.DB.prepare(
    "INSERT INTO user_identity (user_id, provider, extern_uid) VALUES (?, ?, ?) RETURNING *"
  ).bind(user.id, idpUid, oauthUser.identifier).first<IdentityRow>();

  const legacy = isLegacy(c);
  return c.json(formatLinkedIdentity(result!, username, legacy), legacy ? 201 : 200);
});

userRoutes.delete("/:username/linkedIdentities/:identityId", authRequired, async (c) => {
  const username = c.req.param("username");
  const identityId = c.req.param("identityId");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && currentUser.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const legacy = isLegacy(c);
  const deleted = await c.env.DB.prepare(legacy
    ? "DELETE FROM user_identity WHERE id = ? AND user_id = ?"
    : "DELETE FROM user_identity WHERE provider = ? AND user_id = ?")
    .bind(identityId, user.id).run();
  if (!legacy && !deleted.meta.changes) return c.json({ error: "Linked identity not found" }, 404);

  return c.json({});
});

// --- User Notifications ---
type NotificationRow = { id: number; created_ts: number; sender_id: number; receiver_id: number; status: string; message: string };

async function formatNotification(db: D1Database, row: NotificationRow, sender: userDB.UserRow | undefined, receiver: userDB.UserRow, legacy: boolean) {
  const message = JSON.parse(row.message);
  const name = `users/${receiver.username}/notifications/${row.id}`;
  const senderUser = sender ? formatUser(sender, { legacy }) : undefined;
  const base = { name, sender: senderUser?.name ?? "", senderUser };
  const comment = {
    memo: message.memo || "",
    relatedMemo: message.relatedMemo || "",
    memoSnippet: message.memoSnippet || "",
    relatedMemoSnippet: message.relatedMemoSnippet || "",
  };
  const payload = message.type === "MEMO_COMMENT" ? "memoComment" : message.type === "MEMO_MENTION" ? "memoMention" : undefined;
  if (legacy) {
    return {
      ...base,
      type: payload === "memoComment" ? 1 : payload === "memoMention" ? 2 : 0,
      status: row.status === "ARCHIVED" ? 2 : 1,
      createTime: { seconds: row.created_ts, nanos: 0 },
      payload: payload ? { case: payload, value: comment } : {},
    };
  }
  if (!sender) return undefined;
  const notification = {
    ...base,
    type: message.type,
    status: row.status,
    createTime: new Date(row.created_ts * 1000).toISOString(),
  };
  if (payload) {
    const resources = [...new Set([comment.memo, comment.relatedMemo])]
      .filter((resource) => resource.startsWith("memos/")).map((resource) => resource.slice("memos/".length));
    if (resources.length === 0) return undefined;
    const { results: memos } = await db.prepare(`SELECT * FROM memo WHERE uid IN (${resources.map(() => "?").join(",")})`)
      .bind(...resources).all<memoDB.MemoRow>();
    if (memos.length !== resources.length) return undefined;
    const viewer = { id: receiver.id, username: receiver.username, role: receiver.role, status: receiver.row_status };
    const blocked = await Promise.all(memos.map((memo) => memoDB.getMemoReadDeniedStatus(db, memo, viewer)));
    if (blocked.some(Boolean)) return undefined;
    return { ...notification, [payload]: comment };
  }
  if (message.type === "SPACE_INVITATION" && message.spaceInvitation?.spaceId) {
    const space = await db.prepare(
      `SELECT space.uid, space.title, space.description, space.icon, invite.role AS invited_role, member.role AS member_role
       FROM space LEFT JOIN space_invitation invite ON invite.space_id = space.id AND invite.user_id = ?
       LEFT JOIN space_member member ON member.space_id = space.id AND member.user_id = ?
       WHERE space.id = ?`,
    ).bind(receiver.id, receiver.id, message.spaceInvitation.spaceId)
      .first<{ uid: string; title: string; description: string; icon: string | null; invited_role: string | null; member_role: string | null }>();
    if (!space || !(space.invited_role || space.member_role)) return undefined;
    return {
      ...notification,
      spaceInvitation: {
        spaceInvitation: `spaces/${space.uid}/invitations/${receiver.username}`,
        space: { name: `spaces/${space.uid}`, title: space.title, description: space.description, icon: space.icon ? JSON.parse(space.icon) : undefined },
        role: space.invited_role ?? space.member_role,
        state: space.invited_role ? "PENDING" : "ACCEPTED",
      },
    };
  }
  return undefined;
}

userRoutes.get("/:username/notifications", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  const legacy = isLegacy(c);
  if (user.id !== currentUser.id && (!legacy || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const { results } = await c.env.DB.prepare(
    "SELECT * FROM inbox WHERE receiver_id = ? ORDER BY created_ts DESC"
  ).bind(user.id).all<NotificationRow>();
  const senders = new Map((await userDB.findUsersByIds(c.env.DB, results.map((row) => row.sender_id)))
    .map((sender) => [sender.id, sender]));
  const notifications = (await Promise.all(results.map((row) =>
    formatNotification(c.env.DB, row, senders.get(row.sender_id), user, legacy)))).filter(Boolean);

  return c.json({ notifications });
});

userRoutes.patch("/:username/notifications/:notifId", authRequired, async (c) => {
  const notifId = Number(c.req.param("notifId"));
  const currentUser = c.get("user");
  const legacy = isLegacy(c);
  if (!legacy && c.req.param("username") !== currentUser.username) return c.json({ error: "Permission denied" }, 403);
  if (!Number.isSafeInteger(notifId) || notifId <= 0) return c.json({ error: "Invalid notification ID" }, 400);
  const body = await c.req.json<{ status: string | number }>();

  const statusMap: Record<number, string> = { 1: "UNREAD", 2: "ARCHIVED" };
  const status = typeof body.status === "number" ? statusMap[body.status] : body.status;
  if (status !== "UNREAD" && status !== "ARCHIVED") return c.json({ error: "Invalid notification status" }, 400);
  const row = await c.env.DB.prepare("UPDATE inbox SET status = ? WHERE id = ? AND receiver_id = ? RETURNING *")
    .bind(status, notifId, currentUser.id).first<NotificationRow>();
  if (legacy) return c.json({});
  if (!row) return c.json({ error: "Notification not found" }, 404);
  const [receiver, sender] = await Promise.all([userDB.findUserById(c.env.DB, currentUser.id), userDB.findUserById(c.env.DB, row.sender_id)]);
  const notification = receiver ? await formatNotification(c.env.DB, row, sender ?? undefined, receiver, false) : undefined;
  if (!notification) return c.json({ error: "Notification not found" }, 404);
  return c.json(notification);
});

userRoutes.delete("/:username/notifications/:notifId", authRequired, async (c) => {
  const notifId = Number(c.req.param("notifId"));
  const currentUser = c.get("user");

  const legacy = isLegacy(c);
  if (!legacy && c.req.param("username") !== currentUser.username) return c.json({ error: "Permission denied" }, 403);
  if (!Number.isSafeInteger(notifId) || notifId <= 0) return c.json({ error: "Invalid notification ID" }, 400);
  const deleted = await c.env.DB.prepare("DELETE FROM inbox WHERE id = ? AND receiver_id = ?")
    .bind(notifId, currentUser.id).run();
  if (!legacy && !deleted.meta.changes) return c.json({ error: "Notification not found" }, 404);

  return c.json({});
});

// --- Webhooks ---
function formatWebhook(webhook: webhookDB.WebhookRow, username: string) {
  return {
    name: `users/${username}/webhooks/${webhook.id}`,
    url: webhook.url,
    displayName: webhook.display_name,
    signingSecretSet: Boolean(webhook.signing_secret),
    createTime: new Date(webhook.created_ts * 1000).toISOString(),
    updateTime: new Date(webhook.updated_ts * 1000).toISOString(),
  };
}

userRoutes.get("/:username/webhooks", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const webhooks = await webhookDB.listWebhooksByCreatorId(c.env.DB, user.id);
  return c.json({ webhooks: webhooks.map((w) => formatWebhook(w, username)) });
});

userRoutes.post("/:username/webhooks", authRequired, async (c) => {
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const body = await c.req.json<{ url?: string; displayName?: string; signingSecret?: string }>();
  const urlError = getWebhookUrlValidationError(body.url);
  if (urlError) return c.json({ error: urlError }, 400);
  const signingSecret = body.signingSecret?.trim() || (isLegacy(c) ? "" : generateWebhookSigningSecret());
  const signingError = getWebhookSecretValidationError(signingSecret);
  if (signingError) return c.json({ error: signingError }, 400);

  const webhook = await webhookDB.createWebhook(c.env.DB, {
    creatorId: user.id,
    url: normalizeWebhookUrl(body.url)!,
    displayName: body.displayName?.trim() || "",
    signingSecret,
  });
  return c.json(formatWebhook(webhook, username), isLegacy(c) ? 201 : 200);
});

userRoutes.patch("/:username/webhooks/:webhookId", authRequired, async (c) => {
  const username = c.req.param("username");
  const webhookId = Number(c.req.param("webhookId"));
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const existing = await webhookDB.getWebhookById(c.env.DB, webhookId);
  if (!existing || existing.creator_id !== user.id) {
    return c.json({ error: "Webhook not found" }, 404);
  }

  const body = maskedFields(c, await c.req.json<{ url?: string; displayName?: string; signingSecret?: string }>(), {
    url: "", displayName: "", signingSecret: "",
  });
  const updateData: Partial<{ url: string; display_name: string; signing_secret: string }> = {};
  if (body.url !== undefined) {
    const urlError = getWebhookUrlValidationError(body.url);
    if (urlError) return c.json({ error: urlError }, 400);
    updateData.url = normalizeWebhookUrl(body.url)!;
  }
  if (body.displayName !== undefined) updateData.display_name = body.displayName.trim();
  if (body.signingSecret !== undefined) {
    const secret = body.signingSecret.trim();
    const error = getWebhookSecretValidationError(secret);
    if (error) return c.json({ error }, 400);
    updateData.signing_secret = secret;
  }

  const updated = await webhookDB.updateWebhook(c.env.DB, webhookId, updateData);
  if (!updated) return c.json({ error: "Update failed" }, 500);
  return c.json(formatWebhook(updated, username));
});

userRoutes.delete("/:username/webhooks/:webhookId", authRequired, async (c) => {
  const username = c.req.param("username");
  const webhookId = Number(c.req.param("webhookId"));
  const currentUser = c.get("user");
  const user = await userDB.findUserByUsername(c.env.DB, username);
  if (!user) return c.json({ error: "User not found" }, 404);
  if (user.id !== currentUser.id && (!isLegacy(c) || currentUser.role !== "ADMIN")) {
    return c.json({ error: "Permission denied" }, 403);
  }

  const existing = await webhookDB.getWebhookById(c.env.DB, webhookId);
  if (!existing || existing.creator_id !== user.id) {
    return c.json({ error: "Webhook not found" }, 404);
  }

  await webhookDB.deleteWebhook(c.env.DB, webhookId);
  return c.json({});
});

userRoutes.get("/:username/webhooks/:action", authRequired, async (c) => {
  const { username, action } = c.req.param();
  const match = /^(\d+):getSigningSecret$/.exec(action);
  if (!match) return c.notFound();
  const currentUser = c.get("user");
  if (currentUser.username !== username) return c.json({ error: "Permission denied" }, 403);
  const webhook = await webhookDB.getWebhookById(c.env.DB, Number(match[1]));
  if (!webhook || webhook.creator_id !== currentUser.id) return c.json({ error: "Webhook not found" }, 404);
  return c.json({ signingSecret: webhook.signing_secret });
});
