import { Hono, type Context } from "hono";
import { checkUploadQuota } from "../db/usage";
import { findUserById } from "../db/user";
import type { Env, UserPayload } from "../types";
import { authOptional, authRequired } from "../middleware/auth";
import * as settingDB from "../db/setting";
import { createErrorBody } from "../error";
import * as memoDB from "../db/memo";
import { buildAttachmentFilterWhere, MemoFilterError } from "../filter/memo-filter";
import { detectAndroidMotionPhoto } from "../motion-photo";
import { addPublicAttachmentUrls, revokePublicAttachments } from "../public-attachments";

type AttApp = { Bindings: Env; Variables: { user: UserPayload } };

export const attachmentRoutes = new Hono<AttApp>();

export interface AttachmentRow {
  id: number;
  uid: string;
  creator_id: number;
  created_ts: number;
  updated_ts: number;
  filename: string;
  type: string;
  size: number;
  memo_id: number | null;
  storage_type: string;
  reference: string;
  payload: string;
  creator_username?: string;
  memo_uid?: string;
}

const nowTs = () => Math.floor(Date.now() / 1000);

const attachmentWithNames = `SELECT attachment.*, user.username AS creator_username, memo.uid AS memo_uid
  FROM attachment LEFT JOIN user ON user.id = attachment.creator_id LEFT JOIN memo ON memo.id = attachment.memo_id`;

export function formatAttachment(att: AttachmentRow, memoUid = att.memo_uid, legacy = false) {
  const { motionMedia, mediaMetadata } = JSON.parse(att.payload || "{}");
  return {
    name: `attachments/${att.uid}`,
    creator: `users/${att.creator_username || att.creator_id}`,
    createTime: new Date(att.created_ts * 1000).toISOString(),
    filename: att.filename,
    type: att.type,
    size: legacy ? att.size : String(att.size),
    ...(memoUid ? { memo: `memos/${memoUid}` } : {}),
    externalLink: att.storage_type === "EXTERNAL" ? att.reference : "",
    motionMedia,
    mediaMetadata,
    ...(legacy ? {
      id: att.id, uid: att.uid, creatorId: att.creator_id, memoId: att.memo_id, storageType: att.storage_type,
      reference: att.reference, updateTime: new Date(att.updated_ts * 1000).toISOString(),
    } : {}),
  };
}

function decodeBase64Content(content: string): ArrayBuffer {
  const base64 = (content.includes(",") ? content.slice(content.indexOf(",") + 1) : content).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

type MemoTargetResolution = { memoId: number | null; memoUid?: string } | { error: string; status: 403 | 404 };

async function resolveWritableMemoId(db: D1Database, user: UserPayload, memoName?: string | number | null): Promise<MemoTargetResolution> {
  if (memoName === undefined || memoName === null || memoName === "") {
    return { memoId: null };
  }

  const memo = await memoDB.getMemoByToken(db, String(memoName));
  if (!memo) {
    return { error: "Memo not found", status: 404 };
  }
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return { error: "Permission denied", status: 403 };
  }
  if (memo.space_id && user.role !== "ADMIN" && !(await db.prepare("SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ?")
    .bind(memo.space_id, user.id).first())) return { error: "Permission denied", status: 403 };
  return { memoId: memo.id, memoUid: memo.uid };
}

async function findAttachmentByToken(db: D1Database, token: string): Promise<AttachmentRow | null> {
  const normalized = token.startsWith("attachments/") ? token.slice("attachments/".length) : token;
  return db.prepare(`${attachmentWithNames} WHERE attachment.uid = ? OR attachment.id = ? ORDER BY attachment.uid = ? DESC LIMIT 1`)
    .bind(normalized, /^\d+$/.test(normalized) ? Number(normalized) : 0, normalized)
    .first<AttachmentRow>();
}

