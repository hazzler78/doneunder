import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HELLO_GUARD_UNAVAILABLE, HELLO_SAME_DAY_BLOCKED } from "../lib/hello-email-guard";
import {
  OUTREACH_FROM_HEADER,
  OUTREACH_HELLO_GUARD_UNAVAILABLE,
  OUTREACH_HELLO_SAME_DAY_BLOCKED,
  OUTREACH_REPLY_TO,
  applyNamePlaceholder,
  assertRealOutreachSendAllowed,
  buildOutreachAttempts,
  normalizeCampaignTag,
  normalizeOutreachEmail,
  outreachDeliveryDecision,
  outreachResendPayload,
  parseRecipientLines,
  runOutreachBatch,
  type OutreachLogInsert,
  type OutreachSendDeps,
  type OutreachTransportMessage,
} from "../lib/outreach-mail";

type Stored = OutreachLogInsert & { id: string };

function harness(options?: { clashOnSending?: boolean }) {
  const rows: Stored[] = [];
  const sent: OutreachTransportMessage[] = [];
  const approvals: string[] = [];
  const recorded: string[] = [];
  const approved = new Set<string>();
  let guard: (to: string) => { ok: true } | { ok: false; error: string } = () => ({ ok: true });

  const deps: OutreachSendDeps = {
    async findSuccessfulDuplicate({ campaign, toEmail, subject }) {
      return rows.some(
        (row) =>
          row.campaign === campaign &&
          row.to_email === toEmail &&
          row.subject === subject &&
          (row.status === "sent" || row.status === "sending"),
      );
    },
    async insertLog(row) {
      const forcedClash = Boolean(options?.clashOnSending && row.status === "sending" && !row.forced);
      const uniqueClash =
        !row.forced &&
        (row.status === "sending" || row.status === "sent") &&
        rows.some(
          (existing) =>
            !existing.forced &&
            (existing.status === "sending" || existing.status === "sent") &&
            existing.campaign === row.campaign &&
            existing.to_email === row.to_email &&
            existing.subject === row.subject,
        );
      if (forcedClash || uniqueClash) return { id: null, duplicate: true };
      const id = `log-${rows.length + 1}`;
      rows.push({ ...row, id });
      return { id, duplicate: false };
    },
    async updateLog(id, patch) {
      const row = rows.find((item) => item.id === id);
      if (!row) throw new Error(`missing log ${id}`);
      row.status = patch.status;
      row.error = patch.error;
      if (patch.resend_id !== undefined) row.resend_id = patch.resend_id;
    },
    async checkHelloGuard({ to }) {
      if (approved.has(to)) return { ok: true };
      return guard(to);
    },
    async approveSameDayHello(to) {
      approvals.push(to);
      approved.add(to);
    },
    async recordHelloSent({ to }) {
      recorded.push(to);
    },
    async send(message) {
      if (message.to.includes(",") || message.to.split("@").length !== 2) {
        throw new Error("expected a single recipient");
      }
      sent.push(message);
      return { id: `re_${sent.length}` };
    },
  };

  return {
    rows,
    sent,
    approvals,
    recorded,
    deps,
    setGuard(next: typeof guard) {
      guard = next;
    },
  };
}

describe("outreach mail formatting", () => {
  it("keeps hello@ guard error codes aligned", () => {
    assert.equal(OUTREACH_HELLO_SAME_DAY_BLOCKED, HELLO_SAME_DAY_BLOCKED);
    assert.equal(OUTREACH_HELLO_GUARD_UNAVAILABLE, HELLO_GUARD_UNAVAILABLE);
  });

  it("personalises {{name}} and normalises addresses and campaigns", () => {
    assert.equal(applyNamePlaceholder("Hi {{ name }},", "Anna"), "Hi Anna,");
    assert.equal(applyNamePlaceholder("Hi {{name}}", null), "Hi ");
    assert.equal(normalizeOutreachEmail(" Anna <Anna@Example.com> "), "anna@example.com");
    assert.equal(normalizeCampaignTag(" Available Divers! "), "available-divers");
    assert.equal(normalizeCampaignTag("  "), "adhoc");
  });

  it("parses a pasted recipient list", () => {
    const rows = parseRecipientLines(
      "# comment\n\nanna@example.com, Anna\nBob <bob@example.com>\ncara@example.com\n",
    );
    assert.deepEqual(
      rows.map((row) => [row.email, row.name]),
      [
        ["anna@example.com", "Anna"],
        ["bob@example.com", "Bob"],
        ["cara@example.com", ""],
      ],
    );
  });

  it("builds one plain-text message per person from a shared template", () => {
    const attempts = buildOutreachAttempts({
      subjectTemplate: "Divers available",
      bodyTemplate: "Hi {{name}},\n\n**Two** divers are free next week.",
      recipients: [
        { email: "A@Employer.com", name: "Jonny" },
        { email: "sam@employer.com", name: "Sam", subject: "For Sam only", body: "Hi {{name}}, custom." },
      ],
    });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]?.ok, true);
    assert.equal(attempts[1]?.ok, true);
    if (!attempts[0]?.ok || !attempts[1]?.ok) return;
    assert.equal(attempts[0].toEmail, "a@employer.com");
    assert.equal(attempts[0].text.includes("{{name}}"), false);
    assert.match(attempts[0].text, /Hi Jonny/);
    assert.match(attempts[0].text, /Two divers/);
    assert.equal(attempts[0].text.includes("**"), false);
    assert.equal(attempts[1].subject, "For Sam only");
    assert.match(attempts[1].text, /Hi Sam, custom/);
    assert.equal(attempts[0].html.includes("{{name}}"), false);
  });

  it("rejects a shared To line", () => {
    const [attempt] = buildOutreachAttempts({
      subjectTemplate: "Hello",
      bodyTemplate: "Body",
      recipients: [{ email: "a@example.com, b@example.com" }],
    });
    assert.equal(attempt?.ok, false);
    assert.throws(() =>
      outreachResendPayload({
        to: "a@example.com, b@example.com",
        subject: "Hello",
        text: "Body",
        html: "<p>Body</p>",
      }),
    );
    const payload = outreachResendPayload({
      to: "A@Example.com",
      subject: "Hello",
      text: "Body",
      html: "<p>Body</p>",
    });
    assert.deepEqual(payload.to, ["a@example.com"]);
    assert.equal(payload.from, OUTREACH_FROM_HEADER);
    assert.equal(payload.replyTo, OUTREACH_REPLY_TO);
  });
});

