import { getInstanceSetting } from "./db/setting";
import type { Env } from "./types";

interface EmailSettings {
  enabled: boolean;
  fromEmail: string;
  fromName: string;
  replyTo: string;
}

interface EmailContent {
  subject: string;
  text: string;
}

export function isEmailAddress(address: string) {
  return /^[^\s<>,;@\x00-\x1f\x7f]+@[^\s<>,;@\x00-\x1f\x7f]+$/.test(address);
}

export function normalizeEmailSettings(value: unknown): EmailSettings {
  const { enabled, fromEmail, fromName, replyTo } = (value ?? {}) as Partial<Record<keyof EmailSettings, unknown>>;
  return {
    enabled: enabled === true,
    fromEmail: typeof fromEmail === "string" ? fromEmail.trim() : "",
    fromName: typeof fromName === "string" ? fromName.trim() : "",
    replyTo: typeof replyTo === "string" ? replyTo.trim() : "",
  };
}

export function getEmailSettingsError(settings: EmailSettings, requireSender = settings.enabled) {
  if ((requireSender || settings.fromEmail) && !isEmailAddress(settings.fromEmail)) return "A valid sender email is required";
  if (settings.replyTo && !isEmailAddress(settings.replyTo)) return "Reply-to must be a valid email address";
  if (/[\x00-\x1f\x7f]/.test(settings.fromName)) return "Sender name cannot contain control characters";
}

export function sendEmail(binding: SendEmail, settings: EmailSettings, to: string, message: EmailContent) {
  return binding.send({
    from: settings.fromName ? { email: settings.fromEmail, name: settings.fromName } : settings.fromEmail,
    to,
    ...(settings.replyTo ? { replyTo: settings.replyTo } : {}),
    ...message,
  });
}

export async function sendNotificationEmails(env: Env, recipientIds: number[], message: EmailContent) {
  const binding = env.EMAIL;
  if (!binding || !recipientIds.length) return;

  const stored = await getInstanceSetting(env.DB, "NOTIFICATION");
  if (!stored) return;
  const settings = normalizeEmailSettings(JSON.parse(stored.value)?.email);
  if (!settings.enabled || getEmailSettingsError(settings)) return;

  const { results: recipients } = await env.DB.prepare(
    "SELECT email FROM user WHERE row_status = 'NORMAL' AND id IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(recipientIds)).all<{ email: string }>();
  const addresses = new Set(recipients
    .map((recipient) => recipient.email.trim())
    .filter(isEmailAddress));
  for (const address of addresses) {
    try {
      await sendEmail(binding, settings, address, message);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      console.warn("Could not send a Memos notification email", code ?? "");
    }
  }
}
