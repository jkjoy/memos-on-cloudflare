import { Hono } from "hono";
import {
  buildIdentityProviderName,
  extractIdentityProviderUid,
  normalizeIdentityProviderType,
  normalizeStoredOAuth2Config,
  serializeIdentityProvider,
  type IdpRow,
} from "../idp";
import type { Env, UserPayload } from "../types";
import { authRequired } from "../middleware/auth";

type IdpApp = { Bindings: Env; Variables: { user: UserPayload } };

export const idpRoutes = new Hono<IdpApp>();

function formatIdentityProvider(row: IdpRow, legacy: boolean) {
  const provider = serializeIdentityProvider(row);
  if (legacy) return provider;
  const { clientSecret, ...config } = normalizeStoredOAuth2Config(row.config);
  return { ...provider, type: "OAUTH2", config: { oauth2Config: config } };
}

idpRoutes.get("/", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM idp ORDER BY id ASC").all<IdpRow>();
  const legacy = c.req.path.startsWith("/api/v1/");
  return c.json({ identityProviders: results.map((row) => formatIdentityProvider(row, legacy)) });
});

idpRoutes.get("/:id", async (c) => {
  const id = extractIdentityProviderUid(c.req.param("id"));
  const row = await c.env.DB.prepare("SELECT * FROM idp WHERE uid = ?").bind(id).first<IdpRow>();
  if (!row) return c.json({ error: "Identity provider not found" }, 404);
  return c.json(formatIdentityProvider(row, c.req.path.startsWith("/api/v1/")));
});

idpRoutes.post("/", authRequired, async (c) => {
  const user = c.get("user");
  if (user.role !== "ADMIN") return c.json({ error: "Admin only" }, 403);

  const body = await c.req.json();
  const legacy = c.req.path.startsWith("/api/v1/");
  const requestedId = extractIdentityProviderUid(c.req.query("identityProviderId") || body.identityProviderId || body.name);
  if (!legacy && requestedId && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/.test(requestedId)) {
    return c.json({ error: "Invalid identity provider ID" }, 400);
  }
  const uid = requestedId || crypto.randomUUID().replace(/-/g, "").slice(0, 22);
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : uid;
  const type = normalizeIdentityProviderType(body.type);
  const identifierFilter = body.identifierFilter || body.identifier_filter || "";
  const config = normalizeStoredOAuth2Config(body.config);
  if (!legacy && (!body.title?.trim() || !config.clientId || !config.authUrl || !config.tokenUrl || !config.userInfoUrl || !config.fieldMapping.identifier)) {
    return c.json({ error: "Title and OAuth configuration are required" }, 400);
  }
  if (await c.env.DB.prepare("SELECT id FROM idp WHERE uid = ?").bind(uid).first()) {
    return c.json({ error: "Identity provider already exists" }, 409);
  }
  const result = await c.env.DB.prepare(
    "INSERT INTO idp (uid, name, type, identifier_filter, config) VALUES (?, ?, ?, ?, ?) RETURNING *"
  )
    .bind(uid, title, type, identifierFilter, JSON.stringify(config))
    .first<IdpRow>();

  return c.json(
    formatIdentityProvider(
      result || {
        uid,
        name: title,
        type,
        identifier_filter: identifierFilter,
        config: JSON.stringify(config),
      },
      legacy,
    ),
    legacy ? 201 : 200,
  );
});

idpRoutes.patch("/:id", authRequired, async (c) => {
  const user = c.get("user");
  if (user.role !== "ADMIN") return c.json({ error: "Admin only" }, 403);

  const id = extractIdentityProviderUid(c.req.param("id"));
  const body = await c.req.json();
  const legacy = c.req.path.startsWith("/api/v1/");
  const mask = c.req.query("updateMask")?.split(",");
  const changes = (field: string) => legacy || !mask || mask.includes(field);
  if (!legacy && mask?.includes("title") && body.title === undefined) body.title = "";
  if (!legacy && mask?.includes("identifierFilter") && body.identifierFilter === undefined) body.identifierFilter = "";
  const updates: string[] = [];
  const params: unknown[] = [];

  const title =
    typeof body.title === "string"
      ? body.title.trim()
      : typeof body.name === "string" && !body.name.startsWith(buildIdentityProviderName(""))
        ? body.name.trim()
        : undefined;
  if (title !== undefined && changes("title")) {
    updates.push("name = ?");
    params.push(title);
  }
  if (body.type !== undefined && changes("type")) {
    updates.push("type = ?");
    params.push(normalizeIdentityProviderType(body.type));
  }
  if (changes("identifierFilter") && (body.identifierFilter !== undefined || body.identifier_filter !== undefined)) {
    updates.push("identifier_filter = ?");
    params.push(body.identifierFilter ?? body.identifier_filter ?? "");
  }
  if (changes("config") && body.config !== undefined) {
    const existing = await c.env.DB.prepare("SELECT * FROM idp WHERE id = ? OR uid = ?").bind(id, id).first<IdpRow>();
    const nextConfig = normalizeStoredOAuth2Config(body.config);
    if (nextConfig.clientSecret === "" && existing) {
      const existingConfig = normalizeStoredOAuth2Config(existing.config);
      nextConfig.clientSecret = existingConfig.clientSecret;
    }
    updates.push("config = ?");
    params.push(JSON.stringify(nextConfig));
  }

  if (updates.length > 0) {
    params.push(id);
    await c.env.DB.prepare(`UPDATE idp SET ${updates.join(", ")} WHERE id = ? OR uid = ?`).bind(...params, id).run();
  }

  const result = await c.env.DB.prepare("SELECT * FROM idp WHERE id = ? OR uid = ?").bind(id, id).first<IdpRow>();
  if (!result) {
    return c.json({ error: "Identity provider not found" }, 404);
  }
  return c.json(formatIdentityProvider(result, legacy));
});

idpRoutes.delete("/:id", authRequired, async (c) => {
  const user = c.get("user");
  if (user.role !== "ADMIN") return c.json({ error: "Admin only" }, 403);

  const id = extractIdentityProviderUid(c.req.param("id"));
  const legacy = c.req.path.startsWith("/api/v1/");
  const result = legacy
    ? await c.env.DB.prepare("DELETE FROM idp WHERE id = ? OR uid = ?").bind(id, id).run()
    : await c.env.DB.prepare("DELETE FROM idp WHERE uid = ?").bind(id).run();
  if (!legacy && !result.meta.changes) return c.json({ error: "Identity provider not found" }, 404);
  return c.json({});
});