describe("outreach delivery safety", () => {
  it("never treats tests or a dev server as a live send", () => {
    const testEnv = { NODE_ENV: "test" };
    assert.equal(outreachDeliveryDecision(false, testEnv).mode, "dry_run");
    assert.throws(() => assertRealOutreachSendAllowed(testEnv), /Refusing to send/);
    assert.deepEqual(outreachDeliveryDecision(false, { NODE_ENV: "development" }), {
      mode: "dry_run",
      reason: "non_production",
    });
    assert.equal(
      outreachDeliveryDecision(false, { NODE_ENV: "production", OUTREACH_EMAIL_DRY_RUN: "1" }).reason,
      "env_flag",
    );
    const production = { NODE_ENV: "production" };
    assert.deepEqual(outreachDeliveryDecision(true, production), { mode: "dry_run", reason: "requested" });
    assert.deepEqual(outreachDeliveryDecision(false, production), { mode: "send", reason: "live" });
  });
});

describe("outreach batch", () => {
  const base = {
    sentBy: "admin-1",
    campaign: "Diver heads-up",
    subjectTemplate: "Hello {{name}}",
    bodyTemplate: "Hi {{name}}, a short note.",
    dryRun: false,
    force: false,
  };

  it("sends one message per recipient and logs each success", async () => {
    const box = harness();
    const result = await runOutreachBatch(
      {
        ...base,
        recipients: [
          { email: "anna@dive.test", name: "Anna" },
          { email: "bo@dive.test", name: "Bo" },
        ],
      },
      box.deps,
    );
    assert.equal(result.delivery, "send");
    assert.equal(result.campaign, "diver-heads-up");
    assert.equal(result.from, OUTREACH_FROM_HEADER);
    assert.deepEqual(
      box.sent.map((message) => message.to),
      ["anna@dive.test", "bo@dive.test"],
    );
    assert.match(box.sent[0]?.text ?? "", /Hi Anna/);
    assert.match(box.sent[1]?.text ?? "", /Hi Bo/);
    assert.deepEqual(
      result.results.map((item) => item.status),
      ["sent", "sent"],
    );
    assert.deepEqual(box.recorded, ["anna@dive.test", "bo@dive.test"]);
    assert.deepEqual(
      box.rows.map((row) => row.status),
      ["sent", "sent"],
    );
  });

  it("dry run logs the text and does not call the sender", async () => {
    const box = harness();
    box.deps.send = async () => {
      throw new Error("dry run must not send");
    };
    const result = await runOutreachBatch(
      { ...base, dryRun: true, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(result.results[0]?.status, "dry_run");
    assert.match(result.results[0]?.text ?? "", /Hi Anna/);
    assert.equal(box.approvals.length, 0);
    assert.equal(box.recorded.length, 0);
    assert.equal(box.rows[0]?.from_header, OUTREACH_FROM_HEADER);
    assert.equal(box.rows[0]?.reply_to, OUTREACH_REPLY_TO);
  });

  it("skips a repeated recipient and subject in the same campaign unless forced", async () => {
    const box = harness();
    const first = await runOutreachBatch(
      { ...base, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(first.results[0]?.status, "sent");

    const second = await runOutreachBatch(
      { ...base, recipients: [{ email: "Anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(second.results[0]?.status, "skipped");
    assert.equal(box.sent.length, 1);

    const forced = await runOutreachBatch(
      { ...base, force: true, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(forced.results[0]?.status, "sent");
    assert.equal(box.sent.length, 2);
  });

  it("skips a duplicate inside one batch even when force is on", async () => {
    const box = harness();
    const result = await runOutreachBatch(
      {
        ...base,
        force: true,
        recipients: [
          { email: "anna@dive.test", name: "Anna" },
          { email: "anna@dive.test", name: "Anna" },
        ],
      },
      box.deps,
    );
    assert.deepEqual(
      result.results.map((item) => item.status),
      ["sent", "skipped"],
    );
    assert.equal(box.sent.length, 1);
  });

  it("blocks a same-day hello@ repeat unless force records go-ahead", async () => {
    const box = harness();
    box.setGuard(() => ({ ok: false, error: OUTREACH_HELLO_SAME_DAY_BLOCKED }));
    const blocked = await runOutreachBatch(
      { ...base, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(blocked.results[0]?.status, "blocked");
    assert.equal(box.sent.length, 0);
    assert.equal(box.approvals.length, 0);

    const forced = await runOutreachBatch(
      { ...base, force: true, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(forced.results[0]?.status, "sent");
    assert.deepEqual(box.approvals, ["anna@dive.test"]);
    assert.equal(box.sent.length, 1);
  });

  it("does not send when the hello@ guard cannot be checked", async () => {
    const box = harness();
    box.setGuard(() => ({ ok: false, error: OUTREACH_HELLO_GUARD_UNAVAILABLE }));
    const result = await runOutreachBatch(
      { ...base, force: true, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(result.results[0]?.status, "blocked");
    assert.equal(box.sent.length, 0);
    assert.equal(box.approvals.length, 0);
  });

  it("keeps going after one recipient fails", async () => {
    const box = harness();
    const original = box.deps.send;
    box.deps.send = async (message) => {
      if (message.to === "anna@dive.test") throw new Error("mailbox full");
      return original(message);
    };
    const result = await runOutreachBatch(
      {
        ...base,
        recipients: [
          { email: "anna@dive.test", name: "Anna" },
          { email: "bo@dive.test", name: "Bo" },
        ],
      },
      box.deps,
    );
    assert.equal(result.results[0]?.status, "failed");
    assert.match(result.results[0]?.error ?? "", /mailbox full/);
    assert.equal(result.results[1]?.status, "sent");
    assert.deepEqual(
      box.sent.map((message) => message.to),
      ["bo@dive.test"],
    );
    assert.equal(box.rows[0]?.status, "failed");
  });

  it("logs a failure when the hello@ guard lookup throws", async () => {
    const box = harness();
    box.deps.checkHelloGuard = async () => {
      throw new Error("guard down");
    };
    const result = await runOutreachBatch(
      { ...base, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(result.results[0]?.status, "failed");
    assert.match(result.results[0]?.error ?? "", /guard down/);
    assert.equal(box.sent.length, 0);
    assert.equal(box.rows[0]?.status, "failed");
  });

  it("treats a unique-index clash as a skipped send", async () => {
    const box = harness({ clashOnSending: true });
    const result = await runOutreachBatch(
      { ...base, recipients: [{ email: "anna@dive.test", name: "Anna" }] },
      box.deps,
    );
    assert.equal(result.results[0]?.status, "skipped");
    assert.equal(box.sent.length, 0);
    assert.equal(box.rows[0]?.status, "skipped");
  });

  it("sets one recipient and reply headers without a shared To", async () => {
    const box = harness();
    const remembered: { logId: string; rfcMessageId: string; inReplyTo: string | null }[] = [];
    box.deps.rememberMessageId = async (input) => {
      remembered.push(input);
    };
    const result = await runOutreachBatch(
      {
        ...base,
        reply: {
          toEmail: "anna@dive.test",
          inReplyTo: "<reply-1@dive.test>",
          references: "<outreach.old@doneunder.ai> <reply-1@dive.test>",
        },
        recipients: [
          { email: "anna@dive.test", name: "Anna" },
          { email: "bo@dive.test", name: "Bo" },
        ],
      },
      box.deps,
    );
    assert.deepEqual(
      result.results.map((item) => item.status),
      ["sent", "sent"],
    );
    assert.deepEqual(
      box.sent.map((message) => message.to),
      ["anna@dive.test", "bo@dive.test"],
    );
    assert.equal(box.sent[0]?.headers?.["In-Reply-To"], "<reply-1@dive.test>");
    assert.match(box.sent[0]?.headers?.["Message-ID"] ?? "", /^<outreach\.[0-9a-f-]+@doneunder\.ai>$/i);
    assert.equal(box.sent[1]?.headers?.["In-Reply-To"], undefined);
    assert.equal(box.sent[0]?.to.includes(","), false);
    assert.equal(remembered.length, 2);
    assert.equal(remembered[0]?.inReplyTo, "<reply-1@dive.test>");
    assert.equal(remembered[1]?.inReplyTo, null);
  });
});
