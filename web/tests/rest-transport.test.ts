import { Code, createClient } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestTransport } from "@/api/transport";
import { AttachmentService } from "@/types/proto/api/attachment_service_pb";
import { AuthService } from "@/types/proto/api/auth_service_pb";
import { MemoService, Visibility } from "@/types/proto/api/memo_service_pb";

afterEach(() => vi.unstubAllGlobals());

describe("official REST transport", () => {
  it("uses the resource path, field mask query and unwrapped body for an update", async () => {
    const fetch = vi.fn(async () => Response.json({ name: "memos/my-note", visibility: "PRIVATE" }));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(MemoService, createRestTransport());

    const memo = await client.updateMemo({
      memo: { name: "memos/my-note", visibility: Visibility.PRIVATE },
      updateMask: { paths: ["visibility", "create_time"] },
    });

    expect(fetch).toHaveBeenCalledWith(
      new URL("/api/memos/my-note?updateMask=visibility%2CcreateTime", window.location.origin),
      expect.objectContaining({ method: "PATCH", body: '{"name":"memos/my-note","visibility":"PRIVATE"}', credentials: "include" }),
    );
    expect(memo.visibility).toBe(Visibility.PRIVATE);
  });

  it("sends batch deletes to the annotated custom action", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(AttachmentService, createRestTransport());

    await client.batchDeleteAttachments({ names: ["attachments/one", "attachments/two"] });

    expect(fetch).toHaveBeenCalledWith(
      new URL("/api/attachments:batchDelete", window.location.origin),
      expect.objectContaining({ method: "POST", body: '{"names":["attachments/one","attachments/two"]}' }),
    );
  });

  it("keeps the official status code available to authentication interceptors", async () => {
    const fetch = vi.fn(async () => Response.json({ code: 16, message: "invalid session", details: [] }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const client = createClient(AuthService, createRestTransport());

    await expect(client.getCurrentUser({})).rejects.toMatchObject({ code: Code.Unauthenticated, rawMessage: "invalid session" });
    expect(fetch).toHaveBeenCalledWith(new URL("/api/auth/me", window.location.origin), expect.objectContaining({ method: "GET" }));
  });
});
