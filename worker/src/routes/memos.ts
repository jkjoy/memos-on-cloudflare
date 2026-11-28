import { Hono, type Context } from "hono";
import { extractMentionUsernames } from "../../../web/src/lib/memo-syntax";
import { checkMemoQuota } from "../db/usage";
import { findUserById } from "../db/user";
import type { Env, UserPayload } from "../types";
import { authRequired, authOptional } from "../middleware/auth";
import * as memoDB from "../db/memo";
import * as relationDB from "../db/relation";
import * as reactionDB from "../db/reaction";
import * as shareDB from "../db/share";
import * as settingDB from "../db/setting";
import { sendNotificationEmails } from "../email";
import { createErrorBody } from "../error";
import { buildMemoFilterWhere, MemoFilterError } from "../filter/memo-filter";
import { deliverMemoWebhookEvent, getWebhookActor, type MemoWebhookEventType } from "../webhook";
import { addPublicAttachmentUrls, findPublicAttachmentIds, revokePublicAttachments } from "../public-attachments";
import { deleteBucketKeys, formatAttachment, type AttachmentRow } from "./attachments";

type MemoApp = { Bindings: Env; Variables: { user: UserPayload } };
type MemoContext = Context<MemoApp>;

export const memoRoutes = new Hono<MemoApp>();

const getUtf8ByteLength = (value: string) => new TextEncoder().encode(value).length;

const getMemoContentLengthLimit = async (db: D1Database) => {
  const setting = await settingDB.getInstanceSetting(db, "MEMO_RELATED");
  if (!setting) {
    return 0;
  }
  try {
    const parsed = JSON.parse(setting.value) || {};
    return Number(parsed.contentLengthLimit) || 0;
  } catch {
    return 0;
  }
};

function generateUid(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 22);
}

interface LinkMetadata {
  url?: string;
  title: string;
  description: string;
  image: string;
}

const MAX_LINK_METADATA_BATCH_SIZE = 10;
const MAX_LINK_METADATA_URL_LENGTH = 2048;

function isBlockedLinkMetadataHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") {
    return true;
  }
  if (host === "::1" || (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")))) {
    return true;
  }

  const ipv4Parts = host.split(".");
  if (ipv4Parts.length !== 4) {
    return false;
  }

  const octets = ipv4Parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }

  const [first, second] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function normalizeLinkMetadataUrl(rawUrl: string | undefined): string | undefined {
  const trimmedUrl = rawUrl?.trim();
  if (!trimmedUrl || trimmedUrl.length > MAX_LINK_METADATA_URL_LENGTH) {
    return undefined;
  }

  try {
    const url = new URL(trimmedUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || isBlockedLinkMetadataHostname(url.hostname)) {
      return undefined;
    }
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function emptyLinkMetadata(url?: string): LinkMetadata {
  return {
    ...(url ? { url } : {}),
    title: "",
    description: "",
    image: "",
  };
}

export function parseMemoPayload(content: string) {
  const tags: string[] = [];
  const tagRegex = /#([a-zA-Z0-9_一-鿿぀-ゟ゠-ヿ/\-]+)/g;
  let match;
  while ((match = tagRegex.exec(content)) !== null) {
    tags.push(match[1]);
  }

  const hasLink = /https?:\/\/[^\s]+/.test(content);
  const hasTaskList = /- \[[ x]\]/.test(content);
  const hasCode = /```[\s\S]*?```/.test(content) || /`[^`]+`/.test(content);
  const hasIncompleteTask = /- \[ \]/.test(content);
  const hasInlineImage = /!\[[^\]]*\]\(/.test(content);

  const lines = content.split("\n");
  let title = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      title = trimmed.replace(/^#+\s*/, "").slice(0, 100);
      break;
    }
  }

  return {
    tags,
    property: { hasLink, hasTaskList, hasCode, hasIncompleteTask, hasInlineImage, title },
  };
}

function memoSnippet(content: string) {
  return content.replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "").replace(/`|\*\*|__/g, "").trim().slice(0, 160);
}

function formatMemo(memo: memoDB.MemoRow, creatorUsername?: string, spaceName?: string, commentCount = 0, legacy = false) {
  const payload = JSON.parse(memo.payload || "{}");
  const property = payload.property ?? {};
  return {
    name: `memos/${memo.uid}`,
    creator: `users/${creatorUsername || memo.creator_id}`,
    createTime: new Date(memo.created_ts * 1000).toISOString(),
    updateTime: new Date(memo.updated_ts * 1000).toISOString(),
    state: memo.row_status === "ARCHIVED" ? "ARCHIVED" : "NORMAL",
    content: memo.content,
    visibility: memo.visibility,
    pinned: memo.pinned === 1,
    tags: payload.tags || [],
    property: {
      title: property.title,
      hasLink: property.hasLink,
      hasTaskList: property.hasTaskList,
      hasCode: property.hasCode,
      hasIncompleteTasks: property.hasIncompleteTasks ?? property.hasIncompleteTask ?? false,
      hasInlineImage: property.hasInlineImage ?? /!\[[^\]]*\]\(/.test(memo.content),
      ...(legacy ? { hasIncompleteTask: property.hasIncompleteTasks ?? property.hasIncompleteTask } : {}),
    },
    location: payload.location || null,
    ...(payload.parent || legacy ? { parent: payload.parent ?? "" } : {}),
    ...(spaceName ? { space: spaceName } : {}),
    snippet: memoSnippet(memo.content),
    commentCount,
  };
}

function getMemoReadErrorMessage(status: 401 | 403 | 404): string {
  return status === 401 ? "Authentication required" : status === 404 ? "Memo not found" : "Permission denied";
}

