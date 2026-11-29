import "server-only";
import { requireAdmin } from "@/lib/admin-access";
import { decideInboxAccess, type InboxSession } from "@/lib/inbox-auth";
import {
  INBOX_API_TEXT_MAX_CHARS,
  INBOX_FETCH_LIMIT,
  INBOX_MIGRATION_HINT,
  filterMessagesSince,
  linkOutreachReplies,
  prefillOutreachReply,
  type MailLink,
  type OutreachLinkRow,
  type OutreachReplyPrefill,
  type StoredInboxMessage,
} from "@/lib/inbox-format";
import { createInboxMailbox } from "@/lib/inbox-imap";
import { markCachedMessageSeen, syncInbox, type InboxCache } from "@/lib/inbox-sync";
import { createServiceSupabaseClient } from "@/lib/supabase/admin";

type InboxRow = {
  uid_validity: number | string;
  imap_uid: number | string;
  message_id: string | null;
  in_reply_to: string | null;
  references_header: string | null;
  from_email: string;
  from_name: string | null;
  subject: string | null;
  snippet: string | null;
  body_text?: string | null;
  received_at: string | null;
  unread: boolean;
};

export type InboxView = StoredInboxMessage & {
  outreach: { id: string; subject: string; reason: MailLink["reason"] }[];
};

export type InboxReadResult = {
  configured: boolean;
  stale: boolean;
  warning: string | null;
  reason: string | null;
  messages: InboxView[];
};

function fromRow(row: InboxRow, includeBody: boolean): StoredInboxMessage {
  return {
    uidValidity: Number(row.uid_validity),
    imapUid: Number(row.imap_uid),
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: row.references_header,
    fromEmail: row.from_email,
    fromName: row.from_name,
    subject: row.subject ?? "",
    snippet: row.snippet ?? "",
    bodyText: includeBody ? (row.body_text ?? "") : "",
    receivedAt: row.received_at,
    unread: Boolean(row.unread),
  };
}

function toRow(message: StoredInboxMessage) {
  return {
    uid_validity: message.uidValidity,
    imap_uid: message.imapUid,
    message_id: message.messageId,
    in_reply_to: message.inReplyTo,
    references_header: message.references,
    from_email: message.fromEmail,
    from_name: message.fromName,
    subject: message.subject,
    snippet: message.snippet,
    body_text: message.bodyText,
    received_at: message.receivedAt,
    unread: message.unread,
    fetched_at: new Date().toISOString(),
  };
}

function cacheProblem(error: unknown): string | null {
  const message = error instanceof Error ? error.message : "";
  if (/inbox_messages|outreach_message_ids|schema cache|does not exist|relation/i.test(message)) {
    return INBOX_MIGRATION_HINT;
  }
  return null;
}

