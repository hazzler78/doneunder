import { OUTREACH_LIMITS, normalizeOutreachEmail } from "@/lib/outreach-mail";

/** one.com help center: incoming IMAP is imap.one.com, port 993, SSL. MX stays on one.com. */
export const ONECOM_IMAP_HOST = "imap.one.com";
export const ONECOM_IMAP_PORT = 993;
export const INBOX_FETCH_LIMIT = 50;
/** Long enough for a serverless cold start plus the TLS handshake to imap.one.com. */
export const INBOX_TIMEOUT_MS = 18_000;
export const INBOX_SOURCE_MAX_BYTES = 48 * 1024;
export const INBOX_BODY_MAX_CHARS = 50_000;
export const INBOX_API_TEXT_MAX_CHARS = 8_000;

export const IMAP_NOT_CONFIGURED =
  "Set ONECOM_IMAP_USER and ONECOM_IMAP_PASSWORD to read hello@doneunder.ai. The mailbox stays on one.com.";
export const INBOX_MIGRATION_HINT =
  "Apply supabase/migrations/028_inbox_cache.sql in the Supabase SQL editor, then reload.";

export type StoredInboxMessage = {
  uidValidity: number;
  imapUid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  snippet: string;
  bodyText: string;
  receivedAt: string | null;
  unread: boolean;
};

export type RemoteInboxMessage = Omit<StoredInboxMessage, "bodyText" | "snippet"> & {
  text: string;
};