function createPlaceholders(count: number) {
  return Array.from({ length: count }, () => "?").join(", ");
}

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function findAttachmentsByTokens(db: D1Database, tokens: string[]): Promise<AttachmentRow[]> {
  const normalizedTokens = [...new Set(tokens.map((token) => token.startsWith("attachments/") ? token.slice("attachments/".length) : token).filter(Boolean))];
  const attachmentsById = new Map<number, AttachmentRow>();
  if (normalizedTokens.length === 0) {
    return [];
  }

  for (const tokenChunk of chunkValues(normalizedTokens, 45)) {
    const numericIds = tokenChunk
      .map((token) => Number(token))
      .filter((id) => Number.isInteger(id) && id > 0);
    const conditions = [`uid IN (${createPlaceholders(tokenChunk.length)})`];
    const params: Array<string | number> = [...tokenChunk];

    if (numericIds.length > 0) {
      conditions.push(`id IN (${createPlaceholders(numericIds.length)})`);
      params.push(...numericIds);
    }

    const { results } = await db.prepare(
      `SELECT * FROM attachment WHERE ${conditions.join(" OR ")}`
    ).bind(...params).all<AttachmentRow>();
    for (const attachment of results) {
      attachmentsById.set(attachment.id, attachment);
    }
  }

  const byUid = new Map([...attachmentsById.values()].map((attachment) => [attachment.uid, attachment]));
  return Array.from(new Set(normalizedTokens.flatMap((token) => {
    const attachment = byUid.get(token) ?? (/^\d+$/.test(token) ? attachmentsById.get(Number(token)) : undefined);
    return attachment ? [attachment] : [];
  })));
}

export async function getAttachmentReadDeniedStatus(db: D1Database, att: Pick<AttachmentRow, "memo_id" | "creator_id">, user?: UserPayload, shared = false): Promise<401 | 403 | 404 | undefined> {
  if (!att.memo_id) {
    return user ? (att.creator_id === user.id || user.role === "ADMIN") ? undefined : 403 : 401;
  }
  const memo = await memoDB.getMemoById(db, att.memo_id);
  return memo ? memoDB.getMemoReadDeniedStatus(db, memo, user, shared) : 404;
}

const DEFAULT_MAX_UPLOAD_SIZE_MB = 100;
const MAX_CHUNK_SIZE = 2 * 1024 * 1024;
const UPLOAD_EXPIRY_SECONDS = 30 * 60;
const ATTACHMENT_ID_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/;

const getMaxUploadSizeMb = async (db: D1Database) => {
  const setting = await settingDB.getInstanceSetting(db, "STORAGE");
  if (!setting) {
    return DEFAULT_MAX_UPLOAD_SIZE_MB;
  }
  try {
    const parsed = JSON.parse(setting.value) || {};
    const limit = Number(parsed.uploadSizeLimitMb ?? parsed.local?.uploadSizeLimitMb);
    return limit > 0 ? limit : DEFAULT_MAX_UPLOAD_SIZE_MB;
  } catch {
    return DEFAULT_MAX_UPLOAD_SIZE_MB;
  }
};

interface AttachmentInput {
  filename?: string;
  type?: string;
  memo?: string;
  content?: string;
  motionMedia?: unknown;
  mediaMetadata?: unknown;
}

function normalizeFileType(filename: string, type?: string): string {
  const extension = filename.split(".").at(-1)?.toLowerCase() || "";
  const knownTypes: Record<string, string> = {
    heic: "image/heic", heif: "image/heif", jpg: "image/jpeg", jpeg: "image/jpeg",
    png: "image/png", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg",
    wav: "audio/wav", pdf: "application/pdf", txt: "text/plain", zip: "application/zip",
  };
  return type?.split(";")[0].trim().toLowerCase() || knownTypes[extension] || "application/octet-stream";
}

function attachmentPayload(input: AttachmentInput) {
  return JSON.stringify({ motionMedia: input.motionMedia, mediaMetadata: input.mediaMetadata });
}

async function withDetectedMotionPhoto(bucket: R2Bucket, key: string, uid: string, type: string, size: number, payload: string) {
  if (type !== "image/jpeg" && type !== "image/jpg") return payload;
  const input = JSON.parse(payload);
  if (input.motionMedia) return payload;
  const motion = await detectAndroidMotionPhoto(bucket, key, size);
  if (!motion) return payload;
  return JSON.stringify({
    ...input,
    motionVideoStart: motion.videoStart,
    motionMedia: {
      family: "ANDROID_MOTION_PHOTO",
      role: "CONTAINER",
      groupId: uid,
      presentationTimestampUs: motion.presentationTimestampUs,
      hasEmbeddedVideo: true,
    },
  });
}

