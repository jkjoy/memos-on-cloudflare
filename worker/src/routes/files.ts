import { Hono, type Context } from "hono";
import { accepts } from "hono/accepts";
import { getCookie } from "hono/cookie";
import type { Env, UserPayload } from "../types";
import { authOptional } from "../middleware/auth";
import { verifyRefreshToken } from "../auth/jwt";
import * as shareDB from "../db/share";
import * as memoDB from "../db/memo";
import { getAttachmentReadDeniedStatus, type AttachmentRow } from "./attachments";
import { exportMemoArchive } from "./memo-transfer";
import { findUserById } from "../db/user";
import { detectAndroidMotionPhoto } from "../motion-photo";

type FileApp = { Bindings: Env; Variables: { user: UserPayload } };

export const fileRoutes = new Hono<FileApp>();

const UNSAFE_MIME_TYPES = new Set([
  "text/html",
  "text/xml",
  "image/svg+xml",
  "application/xhtml+xml",
]);

const attachmentErrors = {
  401: { error: "Authentication required", zh: "请登录有访问权限的账号后重试。", en: "Sign in with an account that has access and try again." },
  403: { error: "Permission denied", zh: "当前账号没有访问此附件的权限。", en: "Your account does not have access to this attachment." },
  404: { error: "Attachment not found", zh: "附件不存在或当前账号无权查看。", en: "The attachment may be unavailable or you may not have access." },
};

function attachmentError(c: Context<FileApp>, status: 401 | 403 | 404) {
  c.header("Cache-Control", "private, no-store");
  c.header("Vary", "Accept, Accept-Language", { append: true });
  const error = attachmentErrors[status];
  const format = accepts(c, {
    header: "Accept",
    supports: ["text/html", "application/json"],
    default: "application/json",
    match: (values, options) => values.find(({ type, q }) => q > 0 && options.supports.includes(type))?.type ?? options.default,
  });
  if (format !== "text/html") return c.json({ error: error.error }, status);

  const language = accepts(c, {
    header: "Accept-Language",
    supports: ["zh", "en"],
    default: "en",
    match: (values, options) => values
      .filter(({ q }) => q > 0)
      .map(({ type }) => type.toLowerCase().split("-")[0])
      .find((type) => options.supports.includes(type)) ?? options.default,
  });
  const chinese = language === "zh";
  const title = chinese ? "无法访问附件" : "Unable to access attachment";
  const description = chinese ? error.zh : error.en;
  c.header("Content-Language", chinese ? "zh-Hans" : "en");
  c.header("X-Content-Type-Options", "nosniff");
  return c.html(`<!doctype html>
<html lang="${chinese ? "zh-Hans" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${description}</p>
  </main>
</body>
</html>`, status);
}

function parseRangeHeader(rangeHeader: string | undefined, totalSize: number) {
  if (!rangeHeader || totalSize <= 0) {
    return undefined;
  }

  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) {
    return undefined;
  }

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    return undefined;
  }

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return undefined;
    }
    start = Math.max(totalSize - suffixLength, 0);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= totalSize) {
    return undefined;
  }

  end = Math.min(end, totalSize - 1);
  return { start, end, length: end - start + 1 };
}

const resolveUserFromRequest = async (c: { req: { header: (name: string) => string | undefined }; env: Env; get: (key: "user") => UserPayload | undefined }) => {
  const existingUser = c.get("user");
  if (existingUser) {
    return existingUser;
  }

  const refreshToken = getCookie(c as any, "memos_refresh");
  if (!refreshToken) {
    return undefined;
  }

  try {
    const claims = await verifyRefreshToken(refreshToken, c.env.JWT_SECRET);
    if (!claims.tid) return undefined;
    const session = await c.env.DB.prepare("SELECT 1 FROM auth_session WHERE token_id = ? AND user_id = ? AND expires_ts > unixepoch()")
      .bind(claims.tid, Number(claims.sub)).first();
    const user = session && await findUserById(c.env.DB, Number(claims.sub));
    if (!user || user.row_status !== "NORMAL") return undefined;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      status: user.row_status,
    };
  } catch {
    return undefined;
  }
};

fileRoutes.on(["HEAD", "GET"], "/users/:username/export", authOptional, async (c) => {
  return exportMemoArchive(c, await resolveUserFromRequest(c));
});

