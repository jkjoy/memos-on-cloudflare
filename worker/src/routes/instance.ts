import { Hono } from "hono";
import type { Env, UserPayload } from "../types";
import { authOptional, authRequired } from "../middleware/auth";
import * as settingDB from "../db/setting";
import * as userDB from "../db/user";
import { formatUser } from "./users";
import { getAppVersion } from "../version";
import { deleteCachedKeys, getCachedJson, putCachedJson } from "../cache";
import { isEmailAddress, sameSMTPConnection, sendSmtpTest, type EmailSettings } from "../smtp";

type InstApp = { Bindings: Env; Variables: { user: UserPayload } };

export const instanceRoutes = new Hono<InstApp>();

const PUBLIC_INSTANCE_SETTING_KEYS = new Set(["GENERAL", "MEMO_RELATED", "TAGS", "AI", "ACCESS"]);
const INSTANCE_SETTING_FIELDS: Record<string, string> = {
  GENERAL: "generalSetting",
  STORAGE: "storageSetting",
  TAGS: "tagsSetting",
  NOTIFICATION: "notificationSetting",
  AI: "aiSetting",
  ACCESS: "accessSetting",
  USAGE_LIMITS: "usageLimitsSetting",
};

function getInstanceSettingKey(name: string): string {
  return settingDB.normalizeInstanceSettingName(name).split("/").pop() || "";
}

function sanitizePublicInstanceSettingValue(name: string, value: string): string {
  const key = getInstanceSettingKey(name);
  if (key !== "AI") {
    return value;
  }

  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") {
      return "{}";
    }

    const next = {
      ...parsed,
      providers: Array.isArray((parsed as { providers?: unknown[] }).providers)
        ? (parsed as { providers: Array<{ apiKeySet?: boolean; apiKeyHint?: string; [key: string]: unknown }> }).providers.map((provider) => ({
            ...provider,
            apiKey: "",
            apiKeySet: Boolean(provider.apiKeySet || provider.apiKey),
            apiKeyHint: provider.apiKeyHint || (provider.apiKeySet || provider.apiKey ? "configured" : ""),
          }))
        : [],
    };

    return JSON.stringify(next);
  } catch {
    return "{}";
  }
}

async function readInstanceSetting(db: D1Database, key: string) {
  const name = settingDB.normalizeInstanceSettingName(key);
  const setting = await settingDB.getInstanceSetting(db, name);
  const value = JSON.parse(setting?.value ?? "{}");
  if (key === "GENERAL" && !setting) {
    const legacy = await settingDB.getSystemSetting(db, "instance_profile");
    if (legacy) value.customProfile = JSON.parse(legacy.value);
  }
  if (key === "ACCESS") value.accessMode = await settingDB.getInstanceAccessMode(db);
  return { name, value };
}

function formatInstanceSetting(name: string, key: string, value: Record<string, any>, isAdmin: boolean) {
  const publicValue = { ...value };
  if (key === "AI") {
    publicValue.providers = (Array.isArray(value.providers) ? value.providers : []).map(({ apiKey, ...provider }: any) => ({
      ...provider,
      apiKeySet: Boolean(apiKey),
      apiKeyHint: apiKey ? "configured" : "",
    }));
    if (!isAdmin && value.transcription) publicValue.transcription = { providerId: value.transcription.providerId };
  }
  if (key === "NOTIFICATION" && value.email) {
    const { apiKey, smtpPassword, ...email } = value.email;
    publicValue.email = email;
  }
  if (key === "STORAGE") {
    if (value.s3Config) {
      const { accessKeySecret, ...s3Config } = value.s3Config;
      publicValue.s3Config = s3Config;
    }
    if (Array.isArray(value.storages)) {
      publicValue.storages = value.storages.map((storage: any) => {
        if (!storage.s3Config) return storage;
        const { accessKeySecret, ...s3Config } = storage.s3Config;
        return { ...storage, s3Config };
      });
    }
  }
  return { name, [INSTANCE_SETTING_FIELDS[key]]: publicValue };
}