function isValidFilename(filename: string) {
  return filename.length > 0 && filename.length <= 255 && !/[\\/\u0000-\u001f]/.test(filename) && filename !== "." && filename !== "..";
}

interface UploadSpec {
  attachment?: AttachmentInput;
  attachmentId?: string;
  totalSize?: string | number;
  replaceAttachment?: string;
}

interface StoredUploadSpec {
  uid: string;
  filename: string;
  type: string;
  memo?: string;
  payload: string;
  replace?: { id: number; reference: string };
}

interface UploadRow {
  id: string;
  total_size: number;
  committed_size: number;
  chunks: string;
  last_offset: number | null;
  last_digest: string | null;
  result: string | null;
  spec: string;
}

type AttachmentContext = Context<AttApp>;

function uploadResponse(c: AttachmentContext, upload: UploadRow, attachment?: ReturnType<typeof formatAttachment>) {
  return c.json({
    uploadId: upload.id,
    committedSize: String(upload.committed_size),
    maxChunkSize: MAX_CHUNK_SIZE,
    ...(attachment ? { attachment } : {}),
  });
}

function stagedChunkKeys(upload: UploadRow): string[] {
  return JSON.parse(upload.chunks);
}

async function assembleUpload(bucket: R2Bucket, upload: UploadRow, key: string, type: string) {
  const options = { httpMetadata: { contentType: type } };
  if (upload.total_size === 0) return bucket.put(key, new ArrayBuffer(0), options);
  const stream = new FixedLengthStream(upload.total_size);
  const copy = async () => {
    try {
      for (const chunkKey of stagedChunkKeys(upload)) {
        const chunk = await bucket.get(chunkKey);
        if (!chunk) throw new Error("Upload chunk missing");
        await chunk.body.pipeTo(stream.writable, { preventClose: true, preventAbort: true });
      }
      await stream.writable.close();
    } catch (error) {
      await stream.writable.abort(error);
      throw error;
    }
  };
  const [object] = await Promise.all([bucket.put(key, stream.readable, options), copy()]);
  return object;
}

async function finishUpload(c: AttachmentContext, upload: UploadRow) {
  const user = c.get("user");
  const spec: StoredUploadSpec = JSON.parse(upload.spec);
  const { DB, BUCKET } = c.env;
  const memo = await resolveWritableMemoId(DB, user, spec.memo);
  if ("error" in memo) return c.json({ error: memo.error }, memo.status);
  const key = `attachments/${spec.uid}/${upload.id}/${spec.filename}`;
  const existing = await findAttachmentByToken(DB, spec.uid);
  if (spec.replace && existing?.reference !== key) {
    if (existing?.id !== spec.replace.id) return c.json({ error: "Attachment not found" }, 404);
    if (existing.creator_id !== user.id && user.role !== "ADMIN") return c.json({ error: "Permission denied" }, 403);
    if (existing.reference !== spec.replace.reference) return c.json({ error: "Attachment changed during the upload" }, 409);
  }
  if (!spec.replace && existing?.uid === spec.uid && existing.reference !== key) {
    return c.json({ error: "Attachment already exists" }, 409);
  }
  if (existing?.reference !== key) {
    const owner = existing && existing.creator_id !== user.id ? await findUserById(DB, existing.creator_id) : user;
    if (owner) {
      const quota = await checkUploadQuota(DB, owner, upload.total_size, existing?.storage_type === "R2" ? existing.size : 0);
      if (quota) return c.json(quota, 429);
    }
    if (!(await BUCKET.head(key))) {
      try {
        await assembleUpload(BUCKET, upload, key, spec.type);
      } catch (error) {
        if (!(await BUCKET.head(key))) throw error;
      }
    }
    const payload = spec.replace ? spec.payload : await withDetectedMotionPhoto(BUCKET, key, spec.uid, spec.type, upload.total_size, spec.payload);
    if (spec.replace) await revokePublicAttachments(c.env, [spec.replace.id]);
    const updated = spec.replace
      ? await DB.prepare(
        `UPDATE attachment SET filename = ?, type = ?, size = ?, reference = ?, payload = ?, updated_ts = unixepoch()
         WHERE id = ? AND reference = ? RETURNING id`,
      ).bind(spec.filename, spec.type, upload.total_size, key, payload, spec.replace.id, spec.replace.reference).first()
      : await DB.prepare(
        `INSERT INTO attachment (uid, creator_id, filename, type, size, memo_id, storage_type, reference, payload)
         VALUES (?, ?, ?, ?, ?, ?, 'R2', ?, ?) ON CONFLICT(uid) DO NOTHING RETURNING id`,
      ).bind(spec.uid, user.id, spec.filename, spec.type, upload.total_size, memo.memoId, key, payload).first();
    if (!updated && (await findAttachmentByToken(DB, spec.uid))?.reference !== key) {
      c.executionCtx.waitUntil(BUCKET.delete(key));
      return c.json({ error: "Attachment changed during the upload" }, 409);
    }
  }

  const stored = await findAttachmentByToken(DB, spec.uid);
  if (!stored || stored.reference !== key) return c.json({ error: "Attachment changed during the upload" }, 409);
  const attachment = formatAttachment(stored);
  await DB.prepare("UPDATE attachment_upload SET result = ?, chunks = '[]', updated_ts = unixepoch() WHERE id = ?")
    .bind(JSON.stringify(attachment), upload.id).run();
  const cleanup = stagedChunkKeys(upload);
  if (spec.replace) cleanup.push(spec.replace.reference);
  if (cleanup.length) c.executionCtx.waitUntil(deleteBucketKeys(BUCKET, cleanup));
  return uploadResponse(c, upload, attachment);
}

