import { Hono, type Context } from "hono";
import { strFromU8, strToU8, unzipSync, Zip, ZipPassThrough } from "fflate";
import type { Env, UserPayload } from "../types";
import { authRequired } from "../middleware/auth";
import { getAppVersion } from "../version";
import { getMemoByUid, getMemoReadDeniedStatus, type MemoRow } from "../db/memo";
import { findUserById } from "../db/user";
import { checkMemoQuota, checkUploadQuota } from "../db/usage";
import type { AttachmentRow } from "./attachments";
import { parseMemoPayload } from "./memos";
import { findPublicAttachmentIds, revokePublicAttachments } from "../public-attachments";

type TransferApp = { Bindings: Env; Variables: { user: UserPayload } };
export const memoImportRoutes = new Hono<TransferApp>();

const maxChunkSize = 2 * 1024 * 1024;
const maxArchiveSize = 24 * 1024 * 1024;
const maxExpandedSize = 48 * 1024 * 1024;
const uploadTtl = 30 * 60;
const resourceUid = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/;
const mimeType = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;

interface ArchiveAttachment {
  uid: string;
  filename: string;
  type: string;
  size: number;
  createTime: string;
  path?: string;
  sha256?: string;
  externalLink?: string;
  mediaMetadata?: unknown;
}

interface ArchiveMemo {
  uid: string;
  creator: string;
  createTime: string;
  updateTime: string;
  state: string;
  visibility: string;
  pinned: boolean;
  contentPath: string;
  tags?: string[];
  location?: unknown;
  parent?: string;
  space?: { uid: string; title?: string };
  relations?: { type: string; memo: string }[];
  reactions?: { reactionType: string; creator: string; createTime?: string }[];
  attachments?: ArchiveAttachment[];
}

interface ArchiveManifest {
  format: string;
  formatVersion: string;
  exportTime: string;
  generator: { name: string; version: string };
  scope: { kind: string; user: { username: string; displayName?: string } };
  counts?: { memos: number; attachments: number };
}

interface Archive {
  manifest: ArchiveManifest;
  memos: ArchiveMemo[];
  files: Record<string, Uint8Array>;
}

interface Upload {
  id: string;
  total_size: number;
  committed_size: number;
  report: string | null;
}

class InvalidArchive extends Error {}

const now = () => Math.floor(Date.now() / 1000);
const time = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const seconds = (value: string) => Math.floor(Date.parse(value) / 1000);
const prefix = (id: string) => `memo-imports/${id}/`;
const uid = () => crypto.randomUUID();
const validFilename = (filename: string) => typeof filename === "string" && filename.length > 0 && filename.length <= 255;

function safeFilename(filename: string) {
  const safe = filename.replace(/[\\/:\x00-\x1f\x7f]/g, "_").replace(/^[ .]+|[ .]+$/g, "") || "file";
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safe) ? `_${safe}` : safe;
}

function safeExternalLink(value: string) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(bytes: Uint8Array) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

