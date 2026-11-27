import { Hono, type Context } from "hono";
import { authRequired } from "../middleware/auth";
import type { Env, UserPayload } from "../types";
import { findPublicAttachmentIds, revokePublicAttachments } from "../public-attachments";

type SpaceEnv = { Bindings: Env; Variables: { user: UserPayload } };
type SpaceContext = Context<SpaceEnv>;
type Role = "ADMIN" | "USER";
type Space = { id: number; uid: string; title: string; description: string; icon: string | null; role: Role; member_count: number };
type SpaceMetadata = Pick<Space, "uid" | "title" | "description" | "icon">;
type Membership = SpaceMetadata & { user_id: number; username: string; role: Role };
type Icon = { emoji?: string; lucide?: string };

export const spaceRoutes = new Hono<SpaceEnv>();
spaceRoutes.use("*", authRequired);

const spaceFields = `s.*, m.role, (SELECT COUNT(*) FROM space_member sm JOIN user u ON u.id = sm.user_id
  WHERE sm.space_id = s.id AND u.row_status = 'NORMAL') AS member_count`;

async function callerSpace(c: SpaceContext, uid: string) {
  return c.env.DB.prepare(`SELECT ${spaceFields} FROM space s JOIN space_member m ON m.space_id = s.id
    WHERE m.user_id = ? AND s.uid = ?`).bind(c.get("user").id, uid).first<Space>();
}

function jsonSpaceMetadata(space: SpaceMetadata) {
  return {
    name: `spaces/${space.uid}`, title: space.title, description: space.description,
    icon: space.icon ? JSON.parse(space.icon) as Icon : undefined,
  };
}

function jsonSpace(space: Space) {
  return { ...jsonSpaceMetadata(space), currentUserRole: space.role, memberCount: space.member_count };
}

function jsonMembership(row: Membership, collection: "members" | "invitations") {
  const user = `users/${row.username}`;
  const name = `spaces/${row.uid}/${collection}/${row.username}`;
  return collection === "members"
    ? { name, role: row.role, user }
    : { name, role: row.role, invitee: user, space: jsonSpaceMetadata(row) };
}

function parseRole(value: unknown): Role | null {
  if (value === "ADMIN" || value === 1) return "ADMIN";
  if (value === "USER" || value === 2) return "USER";
  return null;
}

function serializeIcon(icon: Icon | null | undefined) {
  if (typeof icon?.emoji === "string" && icon.emoji.trim() && icon.emoji.length <= 64) return JSON.stringify({ emoji: icon.emoji });
  if (typeof icon?.lucide === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(icon.lucide)) return JSON.stringify({ lucide: icon.lucide });
  return null;
}

function page(c: SpaceContext) {
  const limit = Math.min(1000, Math.max(1, Number.parseInt(c.req.query("pageSize") ?? "50", 10) || 50));
  const offset = Number(c.req.query("pageToken") ?? 0);
  return Number.isSafeInteger(offset) && offset >= 0 ? { limit, offset } : null;
}

spaceRoutes.get("/", async (c) => {
  const pagination = page(c);
  if (!pagination) return c.json({ error: "Invalid page token" }, 400);
  const { limit, offset } = pagination;
  const { results } = await c.env.DB.prepare(`SELECT ${spaceFields} FROM space s JOIN space_member m ON m.space_id = s.id
    WHERE m.user_id = ? ORDER BY s.id LIMIT ? OFFSET ?`).bind(c.get("user").id, limit + 1, offset).all<Space>();
  return c.json({ spaces: results.slice(0, limit).map(jsonSpace), nextPageToken: results.length > limit ? String(offset + limit) : "" });
});

spaceRoutes.post("/", async (c) => {
  const data = await c.req.json<{ title?: string; description?: string; icon?: Icon }>();
  const uid = c.req.query("spaceId") || c.req.query("space_id") || crypto.randomUUID();
  const title = typeof data.title === "string" ? data.title.trim() : "";
  if (!title || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,34}[a-zA-Z0-9])?$/.test(uid)) {
    return c.json({ error: "A title and valid space ID are required" }, 400);
  }
  const icon = serializeIcon(data.icon);
  if (data.icon && !icon) return c.json({ error: "Invalid space icon" }, 400);
  const db = c.env.DB;
  const [insert] = await db.batch([
    db.prepare("INSERT INTO space (uid, title, description, icon) VALUES (?, ?, ?, ?) ON CONFLICT(uid) DO NOTHING")
      .bind(uid, title, data.description?.trim() ?? "", icon),
    db.prepare(`INSERT INTO space_member (space_id, user_id, role)
      SELECT id, ?, 'ADMIN' FROM space WHERE uid = ? AND changes() = 1`).bind(c.get("user").id, uid),
  ]);
  if (!insert.meta.changes) return c.json({ error: "Space already exists" }, 409);
  return c.json(jsonSpace((await callerSpace(c, uid))!));
});