function formatMemoRelationSnippet(memo: Pick<memoDB.MemoRow, "uid" | "content">, includeSnippet: boolean) {
  return { name: `memos/${memo.uid}`, ...(includeSnippet ? { snippet: memoSnippet(memo.content) } : {}) };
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

async function getMemoAttachments(db: D1Database, memoId: number, memoUid: string, legacy = false) {
  const { results } = await db.prepare(
    "SELECT attachment.*, user.username AS creator_username FROM attachment LEFT JOIN user ON user.id = attachment.creator_id WHERE memo_id = ? ORDER BY attachment.created_ts ASC",
  ).bind(memoId).all<AttachmentRow>();
  return results.map((attachment) => formatAttachment(attachment, memoUid, legacy));
}

async function getMemoRelations(db: D1Database, memoId: number, user?: UserPayload) {
  const relations = (await relationDB.listRelations(db, memoId)).filter((relation) => relation.type === "REFERENCE");
  const relationMemoMap = await getMemoSnippetMapByIds(db, relations.flatMap((relation) => [relation.memo_id, relation.related_memo_id]), user);
  return relations.flatMap((relation) => {
    const memo = relationMemoMap.get(relation.memo_id);
    const relatedMemo = relationMemoMap.get(relation.related_memo_id);
    if (!memo || !relatedMemo) return [];
    return [{
      memo: formatMemoRelationSnippet(memo, true),
      relatedMemo: formatMemoRelationSnippet(relatedMemo, true),
      type: relation.type,
    }];
  });
}

function formatReaction(reaction: reactionDB.ReactionRow, creatorUsername?: string, legacy = false) {
  return {
    name: `memos/${reaction.content_id}/reactions/${reaction.id}`,
    creator: `users/${creatorUsername || reaction.creator_id}`,
    ...(legacy ? { id: reaction.id, contentId: reaction.content_id } : {}),
    reactionType: reaction.reaction_type,
    createTime: new Date(reaction.created_ts * 1000).toISOString(),
  };
}

async function resolveUsernamesByIds(db: D1Database, ids: number[]): Promise<Map<number, string>> {
  const uniqueIds = [...new Set(ids)].filter((id) => Number.isFinite(id));
  const usernameMap = new Map<number, string>();
  if (uniqueIds.length === 0) return usernameMap;

  for (const chunk of chunkValues(uniqueIds, 90)) {
    const { results } = await db.prepare(
      `SELECT id, username FROM user WHERE id IN (${createPlaceholders(chunk.length)})`
    ).bind(...chunk).all<{ id: number; username: string }>();

    for (const user of results) {
      usernameMap.set(user.id, user.username);
    }
  }
  return usernameMap;
}

async function getMemoReactions(db: D1Database, memoUid: string, legacy = false) {
  const reactions = await reactionDB.listReactions(db, memoUid);
  const usernameMap = await resolveUsernamesByIds(db, reactions.map((r) => r.creator_id));
  return reactions.map((r) => formatReaction(r, usernameMap.get(r.creator_id), legacy));
}

function formatShare(share: shareDB.ShareRow, memoUid: string, legacy = false) {
  return {
    name: `memos/${memoUid}/shares/${share.uid}`,
    ...(legacy ? { uid: share.uid } : {}),
    createTime: new Date(share.created_ts * 1000).toISOString(),
    ...(share.expires_ts ? { expireTime: new Date(share.expires_ts * 1000).toISOString() } : {}),
  };
}

async function enrichMemo(db: D1Database, memo: memoDB.MemoRow, creatorUsername?: string, user?: UserPayload, legacy = false) {
  const [attachments, relations, reactions, counts, spaces] = await Promise.all([
    getMemoAttachments(db, memo.id, memo.uid, legacy),
    getMemoRelations(db, memo.id, user),
    getMemoReactions(db, memo.uid, legacy),
    countMemoComments(db, [memo], user),
    getVisibleSpaceNames(db, [memo], user),
  ]);
  return {
    ...formatMemo(memo, creatorUsername, spaces.get(memo.id), counts.get(memo.uid), legacy),
    attachments,
    relations,
    reactions,
  };
}

async function resolveCreatorUsernames(db: D1Database, memos: memoDB.MemoRow[]): Promise<Map<number, string>> {
  return resolveUsernamesByIds(db, memos.map((m) => m.creator_id));
}

async function listAttachmentRowsByMemoIds(db: D1Database, memoIds: number[]) {
  const rows: AttachmentRow[] = [];
  for (const chunk of chunkValues(memoIds, 90)) {
    const { results } = await db.prepare(
      `SELECT attachment.*, user.username AS creator_username FROM attachment LEFT JOIN user ON user.id = attachment.creator_id
       WHERE memo_id IN (${createPlaceholders(chunk.length)}) ORDER BY memo_id ASC, attachment.created_ts ASC`
    ).bind(...chunk).all<AttachmentRow>();
    rows.push(...results);
  }
  return rows;
}

async function listRelationRowsByMemoIds(db: D1Database, memoIds: number[]) {
  const rows: relationDB.RelationRow[] = [];
  for (const chunk of chunkValues(memoIds, 45)) {
    const placeholders = createPlaceholders(chunk.length);
    const { results } = await db.prepare(
      `SELECT * FROM memo_relation WHERE type = 'REFERENCE' AND (memo_id IN (${placeholders}) OR related_memo_id IN (${placeholders}))`
    ).bind(...chunk, ...chunk).all<relationDB.RelationRow>();
    rows.push(...results);
  }
  return rows;
}

async function listReactionRowsByContentIds(db: D1Database, contentIds: string[]) {
  const rows: reactionDB.ReactionRow[] = [];
  for (const chunk of chunkValues(contentIds, 90)) {
    const { results } = await db.prepare(
      `SELECT * FROM reaction WHERE content_id IN (${createPlaceholders(chunk.length)}) ORDER BY content_id ASC, created_ts ASC`
    ).bind(...chunk).all<reactionDB.ReactionRow>();
    rows.push(...results);
  }
  return rows;
}

async function getMemoSnippetMapByIds(db: D1Database, memoIds: number[], user?: UserPayload) {
  const memoMap = new Map<number, Pick<memoDB.MemoRow, "uid" | "content">>();
  const uniqueIds = [...new Set(memoIds)];
  if (uniqueIds.length === 0) {
    return memoMap;
  }

  if (!user && !(await memoDB.allowsAnonymousMemoAccess(db))) return memoMap;
  const access = memoDB.readableMemoCondition(user);
  for (const chunk of chunkValues(uniqueIds, 90)) {
    const { results } = await db.prepare(
      `SELECT id, uid, content FROM memo WHERE id IN (${createPlaceholders(chunk.length)})
       ${user?.role === "ADMIN" ? "" : `AND ${access.sql} AND (row_status = 'NORMAL' OR creator_id = ?)`}`
    ).bind(...chunk, ...(user?.role === "ADMIN" ? [] : [...access.params, user?.id ?? 0])).all<Pick<memoDB.MemoRow, "id" | "uid" | "content">>();
    for (const memo of results) {
      memoMap.set(memo.id, memo);
    }
  }
  return memoMap;
}

async function countMemoComments(db: D1Database, memos: memoDB.MemoRow[], user?: UserPayload) {
  if (!user && !(await memoDB.allowsAnonymousMemoAccess(db))) return new Map<string, number>();
  const access = memoDB.readableMemoCondition(user);
  const { results } = await db.prepare(
    `SELECT json_extract(memo.payload, '$.parent') AS parent, COUNT(*) AS total FROM memo
     WHERE row_status = 'NORMAL' AND json_extract(memo.payload, '$.parent') IN (SELECT value FROM json_each(?))
       AND ${access.sql} GROUP BY parent`,
  ).bind(JSON.stringify(memos.map((memo) => `memos/${memo.uid}`)), ...access.params).all<{ parent: string; total: number }>();
  return new Map(results.map(({ parent, total }) => [parent.slice(6), total]));
}

async function getVisibleSpaceNames(db: D1Database, memos: memoDB.MemoRow[], user?: UserPayload) {
  if (!user || !memos.some((memo) => memo.space_id)) return new Map<number, string>();
  const { results } = await db.prepare(
    `SELECT memo.id, space.uid FROM memo JOIN space ON space.id = memo.space_id
     WHERE memo.id IN (SELECT value FROM json_each(?)) AND (
       ? OR memo.creator_id = ? OR EXISTS (SELECT 1 FROM space_member WHERE space_id = memo.space_id AND user_id = ?))`,
  ).bind(JSON.stringify(memos.map((memo) => memo.id)), user.role === "ADMIN" ? 1 : 0, user.id, user.id).all<{ id: number; uid: string }>();
  return new Map(results.map(({ id, uid }) => [id, `spaces/${uid}`]));
}

async function enrichMemos(db: D1Database, memos: memoDB.MemoRow[], creatorUsernameMap?: Map<number, string>, user?: UserPayload, legacy = false) {
  if (memos.length === 0) {
    return [];
  }

  const memoIds = memos.map((m) => m.id);
  const memoUids = memos.map((m) => m.uid);
  const memoUidById = new Map(memos.map((m) => [m.id, m.uid]));
  const memoIdSet = new Set(memoIds);

  const [
    attachmentRows,
    relationRows,
    reactionRows,
    counts,
    spaces,
  ] = await Promise.all([
    listAttachmentRowsByMemoIds(db, memoIds),
    listRelationRowsByMemoIds(db, memoIds),
    listReactionRowsByContentIds(db, memoUids),
    countMemoComments(db, memos, user),
    getVisibleSpaceNames(db, memos, user),
  ]);

  const attachmentsByMemoId = new Map<number, ReturnType<typeof formatAttachment>[]>();
  for (const att of attachmentRows) {
    if (att.memo_id === null) continue;
    const memoUid = memoUidById.get(att.memo_id);
    if (!memoUid) continue;
    const attachments = attachmentsByMemoId.get(att.memo_id) || [];
    attachments.push(formatAttachment(att, memoUid, legacy));
    attachmentsByMemoId.set(att.memo_id, attachments);
  }

  const relationMemoIds = relationRows.flatMap((relation) => [relation.memo_id, relation.related_memo_id]);
  const relationMemoMap = await getMemoSnippetMapByIds(db, relationMemoIds, user);

  const relationsByMemoId = new Map<number, Awaited<ReturnType<typeof getMemoRelations>>>();
  for (const relation of relationRows) {
    const memo = relationMemoMap.get(relation.memo_id);
    const relatedMemo = relationMemoMap.get(relation.related_memo_id);
    if (!memo || !relatedMemo) continue;
    const formattedRelation = {
      memo: formatMemoRelationSnippet(memo, false),
      relatedMemo: formatMemoRelationSnippet(relatedMemo, false),
      type: relation.type,
    };

    if (memoIdSet.has(relation.memo_id)) {
      const relations = relationsByMemoId.get(relation.memo_id) || [];
      relations.push(formattedRelation);
      relationsByMemoId.set(relation.memo_id, relations);
    }
    if (memoIdSet.has(relation.related_memo_id) && relation.related_memo_id !== relation.memo_id) {
      const relations = relationsByMemoId.get(relation.related_memo_id) || [];
      relations.push(formattedRelation);
      relationsByMemoId.set(relation.related_memo_id, relations);
    }
  }

  const reactionUsernameMap = await resolveUsernamesByIds(db, reactionRows.map((r) => r.creator_id));
  const reactionsByContentId = new Map<string, ReturnType<typeof formatReaction>[]>();
  for (const reaction of reactionRows) {
    const reactions = reactionsByContentId.get(reaction.content_id) || [];
    reactions.push(formatReaction(reaction, reactionUsernameMap.get(reaction.creator_id), legacy));
    reactionsByContentId.set(reaction.content_id, reactions);
  }

  return memos.map((memo) => ({
    ...formatMemo(memo, creatorUsernameMap?.get(memo.creator_id), spaces.get(memo.id), counts.get(memo.uid), legacy),
    attachments: attachmentsByMemoId.get(memo.id) || [],
    relations: relationsByMemoId.get(memo.id) || [],
    reactions: reactionsByContentId.get(memo.uid) || [],
  }));
}

function enqueueMemoWebhook(
  c: MemoContext,
  eventType: MemoWebhookEventType,
  creatorId: number,
  memo: unknown,
  actor: UserPayload,
) {
  c.executionCtx.waitUntil(
    deliverMemoWebhookEvent({
      db: c.env.DB,
      creatorId,
      eventType,
      memo,
      actor: getWebhookActor(actor),
    }),
  );
}

function enqueueMemoNotifications(c: MemoContext, memo: memoDB.MemoRow, notifyComment: boolean, previousContent?: string) {
  if (!notifyComment && (!memo.content.includes("@") || memo.content === previousContent)) return;
  const origin = new URL(c.req.url).origin;
  const senderId = c.get("user").id;
  c.executionCtx.waitUntil(
    deliverMemoNotifications(c.env, origin, memo, senderId, notifyComment, previousContent).catch(() => {
      console.error("Failed to deliver memo notifications");
    }),
  );
}

async function deliverMemoNotifications(
  env: Env,
  origin: string,
  savedMemo: memoDB.MemoRow,
  senderId: number,
  notifyComment: boolean,
  previousContent?: string,
) {
  const db = env.DB;
  const memo = await memoDB.getMemoById(db, savedMemo.id);
  if (!memo || memo.row_status !== "NORMAL") return;
  const parentName = JSON.parse(memo.payload || "{}").parent;
  const parentMemo = parentName ? await memoDB.getMemoByToken(db, parentName) : null;
  if (parentName && !parentMemo) return;

  const previousMentions = new Set(extractMentionUsernames(previousContent ?? ""));
  let mentions = extractMentionUsernames(savedMemo.content).filter((name) => !previousMentions.has(name));
  if (mentions.length && memo.content !== savedMemo.content) {
    const currentMentions = new Set(extractMentionUsernames(memo.content));
    mentions = mentions.filter((name) => currentMentions.has(name));
  }
  const commentRecipientId = notifyComment && parentMemo?.creator_id !== senderId ? parentMemo?.creator_id : undefined;
  if (!commentRecipientId && mentions.length === 0) return;

  const { results: candidates } = await db.prepare(
    `SELECT id, username, role, row_status FROM user
     WHERE row_status = 'NORMAL' AND id <> ?
       AND (id = ? OR username IN (SELECT value FROM json_each(?)))`,
  ).bind(senderId, commentRecipientId ?? null, JSON.stringify(mentions)).all<{
    id: number; username: string; role: string; row_status: string;
  }>();

  const recipients = await Promise.all(candidates.map(async (candidate) => {
    const viewer = { ...candidate, status: candidate.row_status };
    if (await memoDB.getMemoReadDeniedStatus(db, memo, viewer)) return null;
    if (parentMemo && await memoDB.getMemoReadDeniedStatus(db, parentMemo, viewer)) return null;
    return candidate.id;
  }));
  const commentRecipients = recipients.filter((id): id is number => id !== null && id === commentRecipientId);
  const mentionRecipients = recipients.filter((id): id is number => id !== null && id !== commentRecipientId);
  const target = parentMemo ?? memo;
  const link = new URL(`/memos/${encodeURIComponent(target.uid)}`, origin);
  const payload = {
    memo: `memos/${memo.uid}`,
    memoSnippet: memoSnippet(memo.content),
    ...(parentMemo && {
      relatedMemo: `memos/${parentMemo.uid}`,
      relatedMemoSnippet: memoSnippet(parentMemo.content),
    }),
  };
  const groups = [
    { type: "MEMO_COMMENT", recipients: commentRecipients, subject: "New comment on your memo" },
    { type: "MEMO_MENTION", recipients: mentionRecipients, subject: "You were mentioned in Memos" },
  ];
  await Promise.all(groups.map(async ({ type, recipients, subject }) => {
    if (!recipients.length) return;
    await db.prepare(
      `INSERT INTO inbox (sender_id, receiver_id, status, message)
       SELECT ?, value, 'UNREAD', ? FROM json_each(?)`,
    ).bind(senderId, JSON.stringify({ type, ...payload }), JSON.stringify(recipients)).run();
    await sendNotificationEmails(env, recipients, { subject, text: `${subject}.\n\nOpen in Memos: ${link}` });
  }));
}

function getAttachmentReference(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    const attachment = value as { name?: unknown; uid?: unknown; id?: unknown };
    if (typeof attachment.name === "string") return attachment.name;
    if (typeof attachment.uid === "string") return attachment.uid;
    if (typeof attachment.id === "number" || typeof attachment.id === "string") return String(attachment.id);
  }
  return "";
}