function parseArchive(data: Uint8Array): Archive {
  let expanded = 0;
  const names = new Set<string>();
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, {
      filter(entry) {
        const name = entry.name;
        if (name.split("/").some((segment) => !segment || segment === "." || segment === "..") ||
            /[\\:\x00-\x1f\x7f]/.test(name) || names.has(name) ||
            ["__proto__", "constructor", "prototype"].includes(name)) {
          throw new InvalidArchive("Invalid or duplicate file path");
        }
        names.add(name);
        expanded += Math.max(entry.originalSize, entry.size);
        if (expanded > maxExpandedSize || names.size > 20_000) throw new InvalidArchive("Expanded archive is too large");
        return true;
      },
    });
    const manifest = JSON.parse(strFromU8(files["manifest.json"])) as ArchiveManifest;
    if (!["memos-export", "memos-archive"].includes(manifest.format) || !/^1\.\d+$/.test(manifest.formatVersion) ||
        manifest.scope?.kind !== "USER" || !manifest.scope?.user?.username || !manifest.generator?.name ||
        !Number.isFinite(seconds(manifest.exportTime))) throw new InvalidArchive("Invalid Memos export manifest");
    const memos: ArchiveMemo[] = [];
    let attachmentCount = 0;
    for (const path of names) {
      if (!/^memos\/[^/]+\.json$/.test(path)) continue;
      const memo = JSON.parse(strFromU8(files[path])) as ArchiveMemo;
      if (!resourceUid.test(memo.uid) || path !== `memos/${memo.uid}.json` ||
          memo.contentPath !== `memos/${memo.uid}.md` || !Object.hasOwn(files, memo.contentPath) ||
          !["NORMAL", "ARCHIVED"].includes(memo.state) ||
          !["PRIVATE", "PROTECTED", "PUBLIC", "SPACE"].includes(memo.visibility) ||
          !Number.isFinite(seconds(memo.createTime)) || !Number.isFinite(seconds(memo.updateTime))) {
        throw new InvalidArchive(`Invalid memo record ${path}`);
      }
      for (const attachment of memo.attachments ?? []) {
        if (!resourceUid.test(attachment.uid) || !validFilename(attachment.filename) ||
            !mimeType.test(attachment.type) || !Number.isFinite(seconds(attachment.createTime)) ||
            !Number.isSafeInteger(attachment.size) || attachment.size < 0) {
          throw new InvalidArchive(`Invalid attachment in ${path}`);
        }
        if (attachment.path) {
          const bytes = files[attachment.path];
          const segments = attachment.path.split("/");
          if (segments.length !== 3 || segments[0] !== "attachments" || segments[1] !== attachment.uid ||
              !Object.hasOwn(files, attachment.path) || bytes.length !== attachment.size ||
              !/^[a-f0-9]{64}$/.test(attachment.sha256 ?? "")) {
            throw new InvalidArchive(`Invalid attachment bytes in ${path}`);
          }
          attachmentCount++;
        } else if (!attachment.externalLink || !safeExternalLink(attachment.externalLink)) {
          throw new InvalidArchive(`Invalid external attachment in ${path}`);
        }
      }
      memos.push(memo);
    }
    if (manifest.counts && (manifest.counts.memos !== memos.length || manifest.counts.attachments !== attachmentCount)) {
      throw new InvalidArchive("Archive counts do not match its contents");
    }
    return { manifest, memos, files };
  } catch (error) {
    if (error instanceof InvalidArchive) throw error;
    throw new InvalidArchive("Invalid Memos export ZIP");
  }
}

async function archivePlan(env: Env, archive: Archive, user: UserPayload) {
  const existing = new Map<string, MemoRow>();
  for (let index = 0; index < archive.memos.length; index += 100) {
    const names = archive.memos.slice(index, index + 100).map((memo) => memo.uid);
    const { results } = await env.DB.prepare("SELECT * FROM memo WHERE uid IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(names)).all<MemoRow>();
    for (const memo of results) existing.set(memo.uid, memo);
  }
  const own = [...existing.values()].filter((memo) => memo.creator_id === user.id).length;
  const { generator, scope, exportTime } = archive.manifest;
  return {
    existing,
    plan: {
      exportTime, exporter: scope.user.username, generator: `${generator.name} ${generator.version}`,
      memoCount: archive.memos.length,
      attachmentCount: archive.memos.flatMap((memo) => memo.attachments ?? []).filter((file) => file.path).length,
      new: archive.memos.length - existing.size,
      existing: own,
      renamed: existing.size - own,
    },
  };
}

function rewriteAttachmentLinks(content: string, links: Map<string, string>) {
  return content.replace(/\/file\/attachments\/([a-zA-Z0-9-]+)\//g, (match, oldUid: string) => {
    const next = links.get(oldUid);
    return next ? `/file/attachments/${next}/` : match;
  });
}