spaceRoutes.get("/:uid", async (c) => {
  const space = await callerSpace(c, c.req.param("uid"));
  return space ? c.json(jsonSpace(space)) : c.json({ error: "Space not found" }, 404);
});

spaceRoutes.patch("/:uid", async (c) => {
  const uid = c.req.param("uid");
  const space = await callerSpace(c, uid);
  if (!space) return c.json({ error: "Space not found" }, 404);
  if (space.role !== "ADMIN") return c.json({ error: "Space administrator required" }, 403);
  const data = await c.req.json<{ title?: string; description?: string; icon?: Icon | null; name?: string }>();
  const mask = c.req.query("updateMask") ?? c.req.query("update_mask") ?? Object.keys(data).filter((key) => key !== "name").join(",");
  const fields = mask.split(",");
  if (fields.some((key) => !["title", "description", "icon"].includes(key))) return c.json({ error: "Invalid update mask" }, 400);
  const title = fields.includes("title") ? data.title?.trim() : space.title;
  const description = fields.includes("description") ? data.description?.trim() ?? "" : space.description;
  const icon = fields.includes("icon") ? serializeIcon(data.icon) : space.icon;
  if (!title || (fields.includes("icon") && data.icon && !icon)) return c.json({ error: "Invalid title or icon" }, 400);
  const changed = await c.env.DB.prepare(`UPDATE space SET title = ?, description = ?, icon = ? WHERE id = ?
    AND EXISTS (SELECT 1 FROM space_member WHERE space_id = space.id AND user_id = ? AND role = 'ADMIN')`)
    .bind(title, description, icon, space.id, c.get("user").id).run();
  if (!changed.meta.changes) return c.json({ error: "Space administrator required" }, 403);
  return c.json(jsonSpace((await callerSpace(c, uid))!));
});

spaceRoutes.delete("/:uid", async (c) => {
  const space = await callerSpace(c, c.req.param("uid"));
  if (!space) return c.json({ error: "Space not found" }, 404);
  if (space.role !== "ADMIN") return c.json({ error: "Space administrator required" }, 403);
  const db = c.env.DB;
  const ids = await findPublicAttachmentIds(c.env,
    `SELECT attachment.id FROM public_attachment JOIN attachment ON attachment.id = public_attachment.attachment_id
     JOIN memo ON memo.id = attachment.memo_id WHERE memo.space_id = ?`,
    space.id,
  );
  await revokePublicAttachments(c.env, ids);
  const [objects, deleted] = await db.batch<{ reference: string }>([
    db.prepare(`SELECT a.reference FROM attachment a JOIN memo m ON m.id = a.memo_id
      WHERE m.space_id = ? AND a.storage_type = 'R2' AND a.reference != ''`).bind(space.id),
    db.prepare(`DELETE FROM space WHERE id = ?
      AND EXISTS (SELECT 1 FROM space_member WHERE space_id = space.id AND user_id = ? AND role = 'ADMIN')`)
      .bind(space.id, c.get("user").id),
  ]);
  if (!deleted.meta.changes) return c.json({ error: "Space administrator required" }, 403);
  const references = objects.results.map((object) => object.reference);
  for (let offset = 0; offset < references.length; offset += 1000) {
    await c.env.BUCKET.delete(references.slice(offset, offset + 1000));
  }
  return c.json({});
});

