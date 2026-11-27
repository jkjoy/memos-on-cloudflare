import type { Env, UserPayload } from "../types";
import { findPublicAttachmentIds, revokePublicAttachments } from "../public-attachments";
import { getInstanceAccessMode } from "./setting";

export interface MemoRow {
  id: number;
  uid: string;
  creator_id: number;
  created_ts: number;
  updated_ts: number;
  row_status: string;
  content: string;
  visibility: string;
  pinned: number;
  payload: string;
  space_id: number | null;
}

export async function allowsAnonymousMemoAccess(db: D1Database): Promise<boolean> {
  return (await getInstanceAccessMode(db)) === "INSTANCE_ACCESS_MODE_PUBLIC";
}

export function readableMemoCondition(user?: Pick<UserPayload, "id">) {
  if (!user) return { sql: "memo.visibility = 'PUBLIC'", params: [] };
  return {
    sql: `(memo.visibility IN ('PUBLIC', 'PROTECTED')
      OR (memo.visibility = 'PRIVATE' AND memo.creator_id = ?)
      OR (memo.visibility = 'SPACE' AND EXISTS (
        SELECT 1 FROM space_member WHERE space_id = memo.space_id AND user_id = ?
      )))`,
    params: [user.id, user.id],
  };
}

export async function getMemoReadDeniedStatus(
  db: D1Database,
  memo: Pick<MemoRow, "visibility" | "creator_id" | "space_id" | "row_status">,
  user?: UserPayload,
  shared = false,
): Promise<401 | 403 | 404 | undefined> {
  if (memo.row_status === "ARCHIVED" && user?.id !== memo.creator_id && user?.role !== "ADMIN") return 404;
  if (memo.visibility === "SPACE") {
    if (!memo.space_id) return 404;
    if (!user) return 401;
    if (user.role === "ADMIN") return undefined;
    const member = await db.prepare("SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ?").bind(memo.space_id, user.id).first();
    return member ? undefined : 403;
  }
  if (shared || user?.role === "ADMIN") return undefined;
  if (memo.visibility === "PRIVATE") return user?.id === memo.creator_id ? undefined : user ? 403 : 401;
  if (!user && (memo.visibility === "PROTECTED" || !(await allowsAnonymousMemoAccess(db)))) return 401;
  return undefined;
}

export interface ListMemosOpts {
  creatorId?: number;
  rowStatus?: string;
  visibility?: string;
  visibilities?: string[];
  excludeComments?: boolean;
  pinned?: boolean;
  contentSearch?: string;
  tagSearch?: string;
  createdTsAfter?: number;
  createdTsBefore?: number;
  filterWhere?: string;
  filterParams?: (string | number)[];
  pageSize?: number;
  offset?: number;
  orderBy?: string;
  readableByUserId?: number;
}

export async function createMemo(
  db: D1Database,
  data: {
    uid: string;
    creatorId: number;
    content: string;
    visibility: string;
    payload?: string;
    createdTs?: number;
    updatedTs?: number;
    pinned?: boolean;
    spaceId?: number | null;
  }
): Promise<MemoRow> {
  return (await db.prepare(
    `INSERT INTO memo (uid, creator_id, content, visibility, payload, pinned, space_id, created_ts, updated_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, unixepoch()), COALESCE(?, unixepoch())) RETURNING *`
  ).bind(
    data.uid, data.creatorId, data.content, data.visibility, data.payload || "{}", data.pinned ? 1 : 0,
    data.spaceId ?? null, data.createdTs ?? null, data.updatedTs ?? null,
  ).first<MemoRow>())!;
}

export async function getMemoByUid(
  db: D1Database,
  uid: string
): Promise<MemoRow | null> {
  return db.prepare("SELECT * FROM memo WHERE uid = ?").bind(uid).first<MemoRow>();
}

export async function getMemoById(
  db: D1Database,
  id: number
): Promise<MemoRow | null> {
  return db.prepare("SELECT * FROM memo WHERE id = ?").bind(id).first<MemoRow>();
}

