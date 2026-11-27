import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env, UserPayload } from "../types";
import { authRequired } from "../middleware/auth";
import * as settingDB from "../db/setting";
import { buildMemoFilterWhere, MemoFilterError } from "../filter/memo-filter";

type ShortcutApp = { Bindings: Env; Variables: { user: UserPayload } };

export const shortcutRoutes = new Hono<ShortcutApp>();
export const memoViewRoutes = new Hono<ShortcutApp>();

type MemoViewIcon = { emoji: string } | { lucide: string };

interface ShortcutRecord {
  id: string;
  name: string;
  title: string;
  filter: string;
  icon?: MemoViewIcon;
}

function createShortcutId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

function getShortcutIdFromName(name: unknown): string | undefined {
  if (typeof name !== "string") {
    return undefined;
  }
  const parts = name.split("/");
  const index = parts.lastIndexOf("shortcuts");
  return index >= 0 ? parts[index + 1] || undefined : undefined;
}

function buildShortcutName(username: string, id: string): string {
  return `users/${username}/shortcuts/${id}`;
}

function parseIcon(value: unknown): MemoViewIcon | undefined {
  if (!value || typeof value !== "object") return undefined;
  if ("emoji" in value && typeof value.emoji === "string" && value.emoji.trim()) return { emoji: value.emoji.trim() };
  if ("lucide" in value && typeof value.lucide === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.lucide)) {
    return { lucide: value.lucide };
  }
  return undefined;
}

function normalizeShortcut(value: unknown, user: UserPayload): ShortcutRecord | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const id = getShortcutIdFromName(raw.name) || (typeof raw.id === "string" ? raw.id : undefined);
  if (!id) {
    return undefined;
  }
  return {
    id,
    name: buildShortcutName(user.username, id),
    title: typeof raw.title === "string" ? raw.title : "",
    filter: typeof raw.filter === "string" ? raw.filter : "",
    icon: parseIcon(raw.icon),
  };
}

async function loadShortcuts(db: D1Database, user: UserPayload): Promise<ShortcutRecord[]> {
  const setting = await settingDB.getUserSetting(db, user.id, "shortcuts");
  if (!setting) {
    return [];
  }

  try {
    const parsed = JSON.parse(setting.value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.flatMap((item) => {
      const shortcut = normalizeShortcut(item, user);
      return shortcut ? [shortcut] : [];
    });
  } catch {
    return [];
  }
}

async function saveShortcuts(db: D1Database, user: UserPayload, shortcuts: ShortcutRecord[]) {
  await settingDB.setUserSetting(
    db,
    user.id,
    "shortcuts",
    JSON.stringify(
      shortcuts.map((shortcut) => ({
        id: shortcut.id,
        name: buildShortcutName(user.username, shortcut.id),
        title: shortcut.title,
        filter: shortcut.filter,
        icon: shortcut.icon,
      })),
    ),
  );
}

async function validateShortcutFilter(db: D1Database, filter: string): Promise<string | undefined> {
  try {
    await buildMemoFilterWhere(db, filter);
    return undefined;
  } catch (error) {
    return error instanceof MemoFilterError ? error.message : "Invalid shortcut filter";
  }
}

shortcutRoutes.get("/", authRequired, async (c) => {
  const user = c.get("user");
  const shortcuts = await loadShortcuts(c.env.DB, user);
  return c.json({ shortcuts });
});

shortcutRoutes.post("/", authRequired, async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const filter = typeof body.filter === "string" ? body.filter.trim() : "";

  if (!title || !filter) {
    return c.json({ error: "Title and filter are required" }, 400);
  }
  const validationError = await validateShortcutFilter(c.env.DB, filter);
  if (validationError) {
    return c.json({ error: validationError }, 400);
  }

  const shortcuts = await loadShortcuts(c.env.DB, user);
  const id = createShortcutId();

  const newShortcut = {
    id,
    name: buildShortcutName(user.username, id),
    title,
    filter,
  };
  shortcuts.push(newShortcut);

  await saveShortcuts(c.env.DB, user, shortcuts);
  return c.json(newShortcut, 201);
});

shortcutRoutes.patch("/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const body = await c.req.json();

  const shortcuts = await loadShortcuts(c.env.DB, user);

  const idx = shortcuts.findIndex((s) => s.id === id || getShortcutIdFromName(s.name) === id);
  if (idx === -1) return c.json({ error: "Not found" }, 404);

  const title = body.title !== undefined ? String(body.title).trim() : shortcuts[idx].title;
  const filter = body.filter !== undefined ? String(body.filter).trim() : shortcuts[idx].filter;
  if (!title || !filter) {
    return c.json({ error: "Title and filter are required" }, 400);
  }
  const validationError = await validateShortcutFilter(c.env.DB, filter);
  if (validationError) {
    return c.json({ error: validationError }, 400);
  }

  shortcuts[idx] = {
    ...shortcuts[idx],
    title,
    filter,
  };
  await saveShortcuts(c.env.DB, user, shortcuts);
  return c.json(shortcuts[idx]);
});

