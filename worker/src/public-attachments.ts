import type { Env } from "./types";

const publicMediaTypes = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif",
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/aac", "audio/flac",
  "video/mp4", "video/webm", "video/ogg", "video/quicktime",
]);

type Mirror = { object_key: string; state: "publishing" | "ready" | "revoking" };
type Candidate = {
  id: number;
  uid: string;
  reference: string;
  type: string;
  object_key: string | null;
  state: Mirror["state"] | null;
};

const publicMemo = `memo.visibility = 'PUBLIC' AND memo.row_status = 'NORMAL'
  AND (SELECT private FROM public_attachment_instance_access) = 0`;

function publicOrigin(env: Env) {
  if (!env.R2_PUBLIC_URL?.trim()) return undefined;
  try {
    const url = new URL(env.R2_PUBLIC_URL.trim());
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    // Invalid configuration keeps attachment delivery on the Worker.
  }
}

export async function findPublicAttachmentIds(env: Env, query: string, ...params: (number | string)[]) {
  if (!env.PUBLIC_BUCKET) return [];
  const { results } = await env.DB.prepare(query).bind(...params).all<{ id: number }>();
  return results.map(({ id }) => id);
}

export async function revokePublicAttachments(env: Env, attachmentIds: number[]) {
  const { DB, PUBLIC_BUCKET } = env;
  if (!PUBLIC_BUCKET || !attachmentIds.length) return;
  const ids = JSON.stringify(attachmentIds);
  const statements = [
    DB.prepare("SELECT object_key, state FROM public_attachment WHERE attachment_id IN (SELECT value FROM json_each(?))").bind(ids),
    DB.prepare(`UPDATE public_attachment SET state = 'revoking'
      WHERE state = 'ready' AND attachment_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (
          SELECT 1 FROM public_attachment WHERE state = 'publishing' AND attachment_id IN (SELECT value FROM json_each(?))
        )`).bind(ids, ids),
  ];
  const [mirrors] = await DB.batch<Mirror>(statements);
  if (mirrors.results.some((mirror) => mirror.state === "publishing")) {
    throw new Error("Public attachment revocation required");
  }
  const keys = mirrors.results.map((mirror) => mirror.object_key);
  for (let offset = 0; offset < keys.length; offset += 1000) {
    await PUBLIC_BUCKET.delete(keys.slice(offset, offset + 1000));
  }
  if (keys.length) {
    await DB.prepare("DELETE FROM public_attachment WHERE state = 'revoking' AND object_key IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(keys)).run();
  }
}

function publicObjectPath(key: string) {
  const segments = key.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return;
  return segments.map((segment) => encodeURIComponent(segment.toWellFormed())).join("/");
}

async function publishAttachment(env: Env, bucket: R2Bucket, attachment: Candidate): Promise<string | undefined> {
  const db = env.DB;
  const type = attachment.type.split(";")[0].trim().toLowerCase();
  const key = `published/${crypto.randomUUID()}`;
  const claim = await db.prepare(`INSERT INTO public_attachment (attachment_id, object_key, state)
    SELECT attachment.id, ?, 'publishing' FROM attachment JOIN memo ON memo.id = attachment.memo_id
    WHERE attachment.id = ? AND attachment.reference = ? AND attachment.storage_type = 'R2'
      AND attachment.type = ? AND ${publicMemo}
    ON CONFLICT(attachment_id) DO NOTHING RETURNING attachment_id`)
    .bind(key, attachment.id, attachment.reference, attachment.type).first();
  if (!claim) return;

  try {
    const source = await env.BUCKET.get(attachment.reference);
    if (source) {
      await bucket.put(key, source.body, {
        httpMetadata: { contentType: type, cacheControl: "no-store" },
      });
      await db.prepare("UPDATE public_attachment SET state = 'ready' WHERE object_key = ?").bind(key).run();
      return key;
    }
    await db.prepare("DELETE FROM public_attachment WHERE object_key = ? AND state = 'publishing'").bind(key).run();
  } catch (error) {
    console.error("Could not publish R2 attachment", error);
    // Delete the object before clearing the claim. A failed cleanup leaves the
    // claim in place so no permission change can strand a public object.
    try {
      await bucket.delete(key);
      await db.prepare("DELETE FROM public_attachment WHERE object_key = ? AND state = 'publishing'").bind(key).run();
    } catch (cleanupError) {
      console.error("Could not clean up public R2 attachment", cleanupError);
    }
  }
}

export async function addPublicAttachmentUrls<T extends { name: string }>(
  env: Env,
  attachments: T[],
  ctx: ExecutionContext,
): Promise<(T & { publicUrl?: string })[]> {
  const origin = publicOrigin(env);
  const bucket = env.PUBLIC_BUCKET;
  if (!origin || !attachments.length) return attachments;

  const uids = JSON.stringify(attachments.map(({ name }) => name.slice("attachments/".length)));
  const mirrorFields = bucket ? "public_attachment.object_key, public_attachment.state" : "NULL AS object_key, NULL AS state";
  const mirrorJoin = bucket ? "LEFT JOIN public_attachment ON public_attachment.attachment_id = attachment.id" : "";
  const candidates = await env.DB.prepare(`SELECT attachment.id, attachment.uid, attachment.reference, attachment.type,
    ${mirrorFields}
    FROM attachment JOIN memo ON memo.id = attachment.memo_id
    ${mirrorJoin}
    WHERE attachment.uid IN (SELECT value FROM json_each(?))
      AND attachment.storage_type = 'R2' AND attachment.reference != '' AND ${publicMemo}`)
    .bind(uids).all<Candidate>().catch((error) => {
      console.error("Could not read public R2 attachments", error);
      return null;
    });
  if (!candidates) return attachments;
  const eligible = candidates.results.filter((item) => publicMediaTypes.has(item.type.split(";")[0].trim().toLowerCase()));

  const urls = new Map<string, string>();
  for (const item of eligible) {
    const key = bucket ? (item.state === "ready" ? item.object_key : null) : item.reference;
    if (!key) continue;
    const path = publicObjectPath(key);
    if (path) urls.set(`attachments/${item.uid}`, `${origin}/${path}`);
  }
  // Limit new R2 copies per request. Other attachments keep their Worker URLs
  // and can be copied on a subsequent read.
  const pending = bucket ? eligible.filter((item) => !item.state).slice(0, 4) : [];
  if (bucket && pending.length) {
    const copies = Promise.allSettled(pending.map((item) => publishAttachment(env, bucket, item)));
    ctx.waitUntil(copies);
    for (const [index, copy] of (await copies).entries()) {
      if (copy.status === "rejected") {
        console.error("Could not claim public R2 attachment", copy.reason);
      } else if (copy.value) {
        urls.set(`attachments/${pending[index].uid}`, `${origin}/${copy.value}`);
      }
    }
  }
  return attachments.map((attachment) => {
    const publicUrl = urls.get(attachment.name);
    return publicUrl ? { ...attachment, publicUrl } : attachment;
  });
}