// Get instance profile
instanceRoutes.get("/profile", authOptional, async (c) => {
  if (!c.req.path.startsWith("/api/v1/")) {
    const currentUser = c.get("user");
    const [userCount, accessMode, admin] = await Promise.all([
      userDB.countUsers(c.env.DB),
      settingDB.getInstanceAccessMode(c.env.DB),
      currentUser ? c.env.DB.prepare("SELECT * FROM user WHERE role = 'ADMIN' ORDER BY id LIMIT 1").first<userDB.UserRow>() : null,
    ]);
    return c.json({
      version: getAppVersion(c.env),
      instanceUrl: new URL(c.req.url).origin,
      accessMode,
      needsSetup: userCount === 0,
      admin: admin ? formatUser(admin, { includeEmail: currentUser.role === "ADMIN", legacy: false }) : undefined,
    });
  }
  const cached = await getCachedJson(c.env.CACHE, "instance:profile");
  if (cached) {
    return c.json(cached);
  }

  const userCount = await userDB.countUsers(c.env.DB);
  const generalSetting = await settingDB.getInstanceSetting(c.env.DB, "GENERAL");
  let profile = {};
  if (generalSetting) {
    try {
      profile = JSON.parse(generalSetting.value)?.customProfile || {};
    } catch {
      profile = {};
    }
  } else {
    const legacyCustomProfile = await settingDB.getSystemSetting(c.env.DB, "instance_profile");
    if (legacyCustomProfile) {
      try {
        profile = JSON.parse(legacyCustomProfile.value);
      } catch {
        profile = {};
      }
    }
  }

  let admin = undefined;
  if (userCount > 0) {
    const adminUser = await c.env.DB.prepare(
      "SELECT * FROM user WHERE role = 'ADMIN' ORDER BY created_ts ASC LIMIT 1"
    ).first<any>();
    if (adminUser) {
      admin = {
        name: `users/${adminUser.username}`,
        username: adminUser.username,
        nickname: adminUser.nickname,
        role: 2,
      };
    }
  }

  const response = {
    version: getAppVersion(c.env),
    mode: "prod",
    admin,
    ...profile,
  };

  await putCachedJson(c.env.CACHE, "instance:profile", response, 600);
  return c.json(response);
});

// List instance settings
instanceRoutes.get("/settings", authRequired, async (c) => {
  const currentUser = c.get("user");
  if (currentUser.role !== "ADMIN") {
    return c.json({ error: "Admin only" }, 403);
  }

  const cached = await getCachedJson(c.env.CACHE, "instance:settings");
  if (cached) {
    return c.json(cached);
  }

  const settings = await settingDB.listSystemSettings(c.env.DB);
  const response = {
    settings: settings.map((setting) => ({
      ...setting,
      name: settingDB.normalizeInstanceSettingName(setting.name),
    })),
  };

  await putCachedJson(c.env.CACHE, "instance:settings", response, 300);
  return c.json(response);
});

// Get instance setting
instanceRoutes.get("/settings/:key", authOptional, async (c) => {
  const name = settingDB.normalizeInstanceSettingName(c.req.param("key"));
  const key = getInstanceSettingKey(name);
  const currentUser = c.get("user");
  const isAdmin = currentUser?.role === "ADMIN";
  if (!c.req.path.startsWith("/api/v1/")) {
    if (!Object.hasOwn(INSTANCE_SETTING_FIELDS, key)) return c.json({ error: "Unsupported instance setting" }, 400);
    if ((!PUBLIC_INSTANCE_SETTING_KEYS.has(key) || key === "AI") && !currentUser) {
      return c.json({ error: "Authentication required" }, 401);
    }
    if (!PUBLIC_INSTANCE_SETTING_KEYS.has(key) && !isAdmin) return c.json({ error: "Admin only" }, 403);
    const setting = await readInstanceSetting(c.env.DB, key);
    return c.json(formatInstanceSetting(setting.name, key, setting.value, isAdmin));
  }
  if (!PUBLIC_INSTANCE_SETTING_KEYS.has(key) && !isAdmin) {
    return c.json({ error: "Admin only" }, 403);
  }

  const cacheKey = key === "AI" ? `instance:setting:${name}:${isAdmin ? "admin" : "public"}` : `instance:setting:${name}`;
  const cached = await getCachedJson(c.env.CACHE, cacheKey);
  if (cached) {
    return c.json(cached);
  }

  const setting = await settingDB.getInstanceSetting(c.env.DB, name);
  if (!setting) {
    const response = { name, value: "{}" };
    await putCachedJson(c.env.CACHE, cacheKey, response, 300);
    return c.json(response);
  }
  const response = {
    name: setting.name,
    value: PUBLIC_INSTANCE_SETTING_KEYS.has(key) && !isAdmin ? sanitizePublicInstanceSettingValue(key, setting.value) : setting.value,
  };
  await putCachedJson(c.env.CACHE, cacheKey, response, 300);
  return c.json(response);
});