function supabaseCache(): InboxCache {
  const supabase = createServiceSupabaseClient();
  return {
    async listRecent(limit) {
      const { data, error } = await supabase
        .from("inbox_messages")
        .select(
          "uid_validity,imap_uid,message_id,in_reply_to,references_header,from_email,from_name,subject,snippet,body_text,received_at,unread",
        )
        .order("received_at", { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return ((data ?? []) as InboxRow[]).map((row) => fromRow(row, true));
    },
    async replaceRecent(messages) {
      const { error: clearError } = await supabase.from("inbox_messages").delete().gte("imap_uid", 0);
      if (clearError) throw new Error(clearError.message);
      if (messages.length === 0) return;
      const { error } = await supabase.from("inbox_messages").insert(messages.map(toRow));
      if (error) throw new Error(error.message);
    },
    async getByUid(uid) {
      const { data, error } = await supabase
        .from("inbox_messages")
        .select(
          "uid_validity,imap_uid,message_id,in_reply_to,references_header,from_email,from_name,subject,snippet,body_text,received_at,unread",
        )
        .eq("imap_uid", uid)
        .order("uid_validity", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data ? fromRow(data as InboxRow, true) : null;
    },
    async setUnread(uid, uidValidity, unread) {
      const { error } = await supabase
        .from("inbox_messages")
        .update({ unread })
        .eq("imap_uid", uid)
        .eq("uid_validity", uidValidity);
      if (error) throw new Error(error.message);
    },
  };
}

async function outreachForInbox(messages: StoredInboxMessage[]): Promise<OutreachLinkRow[]> {
  const emails = Array.from(new Set(messages.map((message) => message.fromEmail).filter(Boolean)));
  if (emails.length === 0) return [];
  try {
    const supabase = createServiceSupabaseClient();
    const { data, error } = await supabase
      .from("outreach_emails")
      .select("id,to_email,subject,status")
      .in("to_email", emails)
      .eq("status", "sent")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) return [];
    const rows = (data ?? []) as { id: string; to_email: string; subject: string; status: string }[];
    const ids = rows.map((row) => row.id);
    const messageIds = new Map<string, string>();
    if (ids.length > 0) {
      const extra = await supabase
        .from("outreach_message_ids")
        .select("outreach_email_id,rfc_message_id")
        .in("outreach_email_id", ids);
      if (!extra.error) {
        for (const row of (extra.data ?? []) as { outreach_email_id: string; rfc_message_id: string }[]) {
          messageIds.set(row.outreach_email_id, row.rfc_message_id);
        }
      }
    }
    return rows.map((row) => ({
      id: row.id,
      toEmail: row.to_email,
      subject: row.subject,
      status: row.status,
      rfcMessageId: messageIds.get(row.id) ?? null,
    }));
  } catch {
    return [];
  }
}

function withLinks(messages: StoredInboxMessage[], outreach: OutreachLinkRow[]): InboxView[] {
  const links = linkOutreachReplies(
    outreach,
    messages.map((message) => ({
      uid: message.imapUid,
      fromEmail: message.fromEmail,
      subject: message.subject,
      messageId: message.messageId,
      inReplyTo: message.inReplyTo,
      references: message.references,
    })),
  );
  return messages.map((message) => ({
    ...message,
    outreach: links
      .filter((link) => link.uid === message.imapUid)
      .map((link) => ({
        id: link.outreachId,
        subject: outreach.find((row) => row.id === link.outreachId)?.subject ?? "",
        reason: link.reason,
      })),
  }));
}

export async function readInbox(since: string | null): Promise<InboxReadResult | { error: string; status: 400 }> {
  let cache: InboxCache;
  try {
    cache = supabaseCache();
  } catch (error) {
    return {
      configured: false,
      stale: false,
      warning: cacheProblem(error) ?? "Supabase service role is not configured.",
      reason: cacheProblem(error),
      messages: [],
    };
  }

  let synced;
  try {
    synced = await syncInbox({
      mailbox: createInboxMailbox(),
      cache,
      limit: INBOX_FETCH_LIMIT,
    });
  } catch (error) {
    const problem = cacheProblem(error);
    return {
      configured: Boolean(createInboxMailbox()),
      stale: true,
      warning: problem ?? "Could not read the mailbox.",
      reason: problem,
      messages: [],
    };
  }

  const filtered = filterMessagesSince(synced.messages, since);
  if (!filtered.ok) return { error: filtered.error, status: 400 };
  const outreach = await outreachForInbox(filtered.messages);
  const warning = synced.warning;
  return {
    configured: synced.configured,
    stale: synced.stale,
    warning,
    reason: synced.reason,
    messages: withLinks(filtered.messages, outreach),
  };
}

export async function openInboxMessage(uid: number): Promise<{ message: InboxView | null; warning: string | null }> {
  const cache = supabaseCache();
  let message: StoredInboxMessage | null;
  try {
    message = await cache.getByUid(uid);
  } catch (error) {
    return { message: null, warning: cacheProblem(error) ?? "Could not load that message." };
  }
  if (!message) return { message: null, warning: null };

  message = await markCachedMessageSeen({
    mailbox: createInboxMailbox(),
    cache,
    message,
  });

  const [view] = withLinks([message], await outreachForInbox([message]));
  return { message: view ?? null, warning: null };
}

export async function loadOutreachReply(uidRaw: string): Promise<OutreachReplyPrefill | null> {
  if (!/^\d{1,12}$/.test(uidRaw)) return null;
  try {
    const message = await supabaseCache().getByUid(Number(uidRaw));
    if (!message) return null;
    return prefillOutreachReply(message);
  } catch {
    return null;
  }
}

export async function inboxHitsForOutreach(
  rows: { id: string; to_email: string; subject: string; status: string }[],
): Promise<Map<string, { uid: number; subject: string; reason: MailLink["reason"] }[]>> {
  const map = new Map<string, { uid: number; subject: string; reason: MailLink["reason"] }[]>();
  const emails = Array.from(new Set(rows.map((row) => row.to_email).filter(Boolean)));
  if (emails.length === 0) return map;
  try {
    const supabase = createServiceSupabaseClient();
    const { data, error } = await supabase
      .from("inbox_messages")
      .select("imap_uid,from_email,subject,message_id,in_reply_to,references_header")
      .in("from_email", emails)
      .order("received_at", { ascending: false })
      .limit(100);
    if (error || !data) return map;
    const inbox = (data as {
      imap_uid: number | string;
      from_email: string;
      subject: string | null;
      message_id: string | null;
      in_reply_to: string | null;
      references_header: string | null;
    }[]).map((row) => ({
      uid: Number(row.imap_uid),
      fromEmail: row.from_email,
      subject: row.subject ?? "",
      messageId: row.message_id,
      inReplyTo: row.in_reply_to,
      references: row.references_header,
    }));
    const ids = rows.map((row) => row.id);
    const messageIds = new Map<string, string>();
    if (ids.length > 0) {
      const extra = await supabase
        .from("outreach_message_ids")
        .select("outreach_email_id,rfc_message_id")
        .in("outreach_email_id", ids);
      if (!extra.error) {
        for (const row of (extra.data ?? []) as { outreach_email_id: string; rfc_message_id: string }[]) {
          messageIds.set(row.outreach_email_id, row.rfc_message_id);
        }
      }
    }
    const links = linkOutreachReplies(
      rows.map((row) => ({
        id: row.id,
        toEmail: row.to_email,
        subject: row.subject,
        status: row.status,
        rfcMessageId: messageIds.get(row.id) ?? null,
      })),
      inbox,
    );
    for (const link of links) {
      const subject = inbox.find((message) => message.uid === link.uid)?.subject ?? "";
      const list = map.get(link.outreachId) ?? [];
      list.push({ uid: link.uid, subject, reason: link.reason });
      map.set(link.outreachId, list);
    }
    return map;
  } catch {
    return map;
  }
}

export function inboxApiMessage(message: InboxView) {
  const text = message.bodyText.slice(0, INBOX_API_TEXT_MAX_CHARS);
  return {
    uid: message.imapUid,
    uidValidity: message.uidValidity,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo,
    references: message.references,
    fromEmail: message.fromEmail,
    fromName: message.fromName,
    subject: message.subject,
    receivedAt: message.receivedAt,
    unread: message.unread,
    snippet: message.snippet,
    text,
    truncated: message.bodyText.length > text.length,
    outreach: message.outreach,
  };
}

export async function authorizeInboxRequest(req: Request): Promise<
  { ok: true; via: "token" | "session" } | { ok: false; status: 401 | 403; error: string }
> {
  let session: InboxSession = "none";
  try {
    const admin = await requireAdmin();
    session = admin.ok ? "admin" : admin.status === 403 ? "other" : "none";
  } catch {
    session = "none";
  }
  return decideInboxAccess({
    authorization: req.headers.get("authorization"),
    configuredToken: process.env.INBOX_READ_TOKEN,
    session,
  });
}
