import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideInboxAccess } from "../lib/inbox-auth";
import { describeImapFailure, ImapReadError } from "../lib/inbox-failure";
import {
  htmlToPlainText,
  linkOutreachReplies,
  prefillOutreachReply,
  publicImapError,
  readImapCredentials,
  replySubject,
  filterMessagesSince,
} from "../lib/inbox-format";
import { parseInboxSource } from "../lib/inbox-parse";
import {
  markCachedMessageSeen,
  syncInbox,
  type InboxCache,
  type InboxMailbox,
} from "../lib/inbox-sync";
import type { StoredInboxMessage } from "../lib/inbox-format";

function message(patch: Partial<StoredInboxMessage> = {}): StoredInboxMessage {
  return {
    uidValidity: 9,
    imapUid: 41,
    messageId: "<reply-1@dive.test>",
    inReplyTo: "<outreach.abc@doneunder.ai>",
    references: "<outreach.abc@doneunder.ai>",
    fromEmail: "anna@dive.test",
    fromName: "Anna",
    subject: "Re: Hello Anna",
    snippet: "Thanks",
    bodyText: "Thanks\n\n<script>alert(1)</script>",
    receivedAt: "2026-11-25T09:00:00.000Z",
    unread: true,
    ...patch,
  };
}

function memoryCache(initial: StoredInboxMessage[] = []): InboxCache & { rows: () => StoredInboxMessage[] } {
  let rows = initial.slice();
  return {
    rows: () => rows,
    async listRecent(limit) {
      return rows.slice(0, limit);
    },
    async replaceRecent(messages) {
      rows = messages.slice();
    },
    async getByUid(uid) {
      return rows.find((row) => row.imapUid === uid) ?? null;
    },
    async setUnread(uid, uidValidity, unread) {
      rows = rows.map((row) =>
        row.imapUid === uid && row.uidValidity === uidValidity ? { ...row, unread } : row,
      );
    },
  };
}

const htmlOnly = [
  "From: Anna Diver <Anna@dive.test>",
  "To: hello@doneunder.ai",
  "Subject: Re: Hello Anna",
  "Message-ID: <reply-1@dive.test>",
  "In-Reply-To: <outreach.abc@doneunder.ai>",
  "References: <outreach.old@doneunder.ai> <outreach.abc@doneunder.ai>",
  "Date: Tue, 25 Nov 2026 10:00:00 +0100",
  "MIME-Version: 1.0",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<html><body><script>alert(1)</script><p>Thanks &amp; see you</p><img src=\"https://evil.test/pixel.png\"></body></html>",
].join("\r\n");