async function getLinkMetadata(url: string): Promise<LinkMetadata> {
  let metadata: LinkMetadata;
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "cfmemos-bot/1.0" },
      redirect: "follow",
    });
    const html = await resp.text();

    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
    const imageMatch = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i);

    metadata = {
      title: titleMatch?.[1]?.trim() || "",
      description: descMatch?.[1]?.trim() || "",
      image: imageMatch?.[1]?.trim() || "",
    };
  } catch {
    metadata = { title: "", description: "", image: "" };
  }

  return { ...metadata, url };
}

async function resolveAttachmentIds(db: D1Database, user: UserPayload, references: unknown[], memo?: memoDB.MemoRow) {
  const ids: number[] = [];
  const seen = new Set<number>();
  const tokens: string[] = [];

  for (const referenceValue of references) {
    const reference = getAttachmentReference(referenceValue);
    if (!reference) return { error: "Invalid attachment name", status: 400 as const };

    const token = reference.startsWith("attachments/") ? reference.slice("attachments/".length) : reference;
    tokens.push(token);
  }

  const uniqueTokens = [...new Set(tokens)];
  if (uniqueTokens.length === 0) {
    return ids;
  }

  type AttachmentBinding = Pick<AttachmentRow, "id" | "uid" | "creator_id" | "memo_id">;
  const rowsByUid = new Map<string, AttachmentBinding>();
  const rowsById = new Map<number, AttachmentBinding>();

  for (const tokenChunk of chunkValues(uniqueTokens, 45)) {
    const numericIds = tokenChunk
      .map((token) => Number(token))
      .filter((id) => Number.isInteger(id) && id > 0);
    const uidPlaceholders = createPlaceholders(tokenChunk.length);
    const conditions = [`uid IN (${uidPlaceholders})`];
    const params: Array<string | number> = [...tokenChunk];

    if (numericIds.length > 0) {
      conditions.push(`id IN (${createPlaceholders(numericIds.length)})`);
      params.push(...numericIds);
    }

    const { results } = await db.prepare(
      `SELECT id, uid, creator_id, memo_id FROM attachment WHERE ${conditions.join(" OR ")}`
    ).bind(...params).all<AttachmentBinding>();

    for (const row of results) {
      rowsByUid.set(row.uid, row);
      rowsById.set(row.id, row);
    }
  }

  for (const token of tokens) {
    const row = rowsByUid.get(token) || rowsById.get(Number(token));
    const boundToTarget = Boolean(row && memo && row.memo_id === memo.id);
    if (!row || (!boundToTarget && row.creator_id !== (memo?.creator_id ?? user.id) && !(user.role === "ADMIN" && row.creator_id === user.id))) {
      return { error: "Attachment not found", status: 404 as const };
    }
    if (row.memo_id !== null && !boundToTarget) return { error: "Attachment already belongs to another memo", status: 409 as const };
    if (!seen.has(row.id)) {
      ids.push(row.id);
      seen.add(row.id);
    }
  }

  return ids;
}

