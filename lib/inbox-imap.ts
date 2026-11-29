import "server-only";
import { ImapFlow, type FetchMessageObject } from "imapflow";
import { describeImapFailure, ImapReadError } from "@/lib/inbox-failure";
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
      // one.com's certificate is for imap.one.com. ImapFlow sends this as the TLS SNI name.
      servername: ONECOM_IMAP_HOST,
      auth: { user: this.user, pass: this.password },
      logger: false,
      logRaw: false,
      disableAutoIdle: true,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
      clientInfo: { name: "doneunder-inbox", version: "1" },
    });
    let socketError: unknown;
    client.on("error", (error: unknown) => {
      socketError = socketError ?? error;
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
      const failure = describeImapFailure(preferImapError(error, socketError), {
        host: ONECOM_IMAP_HOST,
        port: ONECOM_IMAP_PORT,
        secrets: [this.password],
      });
      console.error("[admin-inbox] connection failed", failure.log);
      throw new ImapReadError(failure);
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }
}

function preferImapError(thrown: unknown, socketError: unknown): unknown {
  if (!socketError) return thrown;
  const authenticated =
    thrown && typeof thrown === "object" && (thrown as { authenticationFailed?: boolean }).authenticationFailed === true;
  if (authenticated) return thrown;
  const message = thrown instanceof Error ? thrown.message : "";
  const code =
    socketError && typeof socketError === "object" ? (socketError as { code?: unknown }).code : undefined;
  if (typeof code === "string" && code && /socket closed|unexpected close|ECONNRESET|^$/i.test(message)) {
    return socketError;
  }
  return thrown;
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