async function hasValidShareTokenForAttachment(db: D1Database, token: string | undefined, memoId: number | null) {
  if (!token || !memoId) {
    return false;
  }

  const share = await shareDB.getShareByUid(db, token);
  if (!share || share.memo_id !== memoId) {
    return false;
  }

  return !share.expires_ts || share.expires_ts >= Math.floor(Date.now() / 1000);
}

// Serve attachment file
fileRoutes.on("GET", ["/attachments/:uid", "/attachments/:uid/:filename"], authOptional, async (c) => {
  const uid = c.req.param("uid");

  const att = await c.env.DB.prepare(
    "SELECT * FROM attachment WHERE uid = ?"
  ).bind(uid).first<AttachmentRow>();

  if (!att) return attachmentError(c, 404);

  const hasShareAccess = await hasValidShareTokenForAttachment(c.env.DB, c.req.query("share_token") || c.req.query("shareToken"), att.memo_id);

  const user = await resolveUserFromRequest(c);
  const denied = await getAttachmentReadDeniedStatus(c.env.DB, att, user, hasShareAccess);
  if (denied) return attachmentError(c, denied);
  const memo = att.memo_id ? await memoDB.getMemoById(c.env.DB, att.memo_id) : null;
  const publicAccess = memo?.row_status === "NORMAL" && memo.visibility === "PUBLIC" && await memoDB.allowsAnonymousMemoAccess(c.env.DB);
  const cacheControl = publicAccess && !hasShareAccess ? "public, no-cache" : "private, no-store";

  if (att.storage_type === "EXTERNAL") {
    try {
      const target = new URL(att.reference);
      return target.protocol === "http:" || target.protocol === "https:" ? Response.redirect(target.href, 302) : attachmentError(c, 404);
    } catch {
      return attachmentError(c, 404);
    }
  }

  const wantsMotion = c.req.query("motion") === "true";
  let offset = 0;
  if (wantsMotion) {
    const payload = JSON.parse(att.payload || "{}");
    if (payload.motionMedia?.family !== "ANDROID_MOTION_PHOTO" && payload.motionMedia?.family !== 2) {
      return c.json({ error: "Attachment does not have a motion clip" }, 400);
    }
    const start = payload.motionVideoStart ?? (await detectAndroidMotionPhoto(c.env.BUCKET, att.reference, att.size))?.videoStart;
    if (!Number.isSafeInteger(start) || start < 2 || start >= att.size) return attachmentError(c, 404);
    offset = start;
  }
  const size = att.size - offset;
  const range = parseRangeHeader(c.req.header("Range"), size);
  const r2Range = range ? { offset: offset + range.start, length: range.length } : offset ? { offset, length: size } : undefined;
  const r2Object = await c.env.BUCKET.get(att.reference, r2Range ? { range: r2Range } : undefined);
  if (!r2Object) return attachmentError(c, 404);

  let contentType = wantsMotion ? "video/mp4" : att.type || "application/octet-stream";
  if (UNSAFE_MIME_TYPES.has(contentType.split(";")[0].trim().toLowerCase())) {
    contentType = "application/octet-stream";
  }

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };

  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
    headers["Content-Length"] = String(range.length);
    return new Response(r2Object.body, { status: 206, headers });
  }

  headers["Content-Length"] = String(size);

  return new Response(r2Object.body, { status: 200, headers });
});

// Serve user avatar
fileRoutes.get("/users/:identifier/avatar", async (c) => {
  const identifier = c.req.param("identifier");

  const user = await c.env.DB.prepare(
    "SELECT avatar_url FROM user WHERE username = ? OR id = ?"
  ).bind(identifier, Number(identifier) || 0).first<{ avatar_url: string }>();

  if (!user || !user.avatar_url) {
    // Return default avatar SVG
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <circle cx="50" cy="50" r="50" fill="#e2e8f0"/>
      <circle cx="50" cy="35" r="18" fill="#94a3b8"/>
      <ellipse cx="50" cy="85" rx="30" ry="25" fill="#94a3b8"/>
    </svg>`;
    return new Response(svg, {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" },
    });
  }

  // If avatar is an R2 reference
  if (user.avatar_url.startsWith("avatars/")) {
    const r2Object = await c.env.BUCKET.get(user.avatar_url);
    if (r2Object) {
      return new Response(r2Object.body, {
        headers: {
          "Content-Type": r2Object.httpMetadata?.contentType || "image/png",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
  }

  // Redirect to external URL
  return Response.redirect(user.avatar_url, 302);
});
