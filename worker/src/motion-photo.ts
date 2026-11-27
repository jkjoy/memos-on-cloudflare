const HEADER_LIMIT = 256 * 1024;
const MOTION_MARKER = /(?:Camera:MotionPhoto|MicroVideo)["'=\s>:]+1\b/i;
const VIDEO_LENGTH = /(?:Camera:MicroVideoOffset|Item:Length)["'=\s>:]+(\d+)/gi;
const PRESENTATION_TIMESTAMP = /Camera:MotionPhotoPresentationTimestampUs["'=\s>:]+(-?\d+)/i;

function isMp4At(bytes: Uint8Array, offset: number) {
  if (offset + 12 > bytes.length || bytes[offset + 4] !== 102 || bytes[offset + 5] !== 116
    || bytes[offset + 6] !== 121 || bytes[offset + 7] !== 112) return false;
  const size = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
  return size === 1 || size >= 8;
}

export async function detectAndroidMotionPhoto(bucket: R2Bucket, key: string, size: number) {
  if (size < 16) return undefined;
  const header = await bucket.get(key, { range: { offset: 0, length: Math.min(HEADER_LIMIT, size) } });
  if (!header) return undefined;
  const headerBytes = new Uint8Array(await header.arrayBuffer());
  const text = new TextDecoder().decode(headerBytes);
  if (headerBytes[0] !== 255 || headerBytes[1] !== 216 || !MOTION_MARKER.test(text)) return undefined;
  const presentationTimestampUs = PRESENTATION_TIMESTAMP.exec(text)?.[1] ?? "0";

  for (const [, length] of text.matchAll(VIDEO_LENGTH)) {
    const offset = size - Number(length);
    if (offset < 2 || offset + 12 > size) continue;
    const candidate = await bucket.get(key, { range: { offset, length: 12 } });
    if (candidate && isMp4At(new Uint8Array(await candidate.arrayBuffer()), 0)) return { videoStart: offset, presentationTimestampUs };
  }

  const object = await bucket.get(key);
  if (!object) return undefined;
  const reader = object.body.getReader();
  let offset = 0;
  let overlap = new Uint8Array(0);
  let videoStart: number | undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const bytes = new Uint8Array(overlap.length + value.length);
      bytes.set(overlap);
      bytes.set(value, overlap.length);
      for (let index = 0; index + 12 <= bytes.length; index++) {
        if (isMp4At(bytes, index)) videoStart = offset - overlap.length + index;
      }
      offset += value.length;
      overlap = bytes.slice(-11);
    }
  } finally {
    reader.releaseLock();
  }
  return videoStart === undefined ? undefined : { videoStart, presentationTimestampUs };
}