async function listMemberships(c: SpaceContext, collection: "members" | "invitations", by: "space_id" | "user_id", id: number) {
  const table = collection === "members" ? "space_member" : "space_invitation";
  const pagination = page(c);
  if (!pagination) return c.json({ error: "Invalid page token" }, 400);
  const { limit, offset } = pagination;
  const { results } = await c.env.DB.prepare(`SELECT m.user_id, u.username, m.role, s.uid, s.title, s.description, s.icon FROM ${table} m
    JOIN user u ON m.user_id = u.id JOIN space s ON m.space_id = s.id
    WHERE m.${by} = ? AND u.row_status = 'NORMAL' ORDER BY s.id, u.username LIMIT ? OFFSET ?`)
    .bind(id, limit + 1, offset).all<Membership>();
  return c.json({
    [collection === "members" ? "spaceMembers" : "spaceInvitations"]: results.slice(0, limit).map((row) => jsonMembership(row, collection)),
    nextPageToken: results.length > limit ? String(offset + limit) : "",
  });
}

export async function listUserSpaceInvitations(c: SpaceContext) {
  const caller = c.get("user");
  if (c.req.param("username") !== caller.username) return c.json({ error: "Permission denied" }, 403);
  return listMemberships(c, "invitations", "user_id", caller.id);
}

spaceRoutes.get("/:uid/members", async (c) => {
  const space = await callerSpace(c, c.req.param("uid"));
  return space ? listMemberships(c, "members", "space_id", space.id) : c.json({ error: "Space not found" }, 404);
});

spaceRoutes.get("/:uid/invitations", async (c) => {
  const space = await callerSpace(c, c.req.param("uid"));
  if (!space) return c.json({ error: "Space not found" }, 404);
  if (space.role !== "ADMIN") return c.json({ error: "Space administrator required" }, 403);
  return listMemberships(c, "invitations", "space_id", space.id);
});

async function membership(c: SpaceContext, table: "space_member" | "space_invitation", uid: string, username: string) {
  return c.env.DB.prepare(`SELECT m.user_id, u.username, m.role, s.uid, s.title, s.description, s.icon FROM ${table} m
    JOIN user u ON m.user_id = u.id JOIN space s ON m.space_id = s.id
    WHERE s.uid = ? AND u.username = ? AND u.row_status = 'NORMAL'`).bind(uid, username).first<Membership>();
}

spaceRoutes.get("/:uid/members/:username", async (c) => {
  const { uid, username } = c.req.param();
  const space = await callerSpace(c, uid);
  const member = space && await membership(c, "space_member", uid, username);
  return member ? c.json(jsonMembership(member, "members")) : c.json({ error: "Space member not found" }, 404);
});

spaceRoutes.on(["PATCH", "DELETE"], "/:uid/members/:username", async (c) => {
  const { uid, username } = c.req.param();
  const space = await callerSpace(c, uid);
  const member = space && await membership(c, "space_member", uid, username);
  if (!space || !member) return c.json({ error: "Space member not found" }, 404);
  const caller = c.get("user");
  const updating = c.req.method === "PATCH";
  if (space.role !== "ADMIN" && (updating || caller.id !== member.user_id)) return c.json({ error: "Permission denied" }, 403);
  const data = updating ? await c.req.json<{ role?: Role; user?: string }>() : {};
  const role = updating ? parseRole(data.role) : null;
  if (updating && (!role || (data.user && data.user !== `users/${username}`))) return c.json({ error: "Invalid space member" }, 400);

  const statement = updating ? "UPDATE space_member SET role = ?" : "DELETE FROM space_member";
  const params = updating ? [role, space.id, member.user_id] : [space.id, member.user_id];
  const result = await c.env.DB.prepare(`${statement} WHERE space_id = ? AND user_id = ?
    AND (? OR EXISTS (SELECT 1 FROM space_member a WHERE a.space_id = space_member.space_id AND a.user_id = ? AND a.role = 'ADMIN'))
    AND (? = 'ADMIN' OR role != 'ADMIN' OR EXISTS (
      SELECT 1 FROM space_member other JOIN user u ON u.id = other.user_id
      WHERE other.space_id = space_member.space_id AND other.user_id != space_member.user_id AND other.role = 'ADMIN' AND u.row_status = 'NORMAL'
    ))`).bind(...params, Number(!updating && caller.id === member.user_id), caller.id, role).run();
  if (!result.meta.changes) return c.json({ error: "A space must keep an active administrator" }, 412);
  return c.json(role ? jsonMembership({ ...member, role }, "members") : {});
});