export async function deleteBucketKeys(bucket: R2Bucket, keys: string[]) {
  for (const chunk of chunkValues(keys, 1000)) await bucket.delete(chunk);
}

attachmentRoutes.post("/upload", authRequired, async (c) => {
  const user = c.get("user");
  const { DB, BUCKET } = c.env;
  const body = await c.req.json<{
    spec?: UploadSpec;
    uploadId?: string;
    writeOffset?: string | number;
    data?: string;
    finishWrite?: boolean;
  }>();
  if (Boolean(body.spec) === Boolean(body.uploadId)) return c.json({ error: "Provide spec or upload ID" }, 400);
  const expiresBefore = nowTs() - UPLOAD_EXPIRY_SECONDS;
  const { results: expired } = await DB.prepare(
    "DELETE FROM attachment_upload WHERE id IN (SELECT id FROM attachment_upload WHERE updated_ts < ? LIMIT 24) RETURNING chunks",
  ).bind(expiresBefore).all<Pick<UploadRow, "chunks">>();
  const expiredKeys = expired.flatMap(({ chunks }) => JSON.parse(chunks) as string[]);
  if (expiredKeys.length) c.executionCtx.waitUntil(deleteBucketKeys(BUCKET, expiredKeys));

  let data: ArrayBuffer;
  try { data = decodeBase64Content(body.data ?? ""); }
  catch { return c.json({ error: "Invalid base64 chunk" }, 400); }
  if (data.byteLength > MAX_CHUNK_SIZE) return c.json({ error: "Chunk exceeds the maximum size" }, 400);
  const offset = Number(body.writeOffset ?? 0);
  const now = nowTs();
  let upload: UploadRow | null;
  if (body.spec) {
    const { attachment, attachmentId, replaceAttachment } = body.spec;
    const filename = attachment?.filename ?? "";
    const totalSize = Number(body.spec.totalSize ?? 0);
    const maxSize = await getMaxUploadSizeMb(DB);
    if (!isValidFilename(filename) || attachment?.content) return c.json({ error: "Invalid upload attachment metadata" }, 400);
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) return c.json({ error: "Invalid attachment size" }, 400);
    if (totalSize > maxSize * 1024 * 1024) return c.json({ error: `File exceeds ${maxSize} MB` }, 413);
    if (attachmentId && !ATTACHMENT_ID_PATTERN.test(attachmentId)) return c.json({ error: "Invalid attachment ID" }, 400);
    if ((data.byteLength > 0 || body.finishWrite) && offset !== 0) return c.json({ error: "Invalid starting offset" }, 409);
    if (data.byteLength > totalSize || (body.finishWrite && data.byteLength !== totalSize)) {
      return c.json({ error: "Chunk does not match the declared upload size" }, 400);
    }
    if (replaceAttachment && (attachmentId || attachment?.memo)) return c.json({ error: "Replacement must keep the original ID and memo" }, 400);
    const replaced = replaceAttachment ? await findAttachmentByToken(DB, replaceAttachment) : null;
    if (replaceAttachment && !replaced) return c.json({ error: "Attachment not found" }, 404);
    if (replaced) {
      if (replaced.creator_id !== user.id && user.role !== "ADMIN") return c.json({ error: "Permission denied" }, 403);
      if (replaced.storage_type !== "R2" || JSON.parse(replaced.payload || "{}").motionMedia) {
        return c.json({ error: "Attachment cannot be replaced" }, 409);
      }
    }
    const memoName = attachment?.memo;
    const memo = await resolveWritableMemoId(DB, user, memoName);
    if ("error" in memo) return c.json({ error: memo.error }, memo.status);
    const spec: StoredUploadSpec = {
      uid: replaced?.uid ?? attachmentId ?? crypto.randomUUID().replace(/-/g, "").slice(0, 22),
      filename,
      type: normalizeFileType(filename, attachment?.type),
      memo: memoName,
      payload: attachmentPayload(attachment ?? {}),
      ...(replaced ? { replace: { id: replaced.id, reference: replaced.reference } } : {}),
    };
    upload = await DB.prepare(
      `INSERT INTO attachment_upload (id, creator_id, total_size, spec)
       SELECT ?, ?, ?, ? WHERE (
         SELECT COUNT(*) FROM attachment_upload WHERE creator_id = ? AND updated_ts >= ? AND result IS NULL
       ) < 8 RETURNING *`,
    ).bind(crypto.randomUUID(), user.id, totalSize, JSON.stringify(spec), user.id, expiresBefore).first<UploadRow>();
    if (!upload) return c.json({ error: "Too many unfinished uploads" }, 429);
  } else {
    upload = await DB.prepare(
      "UPDATE attachment_upload SET updated_ts = ? WHERE id = ? AND creator_id = ? AND updated_ts >= ? RETURNING *",
    ).bind(now, body.uploadId!, user.id, expiresBefore).first<UploadRow>();
    if (!upload) return c.json({ error: "Upload not found" }, 404);
  }
  if (upload.result) return uploadResponse(c, upload, JSON.parse(upload.result));
  if (!data.byteLength && !body.finishWrite) return uploadResponse(c, upload);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + data.byteLength > upload.total_size) {
    return c.json({ error: "Invalid write offset" }, 400);
  }
  if (body.finishWrite && offset + data.byteLength !== upload.total_size) return c.json({ error: "Incomplete upload" }, 409);
  if (data.byteLength) {
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (offset === upload.committed_size) {
      const key = `uploads/${upload.id}/${offset}-${digest}`;
      await BUCKET.put(key, data);
      const committed = await DB.prepare(
        `UPDATE attachment_upload SET committed_size = ?, chunks = json_insert(chunks, '$[#]', ?), last_offset = ?,
           last_digest = ?, updated_ts = unixepoch() WHERE id = ? AND committed_size = ? AND result IS NULL RETURNING *`,
      ).bind(offset + data.byteLength, key, offset, digest, upload.id, offset).first<UploadRow>();
      if (committed) {
        upload = committed;
      } else {
        const current = await DB.prepare("SELECT * FROM attachment_upload WHERE id = ?").bind(upload.id).first<UploadRow>();
        if (!current || current.last_offset !== offset || current.last_digest !== digest) {
          c.executionCtx.waitUntil(BUCKET.delete(key));
          return c.json({ error: "Upload offset changed" }, 409);
        }
        upload = current;
      }
    } else if (upload.last_offset !== offset || upload.last_digest !== digest) {
      return c.json({ error: "Unexpected write offset" }, 409);
    }
  } else if (offset !== upload.committed_size) {
    return c.json({ error: "Unexpected write offset" }, 409);
  }
  if (upload.result) return uploadResponse(c, upload, JSON.parse(upload.result));
  return body.finishWrite ? finishUpload(c, upload) : uploadResponse(c, upload);
});

