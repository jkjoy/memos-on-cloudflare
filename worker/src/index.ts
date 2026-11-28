import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";
import { authRequired } from "./middleware/auth";
import { authRoutes } from "./routes/auth";
import { memoRoutes } from "./routes/memos";
import { userRoutes } from "./routes/users";
import { attachmentRoutes } from "./routes/attachments";
import { fileRoutes } from "./routes/files";
import { instanceRoutes } from "./routes/instance";
import { healthRoutes } from "./routes/health";
import { shortcutRoutes } from "./routes/shortcuts";
import { idpRoutes } from "./routes/idp";
import { aiRoutes } from "./routes/ai";
import { sseRoutes } from "./routes/sse";
import { exploreRssRoutes, rssRoutes } from "./routes/rss";
import { findUserById } from "./db/user";
import { formatUser } from "./routes/users";
import { listUserSpaceInvitations, spaceRoutes } from "./routes/spaces";

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", cors({ exposeHeaders: ["X-Memos-Runtime", "X-Memos-App-Version"] }));
app.use("/api/*", async (c, next) => {
  await next();
  if (c.req.path.startsWith("/api/v1/") || c.req.path === "/api/sse") return;
  c.header("Cache-Control", "no-store");
  const status = c.res.status;
  if (status < 400 || !c.res.headers.get("Content-Type")?.startsWith("application/json")) return;
  const failure = await c.res.clone().json<{ code?: number; message?: string; error?: string; details?: unknown[] }>();
  if (typeof failure.code === "number" && typeof failure.message === "string") return;
  const codes: Record<number, number> = { 400: 3, 401: 16, 403: 7, 404: 5, 405: 12, 409: 6, 412: 9, 413: 8, 429: 8, 501: 12, 503: 14 };
  c.res = new Response(JSON.stringify({
    ...failure,
    code: codes[status] ?? 13,
    message: failure.message ?? failure.error ?? c.res.statusText,
    details: failure.details ?? [],
  }), { status, headers: c.res.headers });
});
app.use("/api/instance/profile", async (c, next) => {
  await next();
  c.header("X-Memos-Runtime", "cloudflare");
});

function forward(c: Context<{ Bindings: Env }>, pathname: string) {
  const url = new URL(c.req.url);
  url.pathname = pathname;
  return app.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
}

app.get("/api/shares/:token/memo", (c) => forward(c, `/api/memos/shares/${encodeURIComponent(c.req.param("token"))}`));
app.post("/api/attachments:batchDelete", (c) => forward(c, "/api/attachments/batchDelete"));
app.post("/api/attachments:upload", (c) => forward(c, "/api/attachments/upload"));
app.post("/api/users:batchGet", (c) => forward(c, "/api/users/batchGet"));
app.post("/api/ai:transcribe", (c) => forward(c, "/api/ai/transcribe"));
app.get("/api/users/:username/spaceInvitations", authRequired, listUserSpaceInvitations);

app.route("/api/auth", authRoutes);
app.route("/api/memos", memoRoutes);
app.route("/api/users", userRoutes);
app.route("/api/attachments", attachmentRoutes);
app.route("/api/instance", instanceRoutes);
app.route("/api/identity-providers", idpRoutes);
app.route("/api/spaces", spaceRoutes);
app.route("/api/ai", aiRoutes);
app.route("/api/sse", sseRoutes);

app.route("/api/v1/auth", authRoutes);
app.get("/api/v1/user/me", authRequired, async (c) => {
  const currentUser = c.get("user");
  const user = await findUserById(c.env.DB, currentUser.id);
  if (!user) {
    return c.json({ error: "User not found" }, 404);
  }

  const formattedUser = formatUser(user, { includeEmail: true });
  return c.json({
    user: formattedUser,
    ...formattedUser,
  });
});
app.route("/api/v1/memos", memoRoutes);
app.route("/api/v1/users", userRoutes);
app.route("/api/v1/attachments", attachmentRoutes);
app.route("/api/v1/instance", instanceRoutes);
app.route("/api/v1/health", healthRoutes);
app.route("/api/v1/shortcuts", shortcutRoutes);
app.route("/api/v1/idps", idpRoutes);
app.route("/api/v1/ai", aiRoutes);
app.route("/api/v1/sse", sseRoutes);
app.route("/file", fileRoutes);
app.get("/u/:username", (c) => c.env.ASSETS.fetch(c.req.raw));
app.get("/u/:username/", (c) => c.env.ASSETS.fetch(c.req.raw));
app.route("/u", rssRoutes);
app.route("/explore", exploreRssRoutes);

app.notFound((c) => {
  return c.json({ code: 5, message: "Not Found", details: [] }, 404);
});

app.onError((err, c) => {
  if (err.message.includes("Public attachment revocation required")) {
    return c.json({ code: 10, message: "Public attachment publication changed concurrently. Retry the request.", details: [] }, 409);
  }
  if (err.message?.includes("Method Not Allowed")) {
    return c.json({ code: 12, message: "Method Not Allowed", details: [] }, 405);
  }
  if (err instanceof SyntaxError && err.message.includes("JSON")) {
    return c.json({ code: 3, message: "Invalid JSON", details: [] }, 400);
  }
  console.error(err);
  if (c.req.path.startsWith("/api/v1/")) {
    return c.json({ code: 2, message: err.message || "Internal Server Error", details: [] }, 500);
  }
  return c.json({ code: 13, message: "Internal Server Error", details: [] }, 500);
});

export default app;