spaceRoutes.post("/:uid/invitations", async (c) => {
  const uid = c.req.param("uid");
  const space = await callerSpace(c, uid);
  if (!space) return c.json({ error: "Space not found" }, 404);
  if (space.role !== "ADMIN") return c.json({ error: "Space administrator required" }, 403);
  const data = await c.req.json<{ invitee?: string; role?: Role; name?: string }>();
  const username = /^users\/([^/]+)$/.exec(data.invitee ?? "")?.[1];
  const role = parseRole(data.role);
  if (!username || !role || (data.name && data.name !== `spaces/${uid}/invitations/${username}`)) {
    return c.json({ error: "Invalid space invitation" }, 400);
  }
  const db = c.env.DB;
  const target = await db.prepare("SELECT id, row_status FROM user WHERE username = ?").bind(username).first<{ id: number; row_status: string }>();
  if (!target) return c.json({ error: "User not found" }, 404);
  if (target.row_status !== "NORMAL") return c.json({ error: "Only active users can be invited" }, 412);
  const [insert] = await db.batch([
    db.prepare(`INSERT INTO space_invitation (space_id, user_id, role)
      SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ?)
      AND EXISTS (SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ? AND role = 'ADMIN')
      ON CONFLICT(space_id, user_id) DO NOTHING`).bind(space.id, target.id, role, space.id, target.id, space.id, c.get("user").id),
    db.prepare(`INSERT INTO inbox (sender_id, receiver_id, status, message) SELECT ?, ?, 'UNREAD', ?
      WHERE changes() = 1`).bind(c.get("user").id, target.id, JSON.stringify({ type: "SPACE_INVITATION", spaceInvitation: { spaceId: space.id } })),
  ]);
  if (!insert.meta.changes) return c.json({ error: "User is already a member or has a pending invitation" }, 409);
  return c.json(jsonMembership({ ...space, user_id: target.id, username, role }, "invitations"));
});

spaceRoutes.get("/:uid/invitations/:username", async (c) => {
  const { uid, username } = c.req.param();
  const caller = c.get("user");
  if (caller.username !== username && (await callerSpace(c, uid))?.role !== "ADMIN") return c.json({ error: "Invitation not found" }, 404);
  const invitation = await membership(c, "space_invitation", uid, username);
  return invitation ? c.json(jsonMembership(invitation, "invitations")) : c.json({ error: "Invitation not found" }, 404);
});

spaceRoutes.on(["POST", "DELETE"], "/:uid/invitations/:resource", async (c) => {
  const { uid, resource } = c.req.param();
  const caller = c.get("user");
  const action = c.req.method === "POST" ? /^(.+):(accept|decline)$/.exec(resource) : null;
  const username = action?.[1] ?? resource;
  const space = await c.env.DB.prepare("SELECT id FROM space WHERE uid = ?").bind(uid).first<{ id: number }>();
  if (!space) return c.json({ error: "Invitation not found" }, 404);
  if (c.req.method === "POST" && (!action || caller.username !== username)) return c.json({ error: "Invitation not found" }, 404);
  if (c.req.method === "DELETE" && (await callerSpace(c, uid))?.role !== "ADMIN") return c.json({ error: "Invitation not found" }, 404);
  const invitation = await membership(c, "space_invitation", uid, username);
  if (!invitation) return c.json({ error: "Invitation not found" }, 404);
  const accepting = action?.[2] === "accept";
  const db = c.env.DB;
  const statements = [db.prepare(`DELETE FROM space_invitation WHERE space_id = ? AND user_id = ?
    AND (? OR EXISTS (SELECT 1 FROM space_member WHERE space_id = ? AND user_id = ? AND role = 'ADMIN'))`)
    .bind(space.id, invitation.user_id, Number(Boolean(action)), space.id, caller.id)];
  if (accepting) {
    statements.push(db.prepare("INSERT INTO space_member (space_id, user_id, role) SELECT ?, ?, ? WHERE changes() = 1")
      .bind(space.id, invitation.user_id, invitation.role));
  }
  const notificationUpdate = accepting ? "UPDATE inbox SET status = 'ARCHIVED'" : "DELETE FROM inbox";
  statements.push(db.prepare(`${notificationUpdate} WHERE receiver_id = ? AND json_valid(message)
    AND json_extract(message, '$.spaceInvitation.spaceId') = ? AND changes() = 1`).bind(invitation.user_id, space.id));
  const [deleted] = await db.batch(statements);
  if (!deleted.meta.changes) return c.json({ error: "Invitation not found" }, 404);
  return c.json(accepting ? jsonMembership(invitation, "members") : {});
});
