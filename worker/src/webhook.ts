import * as webhookDB from "./db/webhook";
import type { UserPayload } from "./types";

export type MemoWebhookEventType = "memo.created" | "memo.updated" | "memo.deleted";

interface MemoWebhookActor {
  id: number;
  username: string;
  role?: string;
}

interface DeliverMemoWebhookEventOptions {
  db: D1Database;
  creatorId: number;
  eventType: MemoWebhookEventType;
  memo: unknown;
  actor?: MemoWebhookActor;
}

const MAX_WEBHOOK_URL_LENGTH = 2048;
const WEBHOOK_TIMEOUT_MS = 10_000;

function isBlockedWebhookHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") {
    return true;
  }
  if (host === "::1" || (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")))) {
    return true;
  }

  const ipv4Parts = host.split(".");
  if (ipv4Parts.length !== 4) {
    return false;
  }

  const octets = ipv4Parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }

  const [first, second] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

export function normalizeWebhookUrl(rawUrl: string | undefined): string | undefined {
  const trimmedUrl = rawUrl?.trim();
  if (!trimmedUrl || trimmedUrl.length > MAX_WEBHOOK_URL_LENGTH) {
    return undefined;
  }

  try {
    const url = new URL(trimmedUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || isBlockedWebhookHostname(url.hostname)) {
      return undefined;
    }
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

export function getWebhookUrlValidationError(rawUrl: string | undefined): string | undefined {
  if (!rawUrl?.trim()) {
    return "url is required";
  }
  if (!normalizeWebhookUrl(rawUrl)) {
    return "url must be a valid public HTTP or HTTPS URL";
  }
  return undefined;
}

function signingKey(secret: string): Uint8Array<ArrayBuffer> {
  if (secret.startsWith("whsec_")) return Uint8Array.from(atob(secret.slice(6)), (character) => character.charCodeAt(0));
  return new Uint8Array(new TextEncoder().encode(secret));
}

export function getWebhookSecretValidationError(secret: string): string | undefined {
  if (/[^\x20-\x7e]/.test(secret)) return "Signing secret contains invalid characters";
  try {
    if (secret && !signingKey(secret).length) return "Signing secret must contain a key";
  } catch {
    return "Signing secret has a whsec_ prefix and must contain a base64 key";
  }
}

export function generateWebhookSigningSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${btoa(String.fromCharCode(...bytes))}`;
}

function getActorPayload(actor: MemoWebhookActor | undefined) {
  if (!actor) {
    return undefined;
  }
  return {
    id: actor.id,
    name: `users/${actor.username}`,
    username: actor.username,
    role: actor.role,
  };
}

function buildMemoWebhookPayload(eventType: MemoWebhookEventType, memo: unknown, actor?: MemoWebhookActor) {
  return {
    type: eventType,
    createdAt: new Date().toISOString(),
    actor: getActorPayload(actor),
    memo,
  };
}

async function postWebhook(webhook: webhookDB.WebhookRow, payload: unknown) {
  const url = normalizeWebhookUrl(webhook.url);
  if (!url) {
    console.warn(`Skipping webhook ${webhook.id}: invalid URL`);
    return;
  }

  const deliveryId = crypto.randomUUID();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

  try {
    const body = JSON.stringify(payload);
    const headers = new Headers({
      "content-type": "application/json",
      "user-agent": "cfmemos-webhook/1.0",
      "x-memos-event": (payload as { type?: string }).type || "",
      "x-memos-delivery": deliveryId,
      "x-memos-webhook-id": String(webhook.id),
    });
    if (webhook.signing_secret) {
      const messageId = `msg_${deliveryId}`;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const algorithm = { name: "HMAC", hash: "SHA-256" };
      const key = await crypto.subtle.importKey("raw", signingKey(webhook.signing_secret), algorithm, false, ["sign"]);
      const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${messageId}.${timestamp}.${body}`));
      headers.set("webhook-id", messageId);
      headers.set("webhook-timestamp", timestamp);
      headers.set("webhook-signature", `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`);
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: controller.signal,
    });

    if (!response.ok) {
      console.warn(`Webhook ${webhook.id} delivery ${deliveryId} failed with status ${response.status}`);
    }
  } catch (error) {
    console.warn(`Webhook ${webhook.id} delivery ${deliveryId} failed`, error);
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function deliverMemoWebhookEvent(options: DeliverMemoWebhookEventOptions): Promise<void> {
  const webhooks = await webhookDB.listWebhooksByCreatorId(options.db, options.creatorId);
  if (webhooks.length === 0) {
    return;
  }

  const payload = buildMemoWebhookPayload(options.eventType, options.memo, options.actor);
  await Promise.all(webhooks.map((webhook) => postWebhook(webhook, payload)));
}

export function getWebhookActor(user: UserPayload): MemoWebhookActor {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
  };
}