async function checkMemoAttachmentRemoval(db: D1Database, memo: memoDB.MemoRow, user: UserPayload, attachmentIds: number[]) {
  if (user.role === "ADMIN") return true;
  const foreign = await db.prepare(
    "SELECT 1 FROM attachment WHERE memo_id = ? AND creator_id != ? AND id NOT IN (SELECT value FROM json_each(?))",
  ).bind(memo.id, user.id, JSON.stringify(attachmentIds)).first();
  return !foreign;
}

async function setMemoAttachments(env: Env, memoId: number, user: UserPayload, attachmentIds: number[]) {
  const retained = JSON.stringify(attachmentIds);
  const admin = user.role === "ADMIN" ? 1 : 0;
  const removed = await findPublicAttachmentIds(env,
    `SELECT attachment.id FROM public_attachment JOIN attachment ON attachment.id = public_attachment.attachment_id
     WHERE attachment.memo_id = ? AND attachment.id NOT IN (SELECT value FROM json_each(?))
       AND (? OR attachment.creator_id = ?)`,
    memoId, retained, admin, user.id,
  );
  await revokePublicAttachments(env, removed);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE attachment SET memo_id = NULL WHERE memo_id = ? AND id NOT IN (SELECT value FROM json_each(?)) AND (? OR creator_id = ?)",
    ).bind(memoId, retained, admin, user.id),
    env.DB.prepare(
      "UPDATE attachment SET memo_id = ? WHERE id IN (SELECT value FROM json_each(?)) AND (memo_id IS NULL OR memo_id = ?)"
    ).bind(memoId, retained, memoId),
  ]);
}

const visibilities = new Set(["PRIVATE", "PROTECTED", "PUBLIC", "SPACE"]);

async function resolveMemoSpace(db: D1Database, name: string, user: UserPayload) {
  return db.prepare(
    `SELECT id FROM space WHERE uid = ? AND (
      ? OR EXISTS (SELECT 1 FROM space_member WHERE space_id = space.id AND user_id = ?))`,
  ).bind(name.slice("spaces/".length), user.role === "ADMIN" ? 1 : 0, user.id).first<{ id: number }>();
}