// Upload attachment
attachmentRoutes.post("/", authRequired, async (c) => {
  const user = c.get("user");
  const contentType = c.req.header("content-type") || "";
  const maxUploadSizeMb = await getMaxUploadSizeMb(c.env.DB);
  const maxUploadSize = maxUploadSizeMb * 1024 * 1024;

  let filename: string;
  let fileType: string;
  let fileData: ArrayBuffer;
  let memoId: number | null = null;
  let attachment: AttachmentInput = {};
  let uid = c.req.query("attachmentId") || c.req.query("attachment_id");

  if (contentType.includes("multipart/form-data")) {
    const formData = await c.req.formData();
    const file = (formData.get("file") || formData.get("attachment") || formData.get("content")) as File | string | null;
    if (!(file instanceof File)) return c.json({ error: "No file provided" }, 400);
    if (file.size > maxUploadSize) {
      return c.json(
        createErrorBody(`File too large. Maximum upload size is ${maxUploadSizeMb}MB.`, {
          errorKey: "message.maximum-upload-size-is",
          errorParams: { size: maxUploadSizeMb },
        }),
        413,
      );
    }
    filename = file.name;
    fileType = file.type;
    fileData = await file.arrayBuffer();
    const resolvedMemo = await resolveWritableMemoId(c.env.DB, user, formData.get("memo")?.toString() || null);
    if ("error" in resolvedMemo) return c.json({ error: resolvedMemo.error }, resolvedMemo.status);
    memoId = resolvedMemo.memoId;
  } else {
    const body = await c.req.json<AttachmentInput & { attachment?: AttachmentInput; attachmentId?: string }>();
    attachment = body.attachment ?? body;
    uid ??= body.attachmentId;
    filename = attachment.filename || (c.req.path.startsWith("/api/v1/") ? "unnamed" : "");
    fileType = normalizeFileType(filename, attachment.type);
    const resolvedMemo = await resolveWritableMemoId(c.env.DB, user, attachment.memo);
    if ("error" in resolvedMemo) return c.json({ error: resolvedMemo.error }, resolvedMemo.status);
    memoId = resolvedMemo.memoId;

    try { fileData = decodeBase64Content(attachment.content ?? ""); }
    catch { return c.json({ error: "Invalid base64 attachment content" }, 400); }
    if (fileData.byteLength > maxUploadSize) {
      return c.json(
        createErrorBody(`File too large. Maximum upload size is ${maxUploadSizeMb}MB.`, {
          errorKey: "message.maximum-upload-size-is",
          errorParams: { size: maxUploadSizeMb },
        }),
        413,
      );
    }
  }

  if (!isValidFilename(filename)) return c.json({ error: "Invalid attachment filename" }, 400);
  const quota = await checkUploadQuota(c.env.DB, user, fileData.byteLength);
  if (quota) return c.json(quota, 429);
  if (uid && !ATTACHMENT_ID_PATTERN.test(uid)) return c.json({ error: "Invalid attachment ID" }, 400);
  uid ||= crypto.randomUUID().replace(/-/g, "").slice(0, 22);
  const r2Key = `attachments/${uid}/${crypto.randomUUID()}/${filename}`;

  // Store in R2
  await c.env.BUCKET.put(r2Key, fileData, {
    httpMetadata: { contentType: fileType },
  });
  const payload = await withDetectedMotionPhoto(c.env.BUCKET, r2Key, uid, fileType, fileData.byteLength, attachmentPayload(attachment));

  // Store metadata in D1
  const createdTs = nowTs();
  const att = await c.env.DB.prepare(
    `INSERT INTO attachment (uid, creator_id, created_ts, updated_ts, filename, type, size, memo_id, storage_type, reference, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'R2', ?, ?) ON CONFLICT(uid) DO NOTHING RETURNING *`
  )
    .bind(uid, user.id, createdTs, createdTs, filename, fileType, fileData.byteLength, memoId, r2Key, payload)
    .first<AttachmentRow>();

  if (!att) {
    c.executionCtx.waitUntil(c.env.BUCKET.delete(r2Key));
    return c.json({ error: "Attachment already exists" }, 409);
  }

  const legacy = c.req.path.startsWith("/api/v1/");
  return c.json(formatAttachment((await findAttachmentByToken(c.env.DB, uid))!, undefined, legacy), legacy ? 201 : 200);
});