async function applyArchive(env: Env, archive: Archive, user: UserPayload, existing: Map<string, MemoRow>, policy: string) {
  const report = {
    created: 0, updated: 0, skipped: 0, failed: 0,
    warnings: [] as Array<{ memoUid: string; message: string }>,
    failures: [] as Array<{ memoUid: string; message: string }>,
  };
  const resolved = new Map<string, string>();
  const written: ArchiveMemo[] = [];
  const { DB, BUCKET } = env;
  for (const record of archive.memos) {
    const found = existing.get(record.uid);
    const own = found?.creator_id === user.id ? found : undefined;
    if (own && policy === "SKIP") {
      report.skipped++;
      resolved.set(record.uid, own.uid);
      continue;
    }
    const replace = own && policy === "REPLACE" ? own : undefined;
    const nextUid = replace?.uid ?? (found ? uid() : record.uid);
    const writtenObjects: string[] = [];
    try {
      const memoQuota = await checkMemoQuota(DB, user, archive.files[record.contentPath].byteLength, !replace);
      if (memoQuota) throw new InvalidArchive(memoQuota.message);
      const memberSpace = record.space?.uid
        ? await DB.prepare(
          `SELECT space.id FROM space JOIN space_member member ON member.space_id = space.id
           WHERE (space.uid = ? OR space.title = ?) AND member.user_id = ? ORDER BY space.uid = ? DESC, space.id LIMIT 1`,
        ).bind(record.space.uid, record.space.title ?? "", user.id, record.space.uid).first<{ id: number }>()
        : null;
      const visibility = record.visibility === "SPACE" && !memberSpace ? "PRIVATE" : record.visibility;
      if (record.space && !memberSpace) report.warnings.push({ memoUid: record.uid, message: "Space is unavailable. Imported into personal memos." });
      const links = new Map<string, string>();
      const attachments: D1PreparedStatement[] = [];
      let incomingBytes = 0;
      for (const attachment of record.attachments ?? []) {
        const existingAttachment = await DB.prepare("SELECT uid, memo_id, creator_id FROM attachment WHERE uid = ?")
          .bind(attachment.uid).first<Pick<AttachmentRow, "uid" | "memo_id" | "creator_id">>();
        if (replace && existingAttachment?.memo_id === replace.id) continue;
        const fileUid = existingAttachment ? uid() : attachment.uid;
        let reference = attachment.externalLink ?? "";
        if (attachment.path) {
          const bytes = archive.files[attachment.path];
          if (await digest(bytes) !== attachment.sha256) throw new InvalidArchive(`Checksum failed for ${attachment.filename}`);
          const quota = await checkUploadQuota(DB, user, bytes.length, 0, incomingBytes);
          if (quota) throw new InvalidArchive(quota.message);
          incomingBytes += bytes.length;
          reference = `attachments/${fileUid}/${uid()}/${safeFilename(attachment.filename)}`;
          await BUCKET.put(reference, bytes, { httpMetadata: { contentType: attachment.type } });
          writtenObjects.push(reference);
        }
        links.set(attachment.uid, fileUid);
        attachments.push(DB.prepare(
          `INSERT INTO attachment (uid, creator_id, created_ts, updated_ts, filename, type, size, memo_id, storage_type, reference, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT id FROM memo WHERE uid = ?), ?, ?, ?)`,
        ).bind(fileUid, user.id, seconds(attachment.createTime), seconds(attachment.createTime), attachment.filename,
          attachment.type, attachment.size, nextUid, attachment.path ? "R2" : "EXTERNAL", reference,
          JSON.stringify({ mediaMetadata: attachment.mediaMetadata })));
      }
      const content = rewriteAttachmentLinks(strFromU8(archive.files[record.contentPath]), links);
      const originalPayload = replace ? JSON.parse(replace.payload) : {};
      const payload = JSON.stringify({ ...originalPayload, ...parseMemoPayload(content), location: record.location });
      const fields = [content, visibility, record.state, record.pinned ? 1 : 0, payload,
        memberSpace?.id ?? null, seconds(record.createTime), seconds(record.updateTime)];
      const write = replace ? DB.prepare(
        `UPDATE memo SET content = ?, visibility = ?, row_status = ?, pinned = ?, payload = ?, space_id = ?, created_ts = ?, updated_ts = ?
         WHERE uid = ? AND creator_id = ?`,
      ).bind(...fields, nextUid, user.id) : DB.prepare(
        `INSERT INTO memo (content, visibility, row_status, pinned, payload, space_id, created_ts, updated_ts, uid, creator_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(...fields, nextUid, user.id);
      if (replace && (visibility !== "PUBLIC" || record.state !== "NORMAL")) {
        const ids = await findPublicAttachmentIds(env,
          `SELECT attachment.id FROM public_attachment JOIN attachment ON attachment.id = public_attachment.attachment_id
           WHERE attachment.memo_id = ?`,
          replace.id,
        );
        await revokePublicAttachments(env, ids);
      }
      await DB.batch([write, ...attachments]);
      resolved.set(record.uid, nextUid);
      written.push(record);
      if (replace) report.updated++;
      else report.created++;
    } catch (error) {
      if (writtenObjects.length) await BUCKET.delete(writtenObjects);
      report.failed++;
      report.failures.push({ memoUid: record.uid, message: error instanceof InvalidArchive ? error.message : "Could not import memo" });
    }
  }
  async function resolveReference(value: string) {
    const target = resolved.get(value) ?? value;
    const memo = await getMemoByUid(DB, target);
    return memo && !(await getMemoReadDeniedStatus(DB, memo, user)) ? memo : undefined;
  }
  for (const record of written) {
    const target = resolved.get(record.uid)!;
    const replace = policy === "REPLACE" && existing.get(record.uid)?.creator_id === user.id;
    if (record.parent && !replace) {
      const parent = await resolveReference(record.parent);
      if (parent && parent.uid !== target) {
        await DB.prepare("UPDATE memo SET payload = json_set(payload, '$.parent', ?) WHERE uid = ? AND creator_id = ?")
          .bind(`memos/${parent.uid}`, target, user.id).run();
      } else {
        report.warnings.push({ memoUid: record.uid, message: "Parent is unavailable. Imported as a top-level memo." });
      }
    }
    for (const relation of record.relations ?? []) {
      if (relation.type !== "REFERENCE") continue;
      const related = await resolveReference(relation.memo);
      if (!related || related.uid === target) continue;
      await DB.prepare("INSERT OR IGNORE INTO memo_relation (memo_id, related_memo_id, type) SELECT id, ?, 'REFERENCE' FROM memo WHERE uid = ? AND creator_id = ?")
        .bind(related.id, target, user.id).run();
    }
  }
  return report;
}

async function readStagedFile(env: Env, upload: Upload) {
  const result = new Uint8Array(upload.total_size);
  let offset = 0;
  while (offset < result.length) {
    const part = await env.BUCKET.get(`${prefix(upload.id)}${offset}`);
    if (!part || part.size <= 0 || part.size > result.length - offset) throw new InvalidArchive("Upload is incomplete");
    result.set(new Uint8Array(await part.arrayBuffer()), offset);
    offset += part.size;
  }
  return result;
}

memoImportRoutes.post("/:action{[^/]+:importMemos}", authRequired, async (c) => {
  const action = c.req.param("action");
  const user = c.get("user");
  if (action !== `${user.username}:importMemos`) return c.json({ error: "Permission denied" }, 403);
  const body = await c.req.json<{
    spec?: { totalSize?: string | number };
    uploadId?: string;
    writeOffset?: string | number;
    data?: string;
    finishWrite?: boolean;
    validateOnly?: boolean;
    conflictPolicy?: string | number;
  }>();
  const offset = Number(body.writeOffset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid write offset" }, 400);
  if ((body.data?.length ?? 0) > Math.ceil(maxChunkSize / 3) * 4) return c.json({ error: "Upload chunk is too large" }, 413);
  let data: Uint8Array<ArrayBuffer>;
  try {
    data = Uint8Array.from(atob((body.data ?? "").replace(/-/g, "+").replace(/_/g, "/")), (character) => character.charCodeAt(0));
  } catch {
    return c.json({ error: "Invalid upload data" }, 400);
  }
  if (data.length > maxChunkSize) return c.json({ error: "Upload chunk is too large" }, 413);
  let id = body.uploadId;
  if (body.spec) {
    const total = Number(body.spec.totalSize ?? 0);
    if (!Number.isSafeInteger(total) || total < data.length || total > maxArchiveSize || offset) {
      return c.json({ error: `Invalid upload size or offset. The archive limit is ${maxArchiveSize / (1024 * 1024)} MiB.` }, 400);
    }
    const expired = await c.env.DB.prepare("SELECT id FROM memo_import WHERE user_id = ? AND expires_ts < unixepoch() LIMIT 5")
      .bind(user.id).all<{ id: string }>();
    for (const item of expired.results) {
      const { objects, truncated } = await c.env.BUCKET.list({ prefix: prefix(item.id), limit: 1000 });
      if (objects.length) await c.env.BUCKET.delete(objects.map((object) => object.key));
      if (!truncated) await c.env.DB.prepare("DELETE FROM memo_import WHERE id = ?").bind(item.id).run();
    }
    id = uid();
    await c.env.DB.prepare("INSERT INTO memo_import (id, user_id, total_size, expires_ts) VALUES (?, ?, ?, ?)")
      .bind(id, user.id, total, now() + uploadTtl).run();
  }
  if (!id || !resourceUid.test(id)) return c.json({ error: "Upload ID is required" }, 400);
  const upload = await c.env.DB.prepare(
    `UPDATE memo_import SET lock_until = ?, expires_ts = ?
     WHERE id = ? AND user_id = ? AND expires_ts > ? AND lock_until <= ? RETURNING *`,
  ).bind(now() + uploadTtl, now() + uploadTtl, id, user.id, now(), now()).first<Upload>();
  if (!upload) {
    const active = await c.env.DB.prepare("SELECT id FROM memo_import WHERE id = ? AND user_id = ? AND expires_ts > ?")
      .bind(id, user.id, now()).first();
    return active ? c.json({ error: "Upload is busy" }, 503) : c.json({ error: "Upload not found" }, 404);
  }
  try {
    const response = { uploadId: id, committedSize: String(upload.committed_size), maxChunkSize };
    if (upload.report) return c.json({ ...response, report: JSON.parse(upload.report) });
    if (offset + data.length > upload.total_size) return c.json({ error: "Upload exceeds its declared size" }, 400);
    const chunk = `${prefix(id)}${offset}`;
    if (offset !== upload.committed_size) {
      const previous = data.length > 0 && offset + data.length === upload.committed_size
        ? await c.env.BUCKET.get(chunk) : null;
      if (!previous || await digest(new Uint8Array(await previous.arrayBuffer())) !== await digest(data)) {
        return c.json({ error: "Unexpected write offset" }, 412);
      }
    } else if (data.length) {
      await c.env.BUCKET.put(chunk, data);
      upload.committed_size += data.length;
      await c.env.DB.prepare("UPDATE memo_import SET committed_size = ? WHERE id = ?").bind(upload.committed_size, id).run();
      response.committedSize = String(upload.committed_size);
    }
    if (!body.finishWrite) return c.json(response);
    if (upload.committed_size !== upload.total_size) return c.json({ error: "Upload is incomplete" }, 412);
    const archive = parseArchive(await readStagedFile(c.env, upload));
    const { existing, plan } = await archivePlan(c.env, archive, user);
    if (body.validateOnly) return c.json({ ...response, plan });
    const policy = ({ 2: "REPLACE", 3: "DUPLICATE" } as Record<number, string>)[Number(body.conflictPolicy)] ??
      (["REPLACE", "DUPLICATE"].includes(String(body.conflictPolicy)) ? String(body.conflictPolicy) : "SKIP");
    const report = await applyArchive(c.env, archive, user, existing, policy);
    await c.env.DB.prepare("UPDATE memo_import SET report = ? WHERE id = ?").bind(JSON.stringify(report), id).run();
    return c.json({ ...response, report });
  } catch (error) {
    if (error instanceof InvalidArchive) return c.json({ error: error.message }, 400);
    throw error;
  } finally {
    await c.env.DB.prepare("UPDATE memo_import SET lock_until = 0 WHERE id = ?").bind(id).run();
  }
});

export async function exportMemoArchive(c: Context<TransferApp>, viewer: UserPayload | undefined) {
  if (!viewer) return c.json({ error: "Authentication required" }, 401);
  if (c.req.param("username") !== viewer.username) return c.json({ error: "Permission denied" }, 403);
  const user = await findUserById(c.env.DB, viewer.id);
  if (!user || user.row_status !== "NORMAL") return c.json({ error: "Authentication required" }, 401);
  const stamp = time(now());
  const headers = new Headers({
    "Content-Type": "application/vnd.usememos.export+zip",
    "Content-Disposition": `attachment; filename="memos-export-${user.username.replace(/[^a-zA-Z0-9-]/g, "_")}-${stamp.slice(0, 10)}.zip"`,
    "Cache-Control": "private, no-store",
  });
  if (c.req.method === "HEAD") return new Response(null, { headers });
  const [memos, attachments, relations, reactions] = await Promise.all([
    c.env.DB.prepare("SELECT memo.*, space.uid AS space_uid, space.title AS space_title FROM memo LEFT JOIN space ON space.id = memo.space_id WHERE creator_id = ? ORDER BY id")
      .bind(user.id).all<MemoRow & { space_uid?: string; space_title?: string }>(),
    c.env.DB.prepare("SELECT attachment.* FROM attachment JOIN memo ON memo.id = attachment.memo_id WHERE memo.creator_id = ?")
      .bind(user.id).all<AttachmentRow>(),
    c.env.DB.prepare("SELECT relation.memo_id, related.uid FROM memo_relation relation JOIN memo ON memo.id = relation.memo_id JOIN memo related ON related.id = relation.related_memo_id WHERE memo.creator_id = ? AND relation.type = 'REFERENCE'")
      .bind(user.id).all<{ memo_id: number; uid: string }>(),
    c.env.DB.prepare("SELECT memo.id AS memo_id, reaction.reaction_type, reaction.created_ts, user.username FROM reaction JOIN memo ON memo.uid = reaction.content_id JOIN user ON user.id = reaction.creator_id WHERE memo.creator_id = ?")
      .bind(user.id).all<{ memo_id: number; reaction_type: string; created_ts: number; username: string }>(),
  ]);
  const manifest: ArchiveManifest = {
    format: "memos-export", formatVersion: "1.0", exportTime: stamp,
    generator: { name: "memos", version: getAppVersion(c.env) },
    scope: { kind: "USER", user: { username: user.username, displayName: user.nickname } },
    counts: { memos: memos.results.length, attachments: attachments.results.filter((item) => item.storage_type !== "EXTERNAL").length },
  };
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = output.writable.getWriter();
  let pending = Promise.resolve();
  const zip = new Zip((error, data) => {
    pending = pending.then(() => error ? Promise.reject(error) : writer.write(data));
  });
  const addEntry = (name: string) => {
    const entry = new ZipPassThrough(name);
    entry.mtime = new Date(stamp);
    zip.add(entry);
    return entry;
  };
  async function writeEntry(name: string, value: string) {
    addEntry(name).push(strToU8(value), true);
    await pending;
  }
  void (async () => {
    try {
      await writeEntry("manifest.json", JSON.stringify(manifest));
      for (const memo of memos.results) {
        const payload = JSON.parse(memo.payload);
        const record: ArchiveMemo = {
          uid: memo.uid, creator: user.username, createTime: time(memo.created_ts), updateTime: time(memo.updated_ts),
          state: memo.row_status, visibility: memo.visibility, pinned: Boolean(memo.pinned),
          contentPath: `memos/${memo.uid}.md`, tags: payload.tags, location: payload.location,
          parent: typeof payload.parent === "string" ? payload.parent.replace(/^memos\//, "") : undefined,
          space: memo.space_uid ? { uid: memo.space_uid, title: memo.space_title } : undefined,
          relations: relations.results.filter((relation) => relation.memo_id === memo.id).map((relation) => ({ type: "REFERENCE", memo: relation.uid })),
          reactions: reactions.results.filter((reaction) => reaction.memo_id === memo.id).map((reaction) => ({
            reactionType: reaction.reaction_type, creator: reaction.username, createTime: time(reaction.created_ts),
          })),
          attachments: [],
        };
        for (const attachment of attachments.results.filter((item) => item.memo_id === memo.id)) {
          const file: ArchiveAttachment = {
            uid: attachment.uid, filename: attachment.filename, type: attachment.type || "application/octet-stream",
            size: attachment.size, createTime: time(attachment.created_ts), mediaMetadata: JSON.parse(attachment.payload).mediaMetadata,
          };
          if (attachment.storage_type === "EXTERNAL") {
            file.externalLink = attachment.reference;
          } else {
            const object = await c.env.BUCKET.get(attachment.reference);
            if (!object) throw new Error("Attachment object is missing");
            file.path = `attachments/${file.uid}/${safeFilename(file.filename)}`;
            const entry = addEntry(file.path);
            const hash = new crypto.DigestStream("SHA-256");
            const hashWriter = hash.getWriter();
            for await (const bytes of object.body) {
              await hashWriter.write(bytes);
              entry.push(bytes);
              await pending;
            }
            entry.push(new Uint8Array(), true);
            await hashWriter.close();
            await pending;
            file.sha256 = hex(await hash.digest);
            file.size = object.size;
          }
          record.attachments!.push(file);
        }
        await writeEntry(`memos/${memo.uid}.json`, JSON.stringify(record));
        await writeEntry(record.contentPath, memo.content);
      }
      zip.end();
      await pending;
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
    }
  })();
  return new Response(output.readable, { headers });
}