async function canWriteMemoPlacement(db: D1Database, memo: memoDB.MemoRow, user: UserPayload) {
  if (!memo.space_id || user.role === "ADMIN") return true;
  return Boolean(await db.prepare(
    "SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ?"
  ).bind(memo.space_id, user.id).first());
}

type MemoRelationInput = { relatedMemoId?: number; relatedMemo?: { name?: string }; type?: string };

async function resolveMemoRelations(db: D1Database, user: UserPayload, relations: MemoRelationInput[]) {
  const targets = await Promise.all(relations.map(async (relation) => {
    const token = relation.relatedMemo?.name ?? relation.relatedMemoId;
    if (!token || (relation.type && relation.type !== "REFERENCE" && relation.type !== "TYPE_UNSPECIFIED")) return null;
    const memo = await memoDB.getMemoByToken(db, String(token));
    if (!memo || await memoDB.getMemoReadDeniedStatus(db, memo, user)) return null;
    return { relatedMemoId: memo.id, type: "REFERENCE" };
  }));
  return targets.every((target) => target !== null) ? targets : null;
}

async function createMemo(c: MemoContext, legacyParent?: string) {
  const user = c.get("user");
  const legacy = c.req.path.startsWith("/api/v1/");
  const request = await c.req.json();
  const body = request.memo ?? request;
  const { createTime, updateTime, location } = body;
  const parent = legacyParent ?? body.parent;
  const parentMemo = parent ? await memoDB.getMemoByToken(c.env.DB, parent) : null;

  if (parent && !parentMemo) return c.json({ error: "Parent memo not found" }, 404);
  if (parentMemo) {
    const denied = await memoDB.getMemoReadDeniedStatus(c.env.DB, parentMemo, user);
    if (denied) return c.json({ error: getMemoReadErrorMessage(denied) }, denied);
    if (parentMemo.row_status === "ARCHIVED") return c.json({ error: "Cannot comment on an archived memo" }, 409);
  }
  const content = body.content ?? "";
  if (typeof content !== "string") return c.json({ error: "Content must be a string" }, 400);
  const quota = await checkMemoQuota(c.env.DB, user, getUtf8ByteLength(content), true);
  if (quota) return c.json(quota, 429);
  const visibility = body.visibility && body.visibility !== "VISIBILITY_UNSPECIFIED"
    ? body.visibility
    : legacyParent && parentMemo ? parentMemo.visibility : "PRIVATE";
  if (!visibilities.has(visibility)) return c.json({ error: "Invalid visibility" }, 400);
  const spaceName = body.space ?? (legacyParent && visibility === "SPACE" && parentMemo
    ? (await getVisibleSpaceNames(c.env.DB, [parentMemo], user)).get(parentMemo.id) : undefined);
  if (spaceName && !/^spaces\/[^/]+$/.test(spaceName)) return c.json({ error: "Invalid space name" }, 400);
  const space = spaceName ? await resolveMemoSpace(c.env.DB, spaceName, user) : null;
  if (spaceName && !space) return c.json({ error: "Space not found" }, 404);
  if (visibility === "SPACE" && !space) return c.json({ error: "SPACE visibility requires a space" }, 400);

  const contentLengthLimit = await getMemoContentLengthLimit(c.env.DB);
  if (contentLengthLimit > 0 && getUtf8ByteLength(content || "") > contentLengthLimit) {
    return c.json(
      createErrorBody(`Memo content exceeds the maximum allowed length of ${contentLengthLimit} bytes.`, {
        errorKey: "message.memo-content-too-long",
        errorParams: { size: contentLengthLimit },
      }),
      400,
    );
  }

  const explicitUid = c.req.query("memoId") || c.req.query("memo_id") || request.memoId;
  if (explicitUid && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/.test(explicitUid)) {
    return c.json({ error: "Invalid memo ID" }, 400);
  }
  const uid = explicitUid || generateUid();
  if (explicitUid && await memoDB.getMemoByUid(c.env.DB, uid)) return c.json({ error: "Memo already exists" }, 409);
  const relations = await resolveMemoRelations(c.env.DB, user, body.relations ?? []);
  if (!relations) return c.json({ error: "Invalid or inaccessible memo relation" }, 400);
  const attachmentIds = await resolveAttachmentIds(c.env.DB, user, body.attachments ?? []);
  if (!Array.isArray(attachmentIds)) return c.json({ error: attachmentIds.error }, attachmentIds.status);
  const payload = {
    ...parseMemoPayload(content),
    ...(location ? { location } : {}),
    ...(parentMemo ? { parent: `memos/${parentMemo.uid}` } : {}),
  };

  const createdTs = createTime ? Math.floor(new Date(createTime).getTime() / 1000) : undefined;
  const updatedTs = updateTime ? Math.floor(new Date(updateTime).getTime() / 1000) : undefined;
  if (Number.isNaN(createdTs) || Number.isNaN(updatedTs)) return c.json({ error: "Invalid memo timestamp" }, 400);

  const memo = await memoDB.createMemo(c.env.DB, {
    uid,
    creatorId: user.id,
    content,
    visibility,
    spaceId: space?.id,
    payload: JSON.stringify(payload),
    createdTs,
    updatedTs,
  });

  if (attachmentIds.length > 0) {
    await setMemoAttachments(c.env, memo.id, user, attachmentIds);
  }
  if (relations.length > 0) await relationDB.setRelations(c.env.DB, memo.id, relations);

  const enrichedMemo = await enrichMemo(c.env.DB, memo, user.username, user, legacy);
  enqueueMemoNotifications(c, memo, parentMemo !== null && parentMemo.creator_id !== user.id);
  enqueueMemoWebhook(c, "memo.created", memo.creator_id, enrichedMemo, user);
  return c.json(enrichedMemo, legacy ? 201 : 200);
}

memoRoutes.post("/", authRequired, (c) => createMemo(c));