// List attachments
attachmentRoutes.get("/", authRequired, async (c) => {
  const user = c.get("user");
  const legacy = c.req.path.startsWith("/api/v1/");
  const pageSize = Math.min(Number(c.req.query("pageSize") ?? c.req.query("page_size")) || 50, 1000);
  const pageToken = c.req.query("pageToken") ?? c.req.query("page_token");
  const filter = c.req.query("filter") || "";
  let offset = 0;
  if (pageToken) {
    try { offset = Number(atob(pageToken)); } catch { return c.json({ error: "Invalid page token" }, 400); }
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    return c.json({ error: "Invalid pagination" }, 400);
  }
  let compiledFilter;
  try {
    compiledFilter = await buildAttachmentFilterWhere(c.env.DB, filter, user);
  } catch (error) {
    return c.json({ error: error instanceof MemoFilterError ? error.message : "Invalid attachment filter" }, 400);
  }
  const access = memoDB.readableMemoCondition(user);
  const accessWhere = legacy ? "attachment.creator_id = ?" :
    `((attachment.memo_id IS NULL AND attachment.creator_id = ?) OR (memo.row_status = 'NORMAL' AND ${access.sql}) OR (memo.row_status = 'ARCHIVED' AND memo.creator_id = ?))`;
  const accessParams = legacy ? [user.id] : [user.id, ...access.params, user.id];
  const params = [...accessParams, ...compiledFilter.params];
  const whereClause = `WHERE ${accessWhere} AND ${compiledFilter.sql}`;

  const countResult = await c.env.DB.prepare(
    `SELECT COUNT(*) as total FROM attachment LEFT JOIN memo ON memo.id = attachment.memo_id ${whereClause}`
  ).bind(...params).first<{ total: number }>();
  const total = countResult?.total ?? 0;

  const { results } = await c.env.DB.prepare(
    `${attachmentWithNames} ${whereClause} ORDER BY attachment.created_ts DESC, attachment.id DESC LIMIT ? OFFSET ?`
  ).bind(...params, pageSize, offset).all<AttachmentRow>();

  const nextPageToken = offset + pageSize < total ? btoa(String(offset + pageSize)) : "";
  const attachments = results.map((attachment) => formatAttachment(attachment, undefined, legacy));

  return c.json({
    attachments: legacy ? attachments : await addPublicAttachmentUrls(c.env, attachments, c.executionCtx),
    nextPageToken,
    ...(legacy ? { totalSize: total } : {}),
  });
});

