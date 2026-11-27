import { connect } from "cloudflare:sockets";

export interface EmailSettings {
  apiKey?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUsername?: string;
  smtpPassword?: string;
  useTls?: boolean;
  useSsl?: boolean;
  fromEmail?: string;
  fromName?: string;
  replyTo?: string;
}

export function sameSMTPConnection(left: EmailSettings, right: EmailSettings) {
  return left.smtpHost?.trim() === right.smtpHost?.trim() && left.smtpPort === right.smtpPort
    && (left.smtpUsername?.trim() || "") === (right.smtpUsername?.trim() || "")
    && Boolean(left.useTls) === Boolean(right.useTls) && Boolean(left.useSsl) === Boolean(right.useSsl);
}

export function isEmailAddress(address: string) {
  return /^[^\s<>,;@\x00-\x1f]+@[^\s<>,;@\x00-\x1f]+$/.test(address);
}

function toBase64(value: string) {
  return btoa(Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join(""));
}

export async function sendSmtpTest(settings: EmailSettings, to: string) {
  const host = settings.smtpHost?.trim();
  const port = settings.smtpPort;
  const from = settings.fromEmail?.trim();
  const replyTo = settings.replyTo?.trim();
  const validPort = (port === 465 && settings.useSsl && !settings.useTls)
    || (port === 587 && settings.useTls && !settings.useSsl);
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || !validPort) {
    throw new TypeError("SMTP requires implicit TLS on port 465 or STARTTLS on port 587");
  }
  if (!from || !isEmailAddress(from) || !isEmailAddress(to) || (replyTo && !isEmailAddress(replyTo))) {
    throw new TypeError("Invalid sender, reply-to, or recipient email address");
  }
  if (Boolean(settings.smtpUsername?.trim()) !== Boolean(settings.smtpPassword)) {
    throw new TypeError("SMTP username and password must be provided together");
  }

  let socket = connect({ hostname: host, port }, { secureTransport: settings.useSsl ? "on" : "starttls", allowHalfOpen: false });
  let reader = socket.readable.getReader();
  let writer = socket.writable.getWriter();
  let buffer = "";
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const timeout = setTimeout(() => { void socket.close().catch(() => {}); }, 15000);
  const expect = async (codes: number[]) => {
    const lines: string[] = [];
    for (;;) {
      const lineEnd = buffer.indexOf("\r\n");
      if (lineEnd < 0) {
        const result = await reader.read();
        if (result.done) throw new Error("SMTP connection closed");
        buffer += decoder.decode(result.value, { stream: true });
        if (buffer.length > 16384) throw new Error("Invalid SMTP response");
        continue;
      }
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 2);
      const match = /^(\d{3})([ -]|$)/.exec(line);
      if (!match || lines.length >= 100) throw new Error("Invalid SMTP response");
      const code = Number(match[1]);
      if (!codes.includes(code)) throw new Error(`SMTP server returned ${code}`);
      lines.push(line.slice(4));
      if (match[2] !== "-") return lines;
    }
  };
  const command = async (value: string, ...codes: number[]) => {
    await writer.write(encoder.encode(value + "\r\n"));
    return expect(codes);
  };
  try {
    await socket.opened;
    await expect([220]);
    let extensions = await command("EHLO memos.local", 250);
    if (settings.useTls) {
      if (!extensions.some((extension) => /^STARTTLS\s*$/i.test(extension))) throw new Error("SMTP server does not advertise STARTTLS");
      await command("STARTTLS", 220);
      reader.releaseLock();
      writer.releaseLock();
      socket = socket.startTls({ expectedServerHostname: host });
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
      buffer = "";
      await socket.opened;
      extensions = await command("EHLO memos.local", 250);
    }
    if (settings.smtpUsername && settings.smtpPassword) {
      const authMethods = extensions.filter((extension) => /^AUTH(?:\s|=)/i.test(extension))
        .flatMap((extension) => extension.toUpperCase().slice(5).trim().split(/\s+/));
      if (authMethods.includes("PLAIN")) {
        await command(`AUTH PLAIN ${toBase64(`\0${settings.smtpUsername.trim()}\0${settings.smtpPassword}`)}`, 235);
      } else if (authMethods.includes("LOGIN")) {
        await command("AUTH LOGIN", 334);
        await command(toBase64(settings.smtpUsername.trim()), 334);
        await command(toBase64(settings.smtpPassword), 235);
      } else {
        throw new Error("SMTP server does not support PLAIN or LOGIN authentication");
      }
    }
    await command(`MAIL FROM:<${from}>`, 250);
    await command(`RCPT TO:<${to}>`, 250, 251);
    await command("DATA", 354);
    await command([
      `From: ${settings.fromName ? `=?UTF-8?B?${toBase64(settings.fromName)}?= ` : ""}<${from}>`,
      `To: <${to}>`,
      ...(replyTo ? [`Reply-To: <${replyTo}>`] : []),
      "Subject: Test email from Memos",
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "This is a test email from your Memos instance.",
      ".",
    ].join("\r\n"), 250);
    await command("QUIT", 221).catch(() => {});
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
    writer.releaseLock();
    await socket.close().catch(() => {});
  }
}