// List memos
memoRoutes.get("/", authOptional, async (c) => {
  const user = c.get("user");
  const legacy = c.req.path.startsWith("/api/v1/");
  if (!user && !(await memoDB.allowsAnonymousMemoAccess(c.env.DB))) return c.json({ error: "Authentication required" }, 401);
  const pageSize = Math.min(Number(c.req.query("pageSize") ?? c.req.query("page_size")) || 50, 1000);
  const pageToken = c.req.query("pageToken") ?? c.req.query("page_token");
  const filter = c.req.query("filter") || "";
  const orderBy = c.req.query("orderBy") || c.req.query("order_by") || (legacy ? "" : "create_time desc");
  const state = c.req.query("state") || "NORMAL";
  if (!Number.isInteger(pageSize) || pageSize < 1) return c.json({ error: "Invalid page size" }, 400);
  if (state === "ARCHIVED" && !user) return c.json({ memos: [], nextPageToken: "", ...(legacy ? { totalSize: 0 } : {}) });
  if (!legacy && orderBy.split(",").some((part) => !/^(pinned|create_time|update_time|name)(?:\s+(?:asc|desc))?$/i.test(part.trim()))) {
    return c.json({ error: "Invalid order by" }, 400);
  }

  let offset = 0;
  if (pageToken) {
    try {
      offset = Number(atob(pageToken));
    } catch { return c.json({ error: "Invalid page token" }, 400); }
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid page token" }, 400);
  }

  const opts: memoDB.ListMemosOpts = {
    pageSize,
    offset,
    orderBy,
    rowStatus: state === "ARCHIVED" ? "ARCHIVED" : "NORMAL",
    excludeComments: legacy && !/\bparent\b/.test(filter),
    ...(state === "ARCHIVED" ? { creatorId: user?.id } : {}),
  };

  if (filter) {
    try {
      const compiledFilter = await buildMemoFilterWhere(c.env.DB, filter, undefined, user);
      opts.filterWhere = compiledFilter.sql;
      opts.filterParams = compiledFilter.params;
    } catch (error) {
      const message = error instanceof MemoFilterError ? error.message : "Invalid memo filter";
      return c.json(
        createErrorBody(message, {
          errorKey: "message.invalid-memo-filter",
          errorParams: { filter },
        }),
        400,
      );
    }
  }

  if (!user) {
    opts.visibility = "PUBLIC";
  } else {
    opts.readableByUserId = user.id;
  }

  const { memos, total } = await memoDB.listMemos(c.env.DB, opts);

  const nextPageToken = offset + pageSize < total ? btoa(String(offset + pageSize)) : "";

  const usernameMap = await resolveCreatorUsernames(c.env.DB, memos);
  const enriched = await enrichMemos(c.env.DB, memos, usernameMap, user, legacy);
  if (!legacy) {
    const attachments = await addPublicAttachmentUrls(c.env, enriched.flatMap((memo) => memo.attachments), c.executionCtx);
    const byName = new Map(attachments.map((attachment) => [attachment.name, attachment]));
    for (const memo of enriched) {
      memo.attachments = memo.attachments.map((attachment) => byName.get(attachment.name) ?? attachment);
    }
  }

  return c.json({
    memos: enriched,
    nextPageToken,
    ...(legacy ? { totalSize: total } : {}),
  });
});

// Get memo by ID (supports both numeric id and uid)
memoRoutes.get("/:id", authOptional, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");

  const memo = await memoDB.getMemoByToken(c.env.DB, id);

  if (!memo) {
    return c.json({ error: "Memo not found" }, 404);
  }

  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  const creatorUser = await c.env.DB.prepare("SELECT username FROM user WHERE id = ?").bind(memo.creator_id).first<{ username: string }>();
  const legacy = c.req.path.startsWith("/api/v1/");
  const enriched = await enrichMemo(c.env.DB, memo, creatorUser?.username, user, legacy);
  if (!legacy) enriched.attachments = await addPublicAttachmentUrls(c.env, enriched.attachments, c.executionCtx);
  return c.json(enriched);
});

// Update memo
memoRoutes.patch("/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const request = await c.req.json();
  const fields = request.memo ?? request;
  const mask = c.req.query("updateMask") || c.req.query("update_mask") || request.updateMask
    || (!c.req.path.startsWith("/api/v1/") ? Object.keys(fields).filter((key) => key !== "name").join(",") : "");
  if (!mask && !c.req.path.startsWith("/api/v1/")) return c.json({ error: "Update mask is required" }, 400);
  const maskFields = typeof mask === "string" ? mask.split(",").map((key) => key.trim().replace(/_([a-z])/g, (_, char) => char.toUpperCase())) : [];
  const body = maskFields.length ? Object.fromEntries(maskFields.map((key) => [key, fields[key] ?? ({
    content: "", pinned: false, location: null, state: "NORMAL", space: null, attachments: [], relations: [],
  } as Record<string, unknown>)[key]])) : fields;
  const validFields = new Set(["content", "visibility", "pinned", "state", "rowStatus", "space", "location", "createTime", "updateTime", "attachments", "relations"]);
  if (maskFields.some((key) => !validFields.has(key))) return c.json({ error: "Invalid update mask" }, 400);

  const memo = await memoDB.getMemoByToken(c.env.DB, id);

  if (!memo) {
    return c.json({ error: "Memo not found" }, 404);
  }
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const updateData: Parameters<typeof memoDB.updateMemo>[2] = {};
  const replacesSpace = maskFields.includes("space") || body.space !== undefined;
  let spaceId = memo.space_id;
  if (replacesSpace) {
    if (body.space && !/^spaces\/[^/]+$/.test(body.space)) return c.json({ error: "Invalid space name" }, 400);
    const space = body.space ? await resolveMemoSpace(c.env.DB, body.space, user) : null;
    if (body.space && !space) return c.json({ error: "Space not found" }, 404);
    spaceId = space?.id ?? null;
    updateData.space_id = spaceId;
  }
  const movingSpace = replacesSpace && spaceId !== memo.space_id;
  const lifecycleOnly = movingSpace && (maskFields.length ? maskFields : Object.keys(fields)).every((key) => key === "space" || key === "visibility");
  if (!lifecycleOnly && !(await canWriteMemoPlacement(c.env.DB, memo, user))) return c.json({ error: "Permission denied" }, 403);
  const updatesVisibility = body.visibility !== undefined || maskFields.includes("visibility");
  if (updatesVisibility && !visibilities.has(body.visibility)) return c.json({ error: "Invalid visibility" }, 400);
  const visibility = updatesVisibility ? body.visibility : memo.visibility;
  if (visibility === "SPACE" && !spaceId) return c.json({ error: "SPACE visibility requires a space" }, 400);
  if (memo.visibility === "SPACE" && movingSpace && !updatesVisibility) return c.json({ error: "Moving a SPACE memo requires an explicit visibility update" }, 400);
  if (visibility === "SPACE" && memo.visibility !== "SPACE") {
    const activeShare = await c.env.DB.prepare("SELECT 1 FROM memo_share WHERE memo_id = ? AND (expires_ts IS NULL OR expires_ts > unixepoch())").bind(memo.id).first();
    if (activeShare) return c.json({ error: "Revoke active shares before using SPACE visibility" }, 409);
  }
  if (updatesVisibility) updateData.visibility = visibility;
  const relations = body.relations === undefined ? undefined : await resolveMemoRelations(c.env.DB, user, body.relations);
  if (relations === null) return c.json({ error: "Invalid or inaccessible memo relation" }, 400);
  const attachmentIds = body.attachments === undefined ? undefined : await resolveAttachmentIds(c.env.DB, user, body.attachments, memo);
  if (attachmentIds && !Array.isArray(attachmentIds)) return c.json({ error: attachmentIds.error }, attachmentIds.status);
  if (attachmentIds && !(await checkMemoAttachmentRemoval(c.env.DB, memo, user, attachmentIds))) {
    return c.json({ error: "Cannot remove another user's attachment" }, 403);
  }

  if (body.content !== undefined) {
    if (typeof body.content !== "string") return c.json({ error: "Content must be a string" }, 400);
    const owner = memo.creator_id === user.id ? user : await findUserById(c.env.DB, memo.creator_id);
    if (owner) {
      const quota = await checkMemoQuota(c.env.DB, owner, getUtf8ByteLength(body.content), false);
      if (quota) return c.json(quota, 429);
    }
    const contentLengthLimit = await getMemoContentLengthLimit(c.env.DB);
    if (contentLengthLimit > 0 && getUtf8ByteLength(body.content) > contentLengthLimit) {
      return c.json(
        createErrorBody(`Memo content exceeds the maximum allowed length of ${contentLengthLimit} bytes.`, {
          errorKey: "message.memo-content-too-long",
          errorParams: { size: contentLengthLimit },
        }),
        400,
      );
    }
    updateData.content = body.content;
    const payload = parseMemoPayload(body.content);
    const existingPayload = JSON.parse(memo.payload || "{}");
    updateData.payload = JSON.stringify({ ...existingPayload, ...payload });
  }
  if (body.location !== undefined) {
    const existingPayload = JSON.parse((updateData.payload as string) || memo.payload || "{}");
    updateData.payload = JSON.stringify({
      ...existingPayload,
      ...(body.location ? { location: body.location } : { location: null }),
    });
  }
  if (body.pinned !== undefined) updateData.pinned = body.pinned ? 1 : 0;
  if (body.state !== undefined || body.rowStatus !== undefined) {
    const state = body.state ?? body.rowStatus;
    if (state !== "NORMAL" && state !== "ARCHIVED" && state !== "STATE_UNSPECIFIED") return c.json({ error: "Invalid memo state" }, 400);
    updateData.row_status = state === "ARCHIVED" ? state : "NORMAL";
  }
  if (body.createTime || maskFields.includes("createTime")) {
    if (!body.createTime || !Number.isFinite(Date.parse(body.createTime))) return c.json({ error: "Invalid creation time" }, 400);
    updateData.created_ts = Math.floor(Date.parse(body.createTime) / 1000);
  }
  if (body.updateTime || maskFields.includes("updateTime")) {
    const timestamp = body.updateTime ? Date.parse(body.updateTime) : Date.now();
    if (!Number.isFinite(timestamp)) return c.json({ error: "Invalid update time" }, 400);
    updateData.updated_ts = Math.floor(timestamp / 1000);
  }

  if ((updateData.visibility !== undefined && updateData.visibility !== "PUBLIC") || updateData.row_status === "ARCHIVED") {
    const mirrors = await findPublicAttachmentIds(c.env,
      `SELECT attachment.id FROM public_attachment JOIN attachment ON attachment.id = public_attachment.attachment_id
       WHERE attachment.memo_id = ?`,
      memo.id,
    );
    await revokePublicAttachments(c.env, mirrors);
  }
  const updated = await memoDB.updateMemo(c.env.DB, memo.id, updateData);
  if (!updated) {
    return c.json({ error: "Update failed" }, 500);
  }
  if (attachmentIds !== undefined) await setMemoAttachments(c.env, memo.id, user, attachmentIds);
  if (relations !== undefined) await relationDB.setRelations(c.env.DB, memo.id, relations);

  const creatorName = updated.creator_id === user.id ? user.username : (await c.env.DB.prepare("SELECT username FROM user WHERE id = ?").bind(updated.creator_id).first<{ username: string }>())?.username;
  const legacy = c.req.path.startsWith("/api/v1/");
  const enrichedMemo = await enrichMemo(c.env.DB, updated, creatorName, user, legacy);
  enqueueMemoNotifications(c, updated, false, memo.content);
  enqueueMemoWebhook(c, "memo.updated", updated.creator_id, enrichedMemo, user);
  if (!legacy && updateData.visibility === "PUBLIC" && updated.row_status === "NORMAL") {
    const attachments = await addPublicAttachmentUrls(c.env, enrichedMemo.attachments, c.executionCtx);
    return c.json({ ...enrichedMemo, attachments });
  }
  return c.json(enrichedMemo);
});