describe("inbox text", () => {
  it("drops scripts and remote images from html", () => {
    const text = htmlToPlainText(
      '<script>alert(1)</script><p>Hello</p><img src="https://evil.test/x.png"><style>body{}</style>',
    );
    assert.match(text, /Hello/);
    assert.equal(text.includes("alert"), false);
    assert.equal(text.includes("evil.test"), false);
    assert.equal(text.includes("body{}"), false);
  });

  it("parses an html-only mailbox source into plain text", async () => {
    const parsed = await parseInboxSource({
      source: Buffer.from(htmlOnly),
      flags: ["\\Seen"],
      uid: 41,
      uidValidity: 9,
    });
    assert.ok(parsed);
    assert.equal(parsed?.fromEmail, "anna@dive.test");
    assert.equal(parsed?.fromName, "Anna Diver");
    assert.equal(parsed?.unread, false);
    assert.equal(parsed?.messageId, "<reply-1@dive.test>");
    assert.match(parsed?.text ?? "", /Thanks & see you/);
    assert.equal((parsed?.text ?? "").includes("alert"), false);
    assert.equal((parsed?.text ?? "").includes("evil.test"), false);
  });

  it("builds a reply without doubling Re:", () => {
    assert.equal(replySubject("Hello"), "Re: Hello");
    assert.equal(replySubject("Re: Hello"), "Re: Hello");
    const prefill = prefillOutreachReply(message());
    assert.equal(prefill.email, "anna@dive.test");
    assert.equal(prefill.subject, "Re: Hello Anna");
    assert.match(prefill.body, /> Thanks/);
    assert.equal(prefill.inReplyTo, "<reply-1@dive.test>");
  });

  it("links a reply by message id, and otherwise by address", () => {
    const outreach = [
      {
        id: "out-1",
        toEmail: "Anna@dive.test",
        subject: "Hello Anna",
        status: "sent",
        rfcMessageId: "<outreach.abc@doneunder.ai>",
      },
      {
        id: "out-2",
        toEmail: "bo@dive.test",
        subject: "Hello Bo",
        status: "sent",
        rfcMessageId: null,
      },
    ];
    const links = linkOutreachReplies(outreach, [
      {
        uid: 41,
        fromEmail: "anna@dive.test",
        subject: "Re: Hello Anna",
        messageId: "<reply-1@dive.test>",
        inReplyTo: "<outreach.abc@doneunder.ai>",
        references: null,
      },
      {
        uid: 42,
        fromEmail: "bo@dive.test",
        subject: "Got it",
        messageId: "<bo@dive.test>",
        inReplyTo: null,
        references: null,
      },
      {
        uid: 43,
        fromEmail: "stranger@dive.test",
        subject: "Who?",
        messageId: null,
        inReplyTo: null,
        references: null,
      },
    ]);
    assert.deepEqual(links, [
      { outreachId: "out-1", uid: 41, reason: "message-id" },
      { outreachId: "out-2", uid: 42, reason: "address" },
    ]);
  });

  it("filters messages strictly after since", () => {
    const rows = [
      { receivedAt: "2026-11-25T09:00:00.000Z" },
      { receivedAt: "2026-11-25T10:00:00.000Z" },
      { receivedAt: null },
    ];
    const filtered = filterMessagesSince(rows, "2026-11-25T09:00:00.000Z");
    assert.equal(filtered.ok, true);
    if (!filtered.ok) return;
    assert.deepEqual(filtered.messages, [{ receivedAt: "2026-11-25T10:00:00.000Z" }]);
    assert.equal(filterMessagesSince(rows, "not-a-date").ok, false);
  });
});

describe("imap failure categories", () => {
  it("separates dns, timeout, and tls from other errors", () => {
    const dns = describeImapFailure(Object.assign(new Error("getaddrinfo ENOTFOUND imap.one.com"), { code: "ENOTFOUND" }));
    assert.equal(dns.category, "dns");
    assert.match(dns.reason, /imap\.one\.com:993/);
    assert.equal(dns.log.port, 993);

    const timeout = describeImapFailure(Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:993"), { code: "ETIMEDOUT" }));
    assert.equal(timeout.category, "timeout");

    const tls = describeImapFailure(
      Object.assign(new Error("Hostname/IP does not match certificate's altnames"), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      }),
    );
    assert.equal(tls.category, "tls");
    assert.match(tls.reason, /altnames/);

    const other = describeImapFailure(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    assert.equal(other.category, "other");
    assert.equal(other.log.code, "ECONNRESET");
  });
});

describe("inbox access", () => {
  it("accepts an admin session or a matching bearer token, and nothing else", () => {
    assert.deepEqual(
      decideInboxAccess({ authorization: "Bearer secret-token", configuredToken: "secret-token", session: "none" }),
      { ok: true, via: "token" },
    );
    assert.deepEqual(
      decideInboxAccess({ authorization: null, configuredToken: "", session: "admin" }),
      { ok: true, via: "session" },
    );
    const disabled = decideInboxAccess({
      authorization: "Bearer secret-token",
      configuredToken: "",
      session: "none",
    });
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.status, 401);
    const wrong = decideInboxAccess({
      authorization: "Bearer wrong",
      configuredToken: "secret-token",
      session: "other",
    });
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.equal(wrong.status, 403);
    assert.deepEqual(
      decideInboxAccess({ authorization: "Bearer wrong", configuredToken: "secret-token", session: "admin" }),
      { ok: true, via: "session" },
    );
    const anonymous = decideInboxAccess({ authorization: null, configuredToken: "secret-token", session: "none" });
    assert.equal(anonymous.ok, false);
    if (!anonymous.ok) assert.equal(anonymous.status, 401);
  });

  it("treats blank IMAP credentials as missing", () => {
    assert.equal(readImapCredentials({ ONECOM_IMAP_USER: "  ", ONECOM_IMAP_PASSWORD: "secret" }), null);
    assert.deepEqual(readImapCredentials({ ONECOM_IMAP_USER: "hello@doneunder.ai", ONECOM_IMAP_PASSWORD: "secret" }), {
      user: "hello@doneunder.ai",
      password: "secret",
    });
  });
});