shortcutRoutes.delete("/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");

  const shortcuts = await loadShortcuts(c.env.DB, user);

  const filtered = shortcuts.filter((s) => s.id !== id && getShortcutIdFromName(s.name) !== id);
  if (filtered.length === shortcuts.length) {
    return c.json({ error: "Not found" }, 404);
  }
  await saveShortcuts(c.env.DB, user, filtered);
  return c.json({});
});

function formatMemoView(user: UserPayload, view: ShortcutRecord) {
  const { id, title, filter, icon } = view;
  return { name: `users/${user.username}/views/${id}`, title, filter, icon };
}

const requireViewOwner = createMiddleware<ShortcutApp>(async (c, next) => {
  if (c.req.param("username") !== c.get("user").username) return c.json({ error: "Permission denied" }, 403);
  await next();
});

memoViewRoutes.get("/:username/views", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const views = await loadShortcuts(c.env.DB, user);
  return c.json({ memoViews: views.map((view) => formatMemoView(user, view)) });
});

memoViewRoutes.get("/:username/views/:id", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const views = await loadShortcuts(c.env.DB, user);
  const view = views.find((view) => view.id === c.req.param("id"));
  if (!view) return c.json({ error: "Memo view not found" }, 404);
  return c.json(formatMemoView(user, view));
});

memoViewRoutes.post("/:username/views", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ title?: string; filter?: string; icon?: unknown }>();
  const title = body.title?.trim() ?? "";
  const filter = body.filter?.trim() ?? "";
  const icon = parseIcon(body.icon);
  if (!title || !filter) return c.json({ error: "Title and filter are required" }, 400);
  if (body.icon && !icon) return c.json({ error: "Invalid memo view icon" }, 400);
  const error = await validateShortcutFilter(c.env.DB, filter);
  if (error) return c.json({ error }, 400);
  const id = crypto.randomUUID();
  const view = { id, name: buildShortcutName(user.username, id), title, filter, icon };
  if (c.req.query("validateOnly") !== "true") {
    const views = await loadShortcuts(c.env.DB, user);
    await saveShortcuts(c.env.DB, user, [...views, view]);
  }
  return c.json(formatMemoView(user, view));
});

memoViewRoutes.patch("/:username/views/:id", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ title?: string; filter?: string; icon?: unknown }>();
  const views = await loadShortcuts(c.env.DB, user);
  const view = views.find((view) => view.id === c.req.param("id"));
  if (!view) return c.json({ error: "Memo view not found" }, 404);
  const mask = c.req.query("updateMask")?.split(",") ?? Object.keys(body).filter((key) => key !== "name");
  for (const field of mask) {
    if (field === "title") {
      if (!body.title?.trim()) return c.json({ error: "Title is required" }, 400);
      view.title = body.title.trim();
    } else if (field === "filter") {
      if (!body.filter?.trim()) return c.json({ error: "Filter is required" }, 400);
      const error = await validateShortcutFilter(c.env.DB, body.filter);
      if (error) return c.json({ error }, 400);
      view.filter = body.filter.trim();
    } else if (field === "icon") {
      const icon = parseIcon(body.icon);
      if (body.icon && !icon) return c.json({ error: "Invalid memo view icon" }, 400);
      view.icon = icon;
    } else {
      return c.json({ error: `Unsupported memo view field: ${field}` }, 400);
    }
  }
  await saveShortcuts(c.env.DB, user, views);
  return c.json(formatMemoView(user, view));
});

memoViewRoutes.delete("/:username/views/:id", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const views = await loadShortcuts(c.env.DB, user);
  const remaining = views.filter((view) => view.id !== c.req.param("id"));
  if (remaining.length === views.length) return c.json({ error: "Memo view not found" }, 404);
  await saveShortcuts(c.env.DB, user, remaining);
  return c.json({});
});

memoViewRoutes.post("/:username/views:reorder", authRequired, requireViewOwner, async (c) => {
  const user = c.get("user");
  const { names = [] } = await c.req.json<{ names?: string[] }>();
  const views = await loadShortcuts(c.env.DB, user);
  const viewsByName = new Map(views.map((view) => [formatMemoView(user, view).name, view]));
  if (names.length !== views.length || new Set(names).size !== views.length || names.some((name) => !viewsByName.has(name))) {
    return c.json({ error: "Memo view order must contain every view exactly once" }, 400);
  }
  const reordered = names.map((name) => viewsByName.get(name)!);
  await saveShortcuts(c.env.DB, user, reordered);
  return c.json({ memoViews: reordered.map((view) => formatMemoView(user, view)) });
});