// Delete memo
memoRoutes.delete("/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");

  const memo = await memoDB.getMemoByToken(c.env.DB, id);

  if (!memo) {
    return c.json({ error: "Memo not found" }, 404);
  }
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const creatorName = memo.creator_id === user.id ? user.username : (await c.env.DB.prepare("SELECT username FROM user WHERE id = ?").bind(memo.creator_id).first<{ username: string }>())?.username;
  const denied = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  const deletedMemo = denied ? null : await enrichMemo(c.env.DB, memo, creatorName, user, c.req.path.startsWith("/api/v1/"));
  const attachmentKeys = await memoDB.deleteMemo(c.env, memo.id);
  if (attachmentKeys.length) c.executionCtx.waitUntil(deleteBucketKeys(c.env.BUCKET, attachmentKeys));
  if (deletedMemo) enqueueMemoWebhook(c, "memo.deleted", memo.creator_id, deletedMemo, user);
  return c.json({});
});

// --- Memo Relations ---
memoRoutes.get("/:id/relations", authOptional, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  return c.json({ relations: await getMemoRelations(c.env.DB, memo.id, user) });
});

memoRoutes.patch("/:id/relations", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  if (!(await canWriteMemoPlacement(c.env.DB, memo, user))) return c.json({ error: "Permission denied" }, 403);
  const body = await c.req.json<{ relations?: MemoRelationInput[] }>();
  const relations = await resolveMemoRelations(c.env.DB, user, body.relations ?? []);
  if (!relations) return c.json({ error: "Invalid or inaccessible memo relation" }, 400);
  await relationDB.setRelations(c.env.DB, memo.id, relations);
  if (c.req.path.startsWith("/api/v1/")) return c.json({ relations: await getMemoRelations(c.env.DB, memo.id, user) });
  return c.json({});
});

// --- Memo Comments ---
memoRoutes.post("/:id/comments", authRequired, (c) => createMemo(c, c.req.param("id")));

memoRoutes.get("/:id/comments", authOptional, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  const access = memoDB.readableMemoCondition(user);
  const { results: comments } = await c.env.DB.prepare(
    "SELECT * FROM memo WHERE json_extract(payload, '$.parent') = ? AND row_status = 'NORMAL' AND " + access.sql + " ORDER BY created_ts DESC",
  ).bind(`memos/${memo.uid}`, ...access.params).all<memoDB.MemoRow>();

  const usernameMap = await resolveCreatorUsernames(c.env.DB, comments);
  return c.json({
    memos: await enrichMemos(c.env.DB, comments, usernameMap, user, c.req.path.startsWith("/api/v1/")),
    nextPageToken: "",
    totalSize: comments.length,
  });
});

// --- Memo Reactions ---
memoRoutes.get("/:id/reactions", authOptional, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  const reactions = await getMemoReactions(c.env.DB, memo.uid, c.req.path.startsWith("/api/v1/"));
  return c.json({ reactions });
});

