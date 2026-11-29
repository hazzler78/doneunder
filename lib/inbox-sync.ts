import { imapFailureFrom } from "@/lib/inbox-failure";
import {
  INBOX_FETCH_LIMIT,
  INBOX_MIGRATION_HINT,
  INBOX_TIMEOUT_MS,
  IMAP_NOT_CONFIGURED,
  publicImapError,
  type StoredInboxMessage,
} from "@/lib/inbox-format";

export type InboxMailbox = {
  fetchRecent: (limit: number) => Promise<{ uidValidity: number; messages: StoredInboxMessage[] }>;
  markSeen: (uid: number) => Promise<void>;
};

export type InboxCache = {
  listRecent: (limit: number) => Promise<StoredInboxMessage[]>;
  replaceRecent: (messages: StoredInboxMessage[]) => Promise<void>;
  getByUid: (uid: number) => Promise<StoredInboxMessage | null>;
  setUnread: (uid: number, uidValidity: number, unread: boolean) => Promise<void>;
};

export type InboxSyncResult = {
  configured: boolean;
  stale: boolean;
  warning: string | null;
  /** Safe diagnostic for admins. Never includes the mailbox password. */
  reason: string | null;
  messages: StoredInboxMessage[];
};

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("IMAP timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Refresh the last N inbox messages. On failure, return the saved copy.
 * Does not mark messages seen and does not delete or move mail on the server.
 */
export async function syncInbox(input: {
  mailbox: InboxMailbox | null;
  cache: InboxCache;
  limit?: number;
  timeoutMs?: number;
}): Promise<InboxSyncResult> {
  const limit = input.limit ?? INBOX_FETCH_LIMIT;
  if (!input.mailbox) {
    const messages = await input.cache.listRecent(limit);
    return { configured: false, stale: false, warning: IMAP_NOT_CONFIGURED, reason: null, messages };
  }

  try {
    const fetched = await withTimeout(input.mailbox.fetchRecent(limit), input.timeoutMs ?? INBOX_TIMEOUT_MS);
    try {
      await input.cache.replaceRecent(fetched.messages);
    } catch (error) {
      console.error("[admin-inbox] cache write failed");
      return {
        configured: true,
        stale: false,
        warning: cacheWarning(error),
        reason: cacheWarning(error),
        messages: fetched.messages,
      };
    }
    return {
      configured: true,
      stale: false,
      warning: null,
      reason: null,
      messages: await listOrEmpty(input.cache, limit, fetched.messages),
    };
  } catch (error) {
    const failure = imapFailureFrom(error);
    console.error("[admin-inbox] refresh failed", failure.log);
    return {
      configured: true,
      stale: true,
      warning: publicImapError(error),
      reason: failure.reason,
      messages: await listOrEmpty(input.cache, limit, []),
    };
  }
}

/** Mark one cached message seen. A failure leaves the unread flag as it was. */
export async function markCachedMessageSeen(input: {
  mailbox: InboxMailbox | null;
  cache: InboxCache;
  message: StoredInboxMessage;
  timeoutMs?: number;
}): Promise<StoredInboxMessage> {
  if (!input.message.unread || !input.mailbox) return input.message;
  try {
    await withTimeout(input.mailbox.markSeen(input.message.imapUid), input.timeoutMs ?? 4_000);
    await input.cache.setUnread(input.message.imapUid, input.message.uidValidity, false);
    return { ...input.message, unread: false };
  } catch (error) {
    console.error("[admin-inbox] could not mark message seen", imapFailureFrom(error).log);
    return input.message;
  }
}

async function listOrEmpty(cache: InboxCache, limit: number, fallback: StoredInboxMessage[]): Promise<StoredInboxMessage[]> {
  try {
    return await cache.listRecent(limit);
  } catch {
    console.error("[admin-inbox] cache read failed");
    return fallback;
  }
}

function cacheWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/inbox_messages|schema cache|does not exist|relation/i.test(message)) return INBOX_MIGRATION_HINT;
  return "The mailbox was read, but the saved copy could not be updated.";
}
