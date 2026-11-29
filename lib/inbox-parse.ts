import { simpleParser } from "mailparser";
import {
  clipInboxBody,
  htmlToPlainText,
  inboxSnippet,
  isUnread,
  type RemoteInboxMessage,
} from "@/lib/inbox-format";

function headerText(source: Buffer): string {
  const head = source.subarray(0, Math.min(source.length, 16_384));
  return head.toString("latin1");
}

function asText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const joined = value.filter((item) => typeof item === "string").join(" ");
    return joined.trim() || null;
  }
  return null;
}

export async function parseInboxSource(input: {
  source: Buffer;
  flags?: Iterable<string>;
  uid: number;
  uidValidity: number;
  internalDate?: Date | string | null;
}): Promise<RemoteInboxMessage | null> {
  const mail = await simpleParser(input.source);
  const from = mail.from?.value?.[0];
  const fromEmail = (from?.address ?? "").trim().toLowerCase();
  if (!fromEmail.includes("@")) return null;

  const hasPlain = /content-type:\s*text\/plain/i.test(headerText(input.source));
  const html = typeof mail.html === "string" ? mail.html : "";
  const plain = typeof mail.text === "string" ? mail.text : "";
  const text = clipInboxBody(hasPlain && plain.trim() ? plain : html ? htmlToPlainText(html) : plain);
  const received = mail.date ?? coerceDate(input.internalDate);

  return {
    uidValidity: input.uidValidity,
    imapUid: input.uid,
    messageId: asText(mail.messageId),
    inReplyTo: asText(mail.inReplyTo),
    references: asText(mail.references),
    fromEmail,
    fromName: from?.name?.trim() || null,
    subject: (mail.subject ?? "").replace(/[\r\n]+/g, " ").trim(),
    receivedAt: received ? received.toISOString() : null,
    unread: isUnread(input.flags ?? []),
    text,
  };
}

function coerceDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function toStoredInboxMessage(message: RemoteInboxMessage) {
  const bodyText = clipInboxBody(message.text);
  return {
    uidValidity: message.uidValidity,
    imapUid: message.imapUid,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo,
    references: message.references,
    fromEmail: message.fromEmail,
    fromName: message.fromName,
    subject: message.subject,
    snippet: inboxSnippet(bodyText),
    bodyText,
    receivedAt: message.receivedAt,
    unread: message.unread,
  };
}
