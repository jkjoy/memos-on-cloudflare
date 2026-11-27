import { Code, createClient } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestTransport } from "@/api/transport";
import { AttachmentService } from "@/types/proto/api/attachment_service_pb";
import { AuthService } from "@/types/proto/api/auth_service_pb";
import { MemoService, Visibility } from "@/types/proto/api/memo_service_pb";
import type { AttachmentWithPublicUrl } from "@/utils/attachment";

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

  it("keeps the REST public URL on attachment messages at each response depth", async () => {
    const publicUrl = "https://media.example.com/photo.png";
    const attachment = { name: "attachments/photo", type: "image/png", publicUrl };
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => Response.json(attachment))
      .mockImplementationOnce(async () => Response.json({ memos: [{ name: "memos/note", publicUrl, attachments: [attachment] }] }))
      .mockImplementationOnce(async () => Response.json({ uploadId: "upload", attachment }));
    vi.stubGlobal("fetch", fetch);
    const transport = createRestTransport();
    const attachments = createClient(AttachmentService, transport);
    const memos = createClient(MemoService, transport);

    const direct: AttachmentWithPublicUrl = await attachments.getAttachment({ name: attachment.name });
    expect(direct.publicUrl).toBe(publicUrl);
    expect(Object.getOwnPropertyDescriptor(direct, "publicUrl")?.writable).toBe(false);
    const list = await memos.listMemos({});
    expect(list.memos[0]).not.toHaveProperty("publicUrl");
    expect(list.memos[0].attachments[0]).toHaveProperty("publicUrl", publicUrl);
    const upload = await attachments.uploadAttachment({ upload: { case: "uploadId", value: "upload" }, finishWrite: true });
    expect(upload.attachment).toHaveProperty("publicUrl", publicUrl);
  });
});