// Get attachment
attachmentRoutes.get("/:id", authOptional, async (c) => {
  const att = await findAttachmentByToken(c.env.DB, c.req.param("id"));
  if (!att) return c.json({ error: "Not found" }, 404);
  const deniedStatus = await getAttachmentReadDeniedStatus(c.env.DB, att, c.get("user"));
  if (deniedStatus) {
    return c.json({ error: deniedStatus === 401 ? "Authentication required" : "Permission denied" }, deniedStatus);
  }
  const legacy = c.req.path.startsWith("/api/v1/");
  const attachment = formatAttachment(att, undefined, legacy);
  if (legacy) return c.json(attachment);
  const [published] = await addPublicAttachmentUrls(c.env, [attachment], c.executionCtx);
  return c.json(published);
});

// Update attachment
attachmentRoutes.patch("/:id", authRequired, async (c) => {
  const user = c.get("user");
  type UpdateFields = { filename?: string; memoId?: number | null; memo?: string | null };
  const request = await c.req.json<UpdateFields & { attachment?: UpdateFields; updateMask?: string }>();
  const body = request.attachment ?? request;
  const legacy = c.req.path.startsWith("/api/v1/");
  const mask = c.req.query("updateMask") || c.req.query("update_mask") || request.updateMask;
  if ((!legacy && (mask ? mask !== "filename" : body.filename === undefined)) || (body.filename !== undefined && !isValidFilename(body.filename))) {
    return c.json({ error: "A valid filename is required" }, 400);
  }

  const att = await findAttachmentByToken(c.env.DB, c.req.param("id"));
  if (!att) return c.json({ error: "Not found" }, 404);
  if (att.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const updates: string[] = [];
  const params: (string | number | null)[] = [];

  if (body.filename !== undefined) { updates.push("filename = ?"); params.push(body.filename); }
  if (legacy && (body.memoId !== undefined || body.memo !== undefined)) {
    const resolvedMemo = await resolveWritableMemoId(c.env.DB, user, body.memo ?? body.memoId ?? null);
    if ("error" in resolvedMemo) return c.json({ error: resolvedMemo.error }, resolvedMemo.status);
    if (resolvedMemo.memoId !== att.memo_id) await revokePublicAttachments(c.env, [att.id]);
    updates.push("memo_id = ?");
    params.push(resolvedMemo.memoId);
  }

  if (updates.length > 0) {
    updates.push("updated_ts = strftime('%s', 'now')");
    params.push(att.id);
    await c.env.DB.prepare(`UPDATE attachment SET ${updates.join(", ")} WHERE id = ?`)
      .bind(...params).run();
  }

  const updated = await findAttachmentByToken(c.env.DB, att.uid);
  return c.json(formatAttachment(updated!, undefined, legacy));
});

// Delete attachment
attachmentRoutes.delete("/:id", authRequired, async (c) => {
  const user = c.get("user");

  const att = await findAttachmentByToken(c.env.DB, c.req.param("id"));
  if (!att) return c.json({ error: "Not found" }, 404);
  if (att.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  await revokePublicAttachments(c.env, [att.id]);
  const deleted = await c.env.DB.prepare("DELETE FROM attachment WHERE id = ? RETURNING reference, storage_type")
    .bind(att.id).first<Pick<AttachmentRow, "reference" | "storage_type">>();
  if (deleted?.reference && deleted.storage_type === "R2") c.executionCtx.waitUntil(c.env.BUCKET.delete(deleted.reference));
  return c.json({});
});

// Batch delete
attachmentRoutes.post("/:action", authRequired, async (c) => {
  const action = c.req.param("action");
  if (action !== "batchDelete") return c.notFound();

  const user = c.get("user");
  const body = await c.req.json<{ ids?: Array<number | string>; names?: string[] }>();
  const names = [...new Set((body.names || body.ids || []).map(String))];
  const legacy = c.req.path.startsWith("/api/v1/");
  if (!names.length || names.length > 100) return c.json({ error: "Provide between 1 and 100 attachment names" }, 400);
  const attachments = await findAttachmentsByTokens(c.env.DB, names);
  const deletableAttachments = attachments.filter((att) => att.creator_id === user.id || user.role === "ADMIN");
  if (!legacy && attachments.length !== names.length) return c.json({ error: "Attachment not found" }, 404);
  if (!legacy && deletableAttachments.length !== attachments.length) return c.json({ error: "Permission denied" }, 403);
  const attachmentIds = deletableAttachments.map((attachment) => attachment.id);
  await revokePublicAttachments(c.env, attachmentIds);
  const { results: deleted } = await c.env.DB.prepare(
    "DELETE FROM attachment WHERE id IN (SELECT value FROM json_each(?)) RETURNING reference, storage_type",
  ).bind(JSON.stringify(attachmentIds)).all<Pick<AttachmentRow, "reference" | "storage_type">>();
  const keys = deleted.filter((attachment) => attachment.storage_type === "R2" && attachment.reference).map((attachment) => attachment.reference);
  if (keys.length) c.executionCtx.waitUntil(deleteBucketKeys(c.env.BUCKET, keys));

  return c.json({});
});
