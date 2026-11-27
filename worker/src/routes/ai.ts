import { Hono } from "hono";
import type { Env, UserPayload } from "../types";
import { authRequired } from "../middleware/auth";
import * as settingDB from "../db/setting";

type AIApp = { Bindings: Env; Variables: { user: UserPayload } };

export const aiRoutes = new Hono<AIApp>();

aiRoutes.post("/transcribe", authRequired, async (c) => {
  const contentType = c.req.header("content-type") || "";

  if (!c.env.AI) {
    return c.json({ error: "AI binding not configured" }, 501);
  }

  let audioData: ArrayBuffer;
  let requestedLanguage = "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await c.req.formData();
    const file = formData.get("file") as File | null;
    if (!file) return c.json({ error: "No audio file provided" }, 400);
    audioData = await file.arrayBuffer();
    requestedLanguage = String(formData.get("language") || "");
  } else if (contentType.includes("application/json")) {
    const { audio } = await c.req.json<{ audio?: { content?: string; uri?: string } }>();
    if (typeof audio?.content !== "string" || !audio.content) {
      return c.json({ error: "Inline audio content is required" }, 400);
    }
    const maxBytes = 25 * 1024 * 1024;
    if (audio.content.length > Math.ceil(maxBytes / 3) * 4) {
      return c.json({ error: "Audio exceeds 25 MiB" }, 413);
    }
    try {
      const decoded = atob(audio.content.replace(/-/g, "+").replace(/_/g, "/"));
      audioData = Uint8Array.from(decoded, (character) => character.charCodeAt(0)).buffer;
    } catch {
      return c.json({ error: "Invalid audio content" }, 400);
    }
    if (audioData.byteLength > maxBytes) return c.json({ error: "Audio exceeds 25 MiB" }, 413);
  } else {
    return c.json({ error: "Expected JSON or multipart/form-data" }, 400);
  }

  // Get AI settings for model/language config
  let model = "@cf/openai/whisper";
  let language = requestedLanguage;
  const aiSettingRow = await settingDB.getInstanceSetting(c.env.DB, "AI");
  if (aiSettingRow) {
    try {
      const parsed = JSON.parse(aiSettingRow.value);
      if (parsed.transcription?.model) model = parsed.transcription.model;
      if (!language && parsed.transcription?.language) language = parsed.transcription.language;
    } catch {}
  }

  const payload: Record<string, unknown> = {
    audio: [...new Uint8Array(audioData)],
  };
  if (language) {
    payload.language = language;
  }

  const result = await c.env.AI.run(model as any, payload as any);

  return c.json({ text: (result as any).text || "" });
});
