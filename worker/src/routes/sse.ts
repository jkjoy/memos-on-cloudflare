import { Hono } from "hono";
import type { Env, UserPayload } from "../types";
import { authOptional, authRequired } from "../middleware/auth";

type SSEApp = { Bindings: Env; Variables: { user: UserPayload } };

export const sseRoutes = new Hono<SSEApp>();

const pollIntervalMs = 5_000;
const heartbeatIntervalMs = 30_000;
// Each connection uses at most 49 revision reads so there is room for the
// authentication query on the D1 Free plan.
const pollsPerConnection = 48;
const memoChanged = 'data: {"type":"memo.changed"}\n\n';
const spaceChanged = 'data: {"type":"space.changed"}\n\n';

type Revision = { memo: number; space: number };

// Keep the legacy endpoint's authentication error format.
sseRoutes.use("/", async (c, next) => {
  const middleware = c.req.path.startsWith("/api/v1/") ? authRequired : authOptional;
  return middleware(c, next);
});

sseRoutes.get("/", async (c) => {
  const user = c.get("user");
  if (!user?.id || user.status !== "NORMAL") {
    return c.json({ error: "authentication required" }, 401);
  }

  const query = c.env.DB.prepare("SELECT memo, space FROM sse_revision WHERE id = 1");
  const initialRevision = await query.first<Revision>();
  if (!initialRevision) {
    throw new Error("SSE revision row is missing");
  }

  const encoder = new TextEncoder();
  let revision = initialRevision;
  let lastWriteAt = Date.now();
  let remainingPolls = pollsPerConnection;
  let cancelled = false;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
    },
    async pull(controller) {
      while (!cancelled && remainingPolls > 0) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        if (cancelled) return;
        remainingPolls--;

        const next = await query.first<Revision>();
        if (cancelled) return;
        if (!next) break;

        let frame = "";
        if (revision.memo !== next.memo) frame += memoChanged;
        if (revision.space !== next.space) frame += spaceChanged;
        revision = next;

        const now = Date.now();
        if (!frame && now - lastWriteAt >= heartbeatIntervalMs) frame = ": heartbeat\n\n";
        if (frame) {
          controller.enqueue(encoder.encode(frame));
          lastWriteAt = now;
          return;
        }
      }
      if (!cancelled) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