instanceRoutes.post("/settings:batchGet", authOptional, async (c) => {
  const { names = [] } = await c.req.json<{ names?: string[] }>();
  if (names.length > 100) return c.json({ error: "Too many instance settings" }, 400);
  const currentUser = c.get("user");
  const isAdmin = currentUser?.role === "ADMIN";
  const instanceSettings = [];
  for (const name of names) {
    const key = getInstanceSettingKey(name);
    if (name !== `instance/settings/${key}` || !Object.hasOwn(INSTANCE_SETTING_FIELDS, key)) {
      return c.json({ error: "Unsupported instance setting" }, 400);
    }
    if ((!PUBLIC_INSTANCE_SETTING_KEYS.has(key) || key === "AI") && !currentUser) return c.json({ error: "Authentication required" }, 401);
    if (!PUBLIC_INSTANCE_SETTING_KEYS.has(key) && !isAdmin) return c.json({ error: "Admin only" }, 403);
    const setting = await readInstanceSetting(c.env.DB, key);
    instanceSettings.push(formatInstanceSetting(setting.name, key, setting.value, isAdmin));
  }
  return c.json({ instanceSettings });
});

instanceRoutes.post("/settings/notification:testEmail", authRequired, async (c) => {
  const currentUser = c.get("user");
  if (currentUser.role !== "ADMIN") {
    return c.json({ error: "Admin only" }, 403);
  }

  const body = await c.req.json<{ email?: EmailSettings; recipientEmail?: string }>();
  const stored = await settingDB.getInstanceSetting(c.env.DB, "NOTIFICATION");
  const storedEmail: EmailSettings = stored ? JSON.parse(stored.value).email || {} : {};
  const email = body.email ?? storedEmail;
  const recipientEmail = body.recipientEmail?.trim() || (await userDB.findUserById(c.env.DB, currentUser.id))?.email.trim();
  if (!recipientEmail || !isEmailAddress(recipientEmail)) return c.json({ error: "A valid recipient email is required" }, 400);
  if (email.smtpHost || (body.email && !email.apiKey && !storedEmail.apiKey)) {
    if (body.email && !email.smtpPassword && storedEmail.smtpPassword) {
      if (!sameSMTPConnection(email, storedEmail)) {
        return c.json({ error: "SMTP password is required when the server, port, username, or encryption changes" }, 400);
      }
      email.smtpPassword = storedEmail.smtpPassword;
    }
    try {
      await sendSmtpTest(email, recipientEmail);
    } catch (error) {
      const message = error instanceof Error ? error.message : "SMTP connection failed";
      return c.json({ error: message }, error instanceof TypeError ? 400 : 502);
    }
    return c.json({});
  }

  const apiKey = email.apiKey || storedEmail.apiKey;
  const fromEmail = email.fromEmail || storedEmail.fromEmail;
  const fromName = email.fromName || storedEmail.fromName;
  if (!apiKey || !fromEmail) return c.json({ error: "SMTP settings or Resend credentials are required" }, 400);
  const from = fromName ? `${fromName} <${fromEmail}>` : fromEmail;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [recipientEmail],
      subject: "Test email from Memos",
      html: "<p>This is a test email sent from your Memos instance to verify the email configuration.</p>",
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    return c.json({ error: `Resend API error: ${err}` }, 502);
  }

  return c.json({});
});