describe("inbox sync with a fake mailbox", () => {
  it("stores the fetched messages and does not mark them seen", async () => {
    const seen: number[] = [];
    const mailbox: InboxMailbox = {
      async fetchRecent() {
        return { uidValidity: 9, messages: [message({ imapUid: 7, unread: true })] };
      },
      async markSeen(uid) {
        seen.push(uid);
      },
    };
    const cache = memoryCache();
    const result = await syncInbox({ mailbox, cache, limit: 50 });
    assert.equal(result.configured, true);
    assert.equal(result.stale, false);
    assert.equal(result.messages[0]?.imapUid, 7);
    assert.deepEqual(seen, []);
    assert.equal(cache.rows()[0]?.unread, true);
  });

  it("keeps the saved copy when the mailbox read fails", async () => {
    const saved = message({ imapUid: 3, subject: "Saved" });
    const mailbox: InboxMailbox = {
      async fetchRecent() {
        throw new Error("IMAP timed out");
      },
      async markSeen() {
        throw new Error("should not mark seen");
      },
    };
    const result = await syncInbox({ mailbox, cache: memoryCache([saved]), limit: 50 });
    assert.equal(result.stale, true);
    assert.equal(result.messages[0]?.subject, "Saved");
    assert.match(result.warning ?? "", /timed out/i);
    assert.match(result.reason ?? "", /^timeout:.*imap\.one\.com:993/);
    assert.match(publicImapError(new Error("IMAP login failed")), /ONECOM_IMAP_PASSWORD/);
  });

  it("returns a safe auth reason and never the password", async () => {
    const secret = "hunter2-mailbox-secret";
    const failure = describeImapFailure(
      Object.assign(new Error(`Command failed ${secret}`), {
        authenticationFailed: true,
        serverResponseCode: "AUTHENTICATIONFAILED",
        responseText: `NO [AUTHENTICATIONFAILED] Invalid credentials ${secret}`,
      }),
      { host: "imap.one.com", port: 993, secrets: [secret] },
    );
    assert.equal(failure.category, "auth");
    assert.equal(JSON.stringify(failure).includes(secret), false);
    assert.match(failure.reason, /AUTHENTICATIONFAILED/);
    assert.match(failure.log.serverResponse ?? "", /\[redacted\]/);

    const mailbox: InboxMailbox = {
      async fetchRecent() {
        throw new ImapReadError(failure);
      },
      async markSeen() {
        throw new Error("should not mark seen");
      },
    };
    const result = await syncInbox({ mailbox, cache: memoryCache(), limit: 50 });
    assert.equal(result.reason, failure.reason);
    assert.match(result.warning ?? "", /ONECOM_IMAP_PASSWORD/);
    assert.equal((result.reason ?? "").includes(secret), false);
  });

  it("does not open a mailbox when credentials are absent", async () => {
    let called = false;
    const result = await syncInbox({
      mailbox: null,
      cache: memoryCache(),
      limit: 50,
    });
    assert.equal(called, false);
    assert.equal(result.configured, false);
    assert.match(result.warning ?? "", /ONECOM_IMAP_USER/);
  });

  it("marks a message seen only when that message is opened", async () => {
    const seen: number[] = [];
    const mailbox: InboxMailbox = {
      async fetchRecent() {
        return { uidValidity: 9, messages: [] };
      },
      async markSeen(uid) {
        seen.push(uid);
      },
    };
    const cache = memoryCache([message({ imapUid: 8, unread: true })]);
    const opened = await markCachedMessageSeen({
      mailbox,
      cache,
      message: message({ imapUid: 8, unread: true }),
    });
    assert.deepEqual(seen, [8]);
    assert.equal(opened.unread, false);
    assert.equal(cache.rows()[0]?.unread, false);
  });
});