memoRoutes.post("/:id/reactions", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  const body = await c.req.json<{ reactionType?: string; reaction?: { reactionType?: string } }>();
  const reactionType = body.reaction?.reactionType ?? body.reactionType;
  if (!reactionType?.trim()) return c.json({ error: "Reaction type is required" }, 400);
  const reaction = await reactionDB.upsertReaction(c.env.DB, {
    creatorId: user.id,
    contentId: memo.uid,
    reactionType,
  });
  return c.json(formatReaction(reaction, user.username, c.req.path.startsWith("/api/v1/")));
});

memoRoutes.delete("/:id/reactions/:reactionId", authRequired, async (c) => {
  const reactionId = Number(c.req.param("reactionId"));
  const user = c.get("user");

  const memo = await memoDB.getMemoByToken(c.env.DB, c.req.param("id"));
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const result = await c.env.DB.prepare("SELECT creator_id FROM reaction WHERE id = ? AND content_id = ?")
    .bind(reactionId, memo.uid).first<{ creator_id: number }>();
  if (!result) return c.json({ error: "Reaction not found" }, 404);
  if (result.creator_id !== user.id && user.role !== "ADMIN") return c.json({ error: "Permission denied" }, 403);
  await reactionDB.deleteReaction(c.env.DB, reactionId, result.creator_id);
  return c.json({});
});

// --- Memo Shares ---
memoRoutes.get("/:id/shares", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const shares = await shareDB.listShares(c.env.DB, memo.id);
  const legacy = c.req.path.startsWith("/api/v1/");
  const memoShares = shares.map((s) => formatShare(s, memo.uid, legacy));
  return c.json(legacy ? { shares: memoShares } : { memoShares });
});

memoRoutes.post("/:id/shares", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  if (memo.row_status === "ARCHIVED" || memo.visibility === "SPACE") return c.json({ error: "Memo cannot be shared" }, 409);
  if (!(await canWriteMemoPlacement(c.env.DB, memo, user))) return c.json({ error: "Permission denied" }, 403);
  const body = await c.req.json<{ expiresTs?: number; expireTime?: string; memoShare?: { expireTime?: string } }>();
  const expireTime = body.memoShare?.expireTime ?? body.expireTime;
  const expiresTs = expireTime ? Math.floor(Date.parse(expireTime) / 1000) : body.expiresTs;
  if (expiresTs !== undefined && (!Number.isFinite(expiresTs) || expiresTs <= Date.now() / 1000)) {
    return c.json({ error: "Expiration time must be in the future" }, 400);
  }
  const share = await shareDB.createShare(c.env.DB, {
    memoId: memo.id,
    creatorId: user.id,
    expiresTs,
  });
  return c.json(formatShare(share, memo.uid, c.req.path.startsWith("/api/v1/")));
});

memoRoutes.delete("/:id/shares/:shareId", authRequired, async (c) => {
  const id = c.req.param("id");
  const shareId = c.req.param("shareId");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  await shareDB.deleteShare(c.env.DB, shareId, memo.id);
  return c.json({});
});

// --- Memo Attachments ---
memoRoutes.get("/:id/attachments", authOptional, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  const deniedStatus = await memoDB.getMemoReadDeniedStatus(c.env.DB, memo, user);
  if (deniedStatus) {
    return c.json({ error: getMemoReadErrorMessage(deniedStatus) }, deniedStatus);
  }

  const legacy = c.req.path.startsWith("/api/v1/");
  const attachments = await getMemoAttachments(c.env.DB, memo.id, memo.uid, legacy);
  return c.json({ attachments: legacy ? attachments : await addPublicAttachmentUrls(c.env, attachments, c.executionCtx) });
});

memoRoutes.patch("/:id/attachments", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const memo = await memoDB.getMemoByToken(c.env.DB, id);
  if (!memo) return c.json({ error: "Memo not found" }, 404);
  if (memo.creator_id !== user.id && user.role !== "ADMIN") {
    return c.json({ error: "Permission denied" }, 403);
  }

  const body = await c.req.json<{ attachmentIds?: Array<number | string>; attachments?: unknown[] }>();
  if (!(await canWriteMemoPlacement(c.env.DB, memo, user))) return c.json({ error: "Permission denied" }, 403);
  const attachmentIds = await resolveAttachmentIds(c.env.DB, user, body.attachments || body.attachmentIds || [], memo);
  if (!Array.isArray(attachmentIds)) return c.json({ error: attachmentIds.error }, attachmentIds.status);
  if (!(await checkMemoAttachmentRemoval(c.env.DB, memo, user, attachmentIds))) {
    return c.json({ error: "Cannot remove another user's attachment" }, 403);
  }
  await setMemoAttachments(c.env, memo.id, user, attachmentIds);

  return c.json({});
});

// --- Get memo by share token ---
memoRoutes.get("/shares/:token", async (c) => {
  const token = c.req.param("token");
  const share = await shareDB.getShareByUid(c.env.DB, token);

  if (!share) {
    return c.json({ error: "Share not found" }, 404);
  }

  if (share.expires_ts && share.expires_ts < Math.floor(Date.now() / 1000)) {
    return c.json({ error: "Share not found" }, 404);
  }

  const memo = await memoDB.getMemoById(c.env.DB, share.memo_id);
  if (!memo || memo.visibility === "SPACE" || memo.row_status === "ARCHIVED") {
    return c.json({ error: "Memo not found" }, 404);
  }

  const creatorUser = await c.env.DB.prepare("SELECT username FROM user WHERE id = ?").bind(memo.creator_id).first<{ username: string }>();
  return c.json(await enrichMemo(c.env.DB, memo, creatorUser?.username, undefined, c.req.path.startsWith("/api/v1/")));
});

// --- Link metadata ---
memoRoutes.get("/-/linkMetadata", authOptional, async (c) => {
  if (!c.get("user") && !(await memoDB.allowsAnonymousMemoAccess(c.env.DB))) return c.json({ error: "Authentication required" }, 401);
  const url = normalizeLinkMetadataUrl(c.req.query("url"));
  if (!url) return c.json({ error: "URL required" }, 400);

  return c.json(await getLinkMetadata(url));
});

memoRoutes.post("/-/linkMetadata:batchGet", authOptional, async (c) => {
  if (!c.get("user") && !(await memoDB.allowsAnonymousMemoAccess(c.env.DB))) return c.json({ error: "Authentication required" }, 401);
  const body = await c.req.json<{ urls: string[] }>();
  const urls = body.urls || [];
  if (urls.length > MAX_LINK_METADATA_BATCH_SIZE) return c.json({ error: "At most 10 URLs are allowed" }, 400);

  const linkMetadata = await Promise.all(
    urls.map((url) => {
      const normalizedUrl = normalizeLinkMetadataUrl(url);
      return normalizedUrl ? getLinkMetadata(normalizedUrl) : emptyLinkMetadata(url);
    }),
  );

  return c.json({ linkMetadata });
});