// Update instance setting (admin only)
instanceRoutes.patch("/settings/:key", authRequired, async (c) => {
  const currentUser = c.get("user");
  if (currentUser.role !== "ADMIN") {
    return c.json({ error: "Admin only" }, 403);
  }

  const name = settingDB.normalizeInstanceSettingName(c.req.param("key"));
  const key = getInstanceSettingKey(name);
  const body = await c.req.json<Record<string, any>>();
  const legacy = c.req.path.startsWith("/api/v1/");
  let value = body.value as string;
  if (!legacy) {
    const field = INSTANCE_SETTING_FIELDS[key];
    const incoming = body[field];
    if (!Object.hasOwn(INSTANCE_SETTING_FIELDS, key) || !incoming || typeof incoming !== "object") {
      return c.json({ error: "Instance setting value is required" }, 400);
    }
    const existing = (await readInstanceSetting(c.env.DB, key)).value;
    if (key === "AI" && Array.isArray(incoming.providers)) {
      incoming.providers = incoming.providers.map((provider: any) => ({
        ...provider,
        apiKey: provider.apiKey || existing.providers?.find((item: any) => item.id === provider.id)?.apiKey,
      }));
    }
    if (key === "NOTIFICATION" && incoming.email) {
      if (!incoming.email.smtpPassword && existing.email?.smtpPassword && incoming.email.smtpHost) {
        if (!sameSMTPConnection(incoming.email, existing.email)) {
          return c.json({ error: "SMTP password is required when the server, port, username, or encryption changes" }, 400);
        }
        incoming.email.smtpPassword = existing.email.smtpPassword;
      }
      incoming.email.apiKey ||= existing.email?.apiKey;
    }
    if (key === "STORAGE") {
      if (incoming.s3Config) incoming.s3Config.accessKeySecret ||= existing.s3Config?.accessKeySecret;
      for (const storage of incoming.storages ?? []) {
        if (storage.s3Config) {
          storage.s3Config.accessKeySecret ||= existing.storages?.find((item: any) => item.id === storage.id)?.s3Config?.accessKeySecret;
        }
      }
    }
    value = JSON.stringify(incoming);
  }
  await settingDB.setSystemSetting(c.env.DB, name, value, body.description);
  const settingCacheKeys =
    key === "AI"
      ? [`instance:setting:${name}:admin`, `instance:setting:${name}:public`]
      : [`instance:setting:${name}`];
  await deleteCachedKeys(c.env.CACHE, [
    "instance:profile",
    "instance:settings",
    ...settingCacheKeys,
  ]);
  if (legacy) return c.json({ name, value });
  return c.json(formatInstanceSetting(name, key, JSON.parse(value), true));
});

instanceRoutes.get("/stats", authRequired, async (c) => {
  const currentUser = c.get("user");
  if (currentUser.role !== "ADMIN") {
    return c.json({ error: "Admin only" }, 403);
  }

  const cached = await getCachedJson(c.env.CACHE, "instance:stats");
  if (cached) {
    const stats = cached as { database: { driver: string; sizeBytes: number }; localStorageBytes: number; generatedTime: { seconds: number } };
    if (c.req.path.startsWith("/api/v1/")) return c.json(stats);
    return c.json(formatInstanceStats(stats));
  }

  const storageRow = await c.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM attachment").first<{ total: number }>();
  const localStorageBytes = storageRow?.total ?? 0;

  let databaseSize = -1;
  try {
    const pageCountRow = await c.env.DB.prepare("PRAGMA page_count").first<{ page_count?: number; pageCount?: number }>();
    const pageSizeRow = await c.env.DB.prepare("PRAGMA page_size").first<{ page_size?: number; pageSize?: number }>();
    const pageCount = pageCountRow?.page_count ?? pageCountRow?.pageCount ?? 0;
    const pragmaPageSize = pageSizeRow?.page_size ?? pageSizeRow?.pageSize ?? 0;
    if (pageCount > 0 && pragmaPageSize > 0) {
      databaseSize = pageCount * pragmaPageSize;
    }
  } catch {
    databaseSize = -1;
  }

  const response = {
    database: {
      driver: "cloudflare-d1",
      sizeBytes: databaseSize,
    },
    localStorageBytes,
    generatedTime: {
      seconds: Math.floor(Date.now() / 1000),
      nanos: 0,
    },
  };

  await putCachedJson(c.env.CACHE, "instance:stats", response, 60);
  if (c.req.path.startsWith("/api/v1/")) return c.json(response);
  return c.json(formatInstanceStats(response));
});

function formatInstanceStats(stats: { database: { driver: string; sizeBytes: number }; localStorageBytes: number; generatedTime: { seconds: number } }) {
  return {
    database: { ...stats.database, sizeBytes: String(stats.database.sizeBytes) },
    localStorageBytes: String(stats.localStorageBytes),
    generatedTime: new Date(stats.generatedTime.seconds * 1000).toISOString(),
  };
}

instanceRoutes.get("/configuration", authRequired, (c) => {
  if (c.get("user").role !== "ADMIN") return c.json({ error: "Admin only" }, 403);
  return c.json({ serial: "0", managedResources: [] });
});
