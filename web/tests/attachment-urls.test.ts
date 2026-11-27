import { describe, expect, it, vi } from "vitest";
import type { Attachment } from "@/types/proto/api/attachment_service_pb";
import {
  type AttachmentWithPublicUrl,
  fetchAttachmentFile,
  getAttachmentMotionClipUrl,
  getAttachmentThumbnailUrl,
  getAttachmentUrl,
} from "@/utils/attachment";

const origin = window.location.origin;

const baseAttachment = {
  name: "attachments/test-uid",
  filename: "photo.png",
  type: "image/png",
} as Attachment;

describe("Cloudflare public attachment URLs", () => {
  const publicUrl = "https://media.example.com/public/photo.png";
  const managedUrl = `${origin}/file/attachments/test-uid/photo.png`;
  const publicImage: AttachmentWithPublicUrl = { ...baseAttachment, publicUrl };

  it("uses the public image for the source and thumbnail and keeps the motion clip on the instance", () => {
    expect(getAttachmentUrl(publicImage)).toBe(publicUrl);
    expect(getAttachmentThumbnailUrl(publicImage)).toBe(publicUrl);
    expect(getAttachmentMotionClipUrl(publicImage)).toBe(`${managedUrl}?motion=true`);
  });

  it.each(["audio/mpeg", "video/mp4"])("uses the public %s original", (type) => {
    const attachment = { ...publicImage, type };
    expect(getAttachmentUrl(attachment)).toBe(publicUrl);
    expect(getAttachmentThumbnailUrl(attachment)).toBe(`${managedUrl}?thumbnail=true`);
  });

  it.each(["image/svg+xml", "text/html", "application/pdf"])("uses the managed URL for %s", (type) => {
    const attachment = { ...publicImage, type };
    expect(getAttachmentUrl(attachment)).toBe(managedUrl);
    expect(getAttachmentThumbnailUrl(attachment)).toBe(`${managedUrl}?thumbnail=true`);
  });

  it.each([
    "/relative.png",
    "http://media.example.com/photo.png",
    "https://user:password@media.example.com/photo.png",
  ])("requires a credential-free HTTPS URL for %s", (unexpectedUrl) => {
    const attachment = { ...publicImage, publicUrl: unexpectedUrl };
    expect(getAttachmentUrl(attachment)).toBe(managedUrl);
    expect(getAttachmentThumbnailUrl(attachment)).toBe(`${managedUrl}?thumbnail=true`);
  });

  it("reads the managed original on the instance for JavaScript consumers", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("attachment"));
    try {
      const response = await fetchAttachmentFile(publicImage);
      expect(await response.text()).toBe("attachment");
      expect(fetch).toHaveBeenCalledWith(managedUrl, expect.objectContaining({ credentials: "same-origin" }));
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("attachment filename URL paths", () => {
  const builders = [
    { name: "download", build: getAttachmentUrl, query: [] },
    { name: "thumbnail", build: getAttachmentThumbnailUrl, query: [["thumbnail", "true"]] },
    { name: "motion clip", build: getAttachmentMotionClipUrl, query: [["motion", "true"]] },
  ];

  for (const { name, build, query } of builders) {
    it.each(["100% complete.txt", "ảnh#1?.png", "literal%20name.txt"])(`keeps %s as a filename in the ${name} URL`, (filename) => {
      const url = new URL(build({ ...baseAttachment, filename } as Attachment));

      expect(decodeURIComponent(url.pathname.split("/").at(-1)!)).toBe(filename);
      expect(url.hash).toBe("");
      expect([...url.searchParams.entries()]).toEqual(query);
    });
  }
});

// Regression tests for #6128: share-mode thumbnails/motion clips must keep the share token on externalLink.
describe("attachment URL builders in share mode", () => {
  it("appends thumbnail=true to an externalLink that carries a share token", () => {
    const attachment = {
      ...baseAttachment,
      externalLink: `${origin}/file/attachments/test-uid/photo.png?share_token=abc123`,
    } as Attachment;

    const url = new URL(getAttachmentThumbnailUrl(attachment));
    expect(url.searchParams.get("thumbnail")).toBe("true");
    expect(url.searchParams.get("share_token")).toBe("abc123");
  });

  it("appends motion=true to an externalLink that carries a share token", () => {
    const attachment = {
      ...baseAttachment,
      externalLink: `${origin}/file/attachments/test-uid/photo.png?share_token=abc123`,
    } as Attachment;

    const url = new URL(getAttachmentMotionClipUrl(attachment));
    expect(url.searchParams.get("motion")).toBe("true");
    expect(url.searchParams.get("share_token")).toBe("abc123");
  });

  it("keeps the server thumbnail URL when externalLink has no share token", () => {
    const attachment = {
      ...baseAttachment,
      externalLink: "https://cdn.example.com/photo.png?version=xyz",
    } as Attachment;

    expect(getAttachmentThumbnailUrl(attachment)).toBe(`${origin}/file/attachments/test-uid/photo.png?thumbnail=true`);
  });

  it("keeps the server thumbnail URL when no externalLink is set", () => {
    expect(getAttachmentThumbnailUrl(baseAttachment)).toBe(`${origin}/file/attachments/test-uid/photo.png?thumbnail=true`);
  });

  it("leaves getAttachmentUrl returning the externalLink verbatim", () => {
    const attachment = {
      ...baseAttachment,
      externalLink: `${origin}/file/attachments/test-uid/photo.png?share_token=abc123`,
    } as Attachment;

    expect(getAttachmentUrl(attachment)).toBe(attachment.externalLink);
  });
});