export async function getMemoByToken(db: D1Database, token: string): Promise<MemoRow | null> {
  const uid = token.replace(/^memos\//, "");
  return (await getMemoByUid(db, uid)) ?? (/^\d+$/.test(uid) ? getMemoById(db, Number(uid)) : null);
}

export async function listMemos(
  db: D1Database,
  opts: ListMemosOpts
): Promise<{ memos: MemoRow[]; total: number }> {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (opts.creatorId !== undefined) {
    conditions.push("creator_id = ?");
    params.push(opts.creatorId);
  }
  if (opts.rowStatus) {
    conditions.push("row_status = ?");
    params.push(opts.rowStatus);
  }
  if (opts.visibility) {
    conditions.push("visibility = ?");
    params.push(opts.visibility);
  }
  if (opts.visibilities && opts.visibilities.length > 0) {
    const placeholders = opts.visibilities.map(() => "?").join(", ");
    conditions.push(`visibility IN (${placeholders})`);
    params.push(...opts.visibilities);
  }
  if (opts.pinned !== undefined) {
    conditions.push("pinned = ?");
    params.push(opts.pinned ? 1 : 0);
  }
  if (opts.excludeComments) {
    conditions.push("json_extract(payload, '$.parent') IS NULL");
  }
  if (opts.contentSearch) {
    conditions.push("content LIKE ?");
    params.push(`%${opts.contentSearch}%`);
  }
  if (opts.tagSearch) {
    conditions.push("payload LIKE ?");
    params.push(`%${opts.tagSearch}%`);
  }
  if (opts.createdTsAfter !== undefined) {
    conditions.push("created_ts >= ?");
    params.push(opts.createdTsAfter);
  }
  if (opts.createdTsBefore !== undefined) {
    conditions.push("created_ts < ?");
    params.push(opts.createdTsBefore);
  }
  if (opts.filterWhere) {
    conditions.push(`(${opts.filterWhere})`);
    params.push(...(opts.filterParams || []));
  }
  if (opts.readableByUserId !== undefined) {
    const access = readableMemoCondition({ id: opts.readableByUserId });
    conditions.push(access.sql);
    params.push(...access.params);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countQuery = `SELECT COUNT(*) as total FROM memo ${where}`;
  const countResult = await db.prepare(countQuery).bind(...params).first<{ total: number }>();
  const total = countResult?.total ?? 0;

  let orderClause = "ORDER BY pinned DESC, created_ts DESC";
  if (opts.orderBy) {
    const allowedOrderColumns = new Set(["id", "uid", "created_ts", "updated_ts", "pinned"]);
    const parts = opts.orderBy.split(",").map((p) => p.trim());
    const orderParts: string[] = [];
    for (const part of parts) {
      const [field, dir] = part.split(/\s+/);
      const col = field === "create_time" ? "created_ts" : field === "update_time" ? "updated_ts" : field === "name" ? "uid" : field;
      if (allowedOrderColumns.has(col)) {
        orderParts.push(`${col} ${dir?.toUpperCase() === "ASC" ? "ASC" : "DESC"}`);
      }
    }
    if (orderParts.length > 0) {
      orderClause = `ORDER BY ${orderParts.join(", ")}`;
    }
  }

  const pageSize = opts.pageSize || 50;
  const offset = opts.offset || 0;

  const dataQuery = `SELECT * FROM memo ${where} ${orderClause}, id DESC LIMIT ? OFFSET ?`;
  const allParams = [...params, pageSize, offset];
  const { results } = await db.prepare(dataQuery).bind(...allParams).all<MemoRow>();

  return { memos: results, total };
}

export async function updateMemo(
  db: D1Database,
  id: number,
  data: Partial<{
    content: string;
    visibility: string;
    pinned: number;
    row_status: string;
    payload: string;
    created_ts: number;
    updated_ts: number;
    space_id: number | null;
  }>
): Promise<MemoRow | null> {
  const fields: string[] = [];
  const values: (string | number | null)[] = [];

  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      fields.push(`${key} = ?`);
      values.push(value);
    }
  }

  if (fields.length === 0) return getMemoById(db, id);

  if (data.updated_ts === undefined) {
    fields.push("updated_ts = strftime('%s', 'now')");
  }
  values.push(id);

  const query = `UPDATE memo SET ${fields.join(", ")} WHERE id = ? RETURNING *`;
  return db.prepare(query).bind(...values).first<MemoRow>();
}

export async function deleteMemo(env: Env, id: number): Promise<string[]> {
  const db = env.DB;
  const subtree = `WITH RECURSIVE subtree(id, uid) AS (
    SELECT id, uid FROM memo WHERE id = ?
    UNION
    SELECT memo.id, memo.uid FROM memo JOIN subtree ON json_extract(memo.payload, '$.parent') = 'memos/' || subtree.uid
  )`;
  const mirrors = await findPublicAttachmentIds(env,
    `${subtree} SELECT attachment.id FROM public_attachment JOIN attachment ON attachment.id = public_attachment.attachment_id
     WHERE attachment.memo_id IN (SELECT id FROM subtree)`,
    id,
  );
  await revokePublicAttachments(env, mirrors);
  const [attachments] = await db.batch<{ reference: string }>([
    db.prepare(`${subtree} SELECT reference FROM attachment WHERE memo_id IN (SELECT id FROM subtree) AND storage_type = 'R2'`).bind(id),
    db.prepare(`${subtree} DELETE FROM attachment WHERE memo_id IN (SELECT id FROM subtree)`).bind(id),
    db.prepare(`${subtree} DELETE FROM memo_relation WHERE memo_id IN (SELECT id FROM subtree) OR related_memo_id IN (SELECT id FROM subtree)`).bind(id),
    db.prepare(`${subtree} DELETE FROM reaction WHERE content_id IN (SELECT uid FROM subtree)`).bind(id),
    db.prepare(`${subtree} DELETE FROM memo WHERE id IN (SELECT id FROM subtree)`).bind(id),
  ]);
  return attachments.results.map(({ reference }) => reference).filter(Boolean);
}