export function htmlToPlainText(html: string): string {
  let source = html.replace(/\0/g, "").replace(/\r\n/g, "\n");
  source = source.replace(/<!--[\s\S]*?-->/g, "");
  source = source.replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, "");
  source = source.replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, "");
  source = source.replace(/<iframe\b[^>]*>[\s\S]*?(?:<\/iframe>|$)/gi, "");
  source = source.replace(/<object\b[^>]*>[\s\S]*?(?:<\/object>|$)/gi, "");
  source = source.replace(/<embed\b[^>]*\/?>/gi, "");
  source = source.replace(/<img\b[^>]*\/?>/gi, "");
  source = source.replace(/<br\s*\/?>/gi, "\n");
  source = source.replace(/<\/(p|div|tr|h\d|li|blockquote)>/gi, "\n");
  source = source.replace(/<[^>]+>/g, "");
  source = decodeHtmlEntities(source);
  return source.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (match, digits: string) => {
      const code = Number(digits);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function inboxSnippet(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

export function clipInboxBody(text: string, max = INBOX_BODY_MAX_CHARS): string {
  const clean = text.replace(/\0/g, "").trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}

export function normalizeMessageId(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^<|>$/g, "").trim().toLowerCase();
}

export function messageIdTokens(value: string | null | undefined): string[] {
  if (!value) return [];
  const tokens = value.match(/<[^>]+>|[^<>\s,]+/g) ?? [];
  const ids: string[] = [];
  for (const token of tokens) {
    const id = normalizeMessageId(token);
    if (id.includes("@")) ids.push(id);
  }
  return ids;
}

export function isUnread(flags: Iterable<string>): boolean {
  for (const flag of flags) {
    if (flag.replace(/\\/g, "").toLowerCase() === "seen") return false;
  }
  return true;
}

export function replySubject(subject: string): string {
  const trimmed = subject.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  const next = /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
  return next.slice(0, OUTREACH_LIMITS.subject);
}

export function quoteReplyBody(input: {
  fromName: string | null;
  fromEmail: string;
  receivedAt: string | null;
  text: string;
}): string {
  const who = input.fromName?.trim()
    ? `${input.fromName.trim()} <${input.fromEmail}>`
    : input.fromEmail;
  const when = input.receivedAt
    ? new Date(input.receivedAt).toLocaleString("en-GB", { timeZone: "Europe/Berlin", hour12: false })
    : "an earlier date";
  const quoted = clipInboxBody(input.text, 6_000)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const body = `\n\nOn ${when}, ${who} wrote:\n${quoted}`;
  return body.slice(0, OUTREACH_LIMITS.body);
}

export function joinReferences(references: string | null, messageId: string | null): string | null {
  const parts = [...messageIdTokens(references)];
  const current = normalizeMessageId(messageId);
  if (current && !parts.includes(current)) parts.push(current);
  if (parts.length === 0) return null;
  return parts.map((id) => `<${id}>`).join(" ");
}

export type OutreachLinkRow = {
  id: string;
  toEmail: string;
  subject: string;
  status: string;
  rfcMessageId: string | null;
};

export type InboxLinkRow = {
  uid: number;
  fromEmail: string;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
};

export type MailLink = {
  outreachId: string;
  uid: number;
  reason: "message-id" | "address";
};

/** Link a hello@ reply to the outreach row it answers, by Message-ID when we have one, otherwise by address. */
export function linkOutreachReplies(outreach: OutreachLinkRow[], inbox: InboxLinkRow[]): MailLink[] {
  const sent = outreach.filter((row) => row.status === "sent");
  const byMessageId = new Map<string, OutreachLinkRow[]>();
  for (const row of sent) {
    const id = normalizeMessageId(row.rfcMessageId);
    if (!id) continue;
    const list = byMessageId.get(id) ?? [];
    list.push(row);
    byMessageId.set(id, list);
  }

  const links: MailLink[] = [];
  const seen = new Set<string>();
  const add = (outreachId: string, uid: number, reason: MailLink["reason"]) => {
    const key = `${outreachId}:${uid}:${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ outreachId, uid, reason });
  };

  for (const message of inbox) {
    const ids = [...messageIdTokens(message.inReplyTo), ...messageIdTokens(message.references)];
    let matchedId = false;
    for (const id of ids) {
      for (const row of byMessageId.get(id) ?? []) {
        add(row.id, message.uid, "message-id");
        matchedId = true;
      }
    }
    if (matchedId) continue;
    const from = normalizeOutreachEmail(message.fromEmail);
    for (const row of sent) {
      if (normalizeOutreachEmail(row.toEmail) === from) add(row.id, message.uid, "address");
    }
  }
  return links;
}

export function filterMessagesSince<T extends { receivedAt: string | null }>(
  messages: T[],
  since: string | null,
): { ok: true; messages: T[] } | { ok: false; error: string } {
  if (!since) return { ok: true, messages };
  const time = Date.parse(since);
  if (Number.isNaN(time)) return { ok: false, error: "since must be an ISO date." };
  return {
    ok: true,
    messages: messages.filter((message) => {
      if (!message.receivedAt) return false;
      const stamp = Date.parse(message.receivedAt);
      return !Number.isNaN(stamp) && stamp > time;
    }),
  };
}

export type OutreachReplyPrefill = {
  campaign: string;
  subject: string;
  body: string;
  email: string;
  name: string;
  inReplyTo: string | null;
  references: string | null;
};

export function prefillOutreachReply(message: {
  subject: string;
  bodyText: string;
  fromEmail: string;
  fromName: string | null;
  receivedAt: string | null;
  messageId: string | null;
  references: string | null;
}): OutreachReplyPrefill {
  return {
    campaign: "inbox-reply",
    subject: replySubject(message.subject),
    body: quoteReplyBody({
      fromName: message.fromName,
      fromEmail: message.fromEmail,
      receivedAt: message.receivedAt,
      text: message.bodyText,
    }),
    email: message.fromEmail,
    name: message.fromName ?? "",
    inReplyTo: message.messageId,
    references: joinReferences(message.references, message.messageId),
  };
}

export function publicImapError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/timed out/i.test(message)) {
    return "The mailbox read timed out. Showing the saved copy if there is one.";
  }
  if (/auth|login|credential/i.test(message)) {
    return "IMAP login failed. Check ONECOM_IMAP_USER and ONECOM_IMAP_PASSWORD.";
  }
  return "Could not read the mailbox. Showing the saved copy if there is one.";
}

export function readImapCredentials(env?: {
  ONECOM_IMAP_USER?: string;
  ONECOM_IMAP_PASSWORD?: string;
}): { user: string; password: string } | null {
  const user = (env?.ONECOM_IMAP_USER ?? process.env.ONECOM_IMAP_USER ?? "").trim();
  const password = (env?.ONECOM_IMAP_PASSWORD ?? process.env.ONECOM_IMAP_PASSWORD ?? "").trim();
  if (!user || !password) return null;
  return { user, password };
}
