import "server-only";
import { ImapFlow, type FetchMessageObject } from "imapflow";
import {
  INBOX_SOURCE_MAX_BYTES,
  ONECOM_IMAP_HOST,
  ONECOM_IMAP_PORT,
  readImapCredentials,
  type StoredInboxMessage,
} from "@/lib/inbox-format";
import { parseInboxSource, toStoredInboxMessage } from "@/lib/inbox-parse";
import type { InboxMailbox } from "@/lib/inbox-sync";

export function createInboxMailbox(env?: {
  ONECOM_IMAP_USER?: string;
  ONECOM_IMAP_PASSWORD?: string;
}): InboxMailbox | null {
  const creds = readImapCredentials(env);
  if (!creds) return null;
  return new OneComMailbox(creds.user, creds.password);
}

class OneComMailbox implements InboxMailbox {
  constructor(
    private readonly user: string,
    private readonly password: string,
  ) {}

  async fetchRecent(limit: number): Promise<{ uidValidity: number; messages: StoredInboxMessage[] }> {
    return this.withClient(true, async (client) => {
      const mailbox = client.mailbox;
      if (!mailbox) throw new Error("Could not open INBOX");
      const uidValidity = Number(mailbox.uidValidity);
      if (!mailbox.exists) return { uidValidity, messages: [] };
      const start = Math.max(1, mailbox.exists - limit + 1);
      const fetched = await client.fetchAll(`${start}:*`, {
        uid: true,
        flags: true,
        internalDate: true,
        source: { maxLength: INBOX_SOURCE_MAX_BYTES },
      });
      const messages: StoredInboxMessage[] = [];
      for (const item of fetched) {
        const parsed = await messageFromFetch(item, uidValidity);
        if (parsed) messages.push(parsed);
      }
      return { uidValidity, messages };
    });
  }

  async markSeen(uid: number): Promise<void> {
    await this.withClient(false, async (client) => {
      await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    });
  }

  private async withClient<T>(readOnly: boolean, run: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = new ImapFlow({
      host: ONECOM_IMAP_HOST,
      port: ONECOM_IMAP_PORT,
      secure: true,
      auth: { user: this.user, pass: this.password },
      logger: false,
      logRaw: false,
      disableAutoIdle: true,
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 8_000,
      clientInfo: { name: "doneunder-inbox", version: "1" },
    });
    client.on("error", () => {
      // The awaited command rejects. Ignore the late socket error.
    });
    try {
      await client.connect();
      const lock = await client.getMailboxLock("INBOX", { readOnly });
      try {
        return await run(client);
      } finally {
        lock.release();
      }
    } catch (error) {
      throw sanitizeImapFailure(error, this.password);
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }
}

async function messageFromFetch(item: FetchMessageObject, uidValidity: number): Promise<StoredInboxMessage | null> {
  if (!item.source || !item.uid) return null;
  try {
    const parsed = await parseInboxSource({
      source: item.source,
      flags: item.flags ?? [],
      uid: item.uid,
      uidValidity,
      internalDate: item.internalDate,
    });
    return parsed ? toStoredInboxMessage(parsed) : null;
  } catch {
    return null;
  }
}

function sanitizeImapFailure(error: unknown, password: string): Error {
  const raw = error instanceof Error ? error.message : "IMAP failed";
  const redacted = password ? raw.split(password).join("[redacted]") : raw;
  if (/auth|login|credential|authentication/i.test(redacted)) {
    return new Error("IMAP login failed");
  }
  if (/timed out|timeout|ETIMEOUT/i.test(redacted)) {
    return new Error("IMAP timed out");
  }
  console.error("[admin-inbox] connection failed");
  return new Error("Could not read the mailbox");
}
