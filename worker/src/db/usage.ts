import { getInstanceSetting } from "./setting";

const metrics = {
  memoCount: "MEMO_COUNT",
  memoContentBytes: "MEMO_CONTENT_BYTES",
  storageBytes: "STORAGE_BYTES",
  uploadBytes: "UPLOAD_BYTES",
} as const;
type Limit = keyof typeof metrics;
type LimitValue = string | number;
type LimitEntry = Partial<Record<Limit, LimitValue>> & { users?: string[]; allUsers?: boolean };

export async function getUserLimits(db: D1Database, username: string) {
  const setting = await getInstanceSetting(db, "USAGE_LIMITS");
  const entries: LimitEntry[] = JSON.parse(setting?.value ?? "{}").limits ?? [];
  const index = entries.findIndex((entry) => entry.allUsers || entry.users?.includes(`users/${username}`));
  const { memoCount, memoContentBytes, storageBytes, uploadBytes } = entries[index] ?? {};
  return { limitIndex: index < 0 ? entries.length : index, limits: { memoCount, memoContentBytes, storageBytes, uploadBytes } };
}

export const countUserMemos = async (db: D1Database, userId: number) =>
  (await db.prepare("SELECT COUNT(*) AS count FROM memo WHERE creator_id = ?").bind(userId).first<{ count: number }>())?.count ?? 0;

export const sumUserStorage = async (db: D1Database, userId: number) =>
  (await db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM attachment WHERE creator_id = ? AND storage_type <> 'EXTERNAL'")
    .bind(userId).first<{ bytes: number }>())?.bytes ?? 0;

function rejected(metric: Limit, limit: LimitValue, usage: number) {
  const message = `Usage limit exceeded for ${metrics[metric]}`;
  const details = [{
    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
    reason: "QUOTA_EXCEEDED",
    domain: "memos.api",
    metadata: { metric: metrics[metric], limit: String(limit), usage: String(usage) },
  }];
  return { code: 8, message, details };
}

export async function checkMemoQuota(db: D1Database, user: { id: number; username: string }, contentBytes: number, creating: boolean) {
  const { limits } = await getUserLimits(db, user.username);
  if (limits.memoContentBytes != null && Number(limits.memoContentBytes) > 0 && contentBytes > Number(limits.memoContentBytes)) {
    return rejected("memoContentBytes", limits.memoContentBytes, contentBytes);
  }
  if (creating && limits.memoCount != null && Number(limits.memoCount) > 0) {
    const count = await countUserMemos(db, user.id);
    if (count >= Number(limits.memoCount)) return rejected("memoCount", limits.memoCount, count);
  }
}

export async function checkUploadQuota(db: D1Database, user: { id: number; username: string }, size: number, replacedBytes = 0, pendingBytes = 0) {
  const { limits } = await getUserLimits(db, user.username);
  if (limits.uploadBytes != null && Number(limits.uploadBytes) > 0 && size > Number(limits.uploadBytes)) {
    return rejected("uploadBytes", limits.uploadBytes, size);
  }
  if (limits.storageBytes != null && Number(limits.storageBytes) > 0 && size > replacedBytes) {
    const used = await sumUserStorage(db, user.id);
    if (used + pendingBytes + size - replacedBytes > Number(limits.storageBytes)) return rejected("storageBytes", limits.storageBytes, used);
  }
}
