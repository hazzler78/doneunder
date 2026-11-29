import { prepareOutboundEmailBody } from "@/lib/email-body";
import { CONTACT_EMAIL } from "@/lib/site";

/** Visible From header for hand-written admin mail. Automated mail keeps RESEND_FROM_EMAIL. */
export const OUTREACH_FROM_HEADER = "Mikael Söderberg <hello@doneunder.ai>";
export const OUTREACH_REPLY_TO = CONTACT_EMAIL;

/** Must stay equal to lib/hello-email-guard HELLO_SAME_DAY_BLOCKED. */
export const OUTREACH_HELLO_SAME_DAY_BLOCKED = "hello_same_day_send_blocked";
/** Must stay equal to lib/hello-email-guard HELLO_GUARD_UNAVAILABLE. */
export const OUTREACH_HELLO_GUARD_UNAVAILABLE = "hello_send_guard_unavailable";

export const OUTREACH_LIMITS = {
  recipients: 30,
  subject: 200,
  body: 8000,
  name: 120,
  campaign: 64,
  email: 320,
} as const;

export type OutreachDraftRecipient = {
  email: string;
  name?: string | null;
  subject?: string | null;
  body?: string | null;
};

export type OutreachStatus = "sending" | "sent" | "dry_run" | "skipped" | "blocked" | "failed";

export type OutreachAttempt =
  | {
      ok: true;
      toEmail: string;
      toName: string | null;
      subject: string;
      text: string;
      html: string;
    }
  | {
      ok: false;
      toEmail: string;
      toName: string | null;
      subject: string;
      text: string;
      error: string;
    };

export type OutreachLogInsert = {
  sent_by: string | null;
  to_email: string;
  to_name: string | null;
  subject: string;
  body: string;
  from_header: string;
  reply_to: string;
  resend_id: string | null;
  status: OutreachStatus;
  error: string | null;
  campaign: string;
  forced: boolean;
};

export type OutreachLogPatch = {
  status: OutreachStatus;
  error: string | null;
  resend_id?: string | null;
};

export type OutreachTransportMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
};

export type OutreachReplyHeaders = {
  toEmail: string;
  inReplyTo: string;
  references?: string | null;
};

export type OutreachSendDeps = {
  findSuccessfulDuplicate: (key: { campaign: string; toEmail: string; subject: string }) => Promise<boolean>;
  insertLog: (row: OutreachLogInsert) => Promise<{ id: string | null; duplicate: boolean }>;
  updateLog: (id: string, patch: OutreachLogPatch) => Promise<void>;
  checkHelloGuard: (input: { to: string; subject: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  approveSameDayHello: (to: string) => Promise<void>;
  recordHelloSent: (input: { to: string; subject: string; resendId: string }) => Promise<void>;
  rememberMessageId?: (input: {
    logId: string;
    rfcMessageId: string;
    inReplyTo: string | null;
    references: string | null;
  }) => Promise<void>;
  send: (message: OutreachTransportMessage) => Promise<{ id: string; rfcMessageId?: string | null }>;
};

export type OutreachRecipientResult = {
  toEmail: string;
  toName: string | null;
  subject: string;
  text: string;
  status: Exclude<OutreachStatus, "sending">;
  resendId: string | null;
  error: string | null;
  logId: string | null;
};

export type OutreachBatchResult = {
  delivery: "dry_run" | "send";
  campaign: string;
  from: string;
  replyTo: string;
  results: OutreachRecipientResult[];
};

const NAME_TOKEN = /\{\{\s*name\s*\}\}/gi;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeOutreachEmail(value: string): string {
  const stripped = value.replace(/^["']|["']$/g, "").trim();
  const match = stripped.match(/<([^>]+)>/);
  return (match?.[1] ?? stripped).trim().toLowerCase();
}

export function normalizeCampaignTag(value: string | null | undefined): string {
  const slug = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, OUTREACH_LIMITS.campaign);
  return slug || "adhoc";
}

export function applyNamePlaceholder(template: string, name: string | null | undefined): string {
  return template.replace(NAME_TOKEN, (name ?? "").trim());
}

function singleLine(value: string, max: number): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function clipError(message: string): string {
  const text = message.replace(/\s+/g, " ").trim();
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

export function parseRecipientLines(raw: string): OutreachDraftRecipient[] {
  const rows: OutreachDraftRecipient[] = [];
  for (const line of raw.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const angle = trimmed.match(/^(.*)<([^>]+)>\s*$/);
    if (angle) {
      rows.push({ name: singleLine(angle[1] ?? "", OUTREACH_LIMITS.name), email: angle[2] ?? "" });
      continue;
    }

    const parts = trimmed
      .split(/[,;\t|]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      rows.push({ email: parts[0] ?? "", name: "" });
      continue;
    }

    const first = parts[0] ?? "";
    const last = parts[parts.length - 1] ?? "";
    if (first.includes("@")) {
      rows.push({ email: first, name: singleLine(parts.slice(1).join(" "), OUTREACH_LIMITS.name) });
    } else if (last.includes("@")) {
      rows.push({
        email: last,
        name: singleLine(parts.slice(0, -1).join(" "), OUTREACH_LIMITS.name),
      });
    } else {
      rows.push({ email: first, name: singleLine(parts.slice(1).join(" "), OUTREACH_LIMITS.name) });
    }
  }
  return rows;
}

export function buildOutreachAttempts(input: {
  recipients: OutreachDraftRecipient[];
  subjectTemplate?: string | null;
  bodyTemplate?: string | null;
}): OutreachAttempt[] {
  const subjectTemplate = input.subjectTemplate ?? "";
  const bodyTemplate = input.bodyTemplate ?? "";

  return input.recipients.map((recipient) => {
    const toEmail = normalizeOutreachEmail(recipient.email ?? "");
    const toName = singleLine(recipient.name ?? "", OUTREACH_LIMITS.name) || null;
    const subjectSource = (recipient.subject ?? "").trim() ? recipient.subject ?? "" : subjectTemplate;
    const bodySource = (recipient.body ?? "").trim() ? recipient.body ?? "" : bodyTemplate;
    const subject = singleLine(applyNamePlaceholder(subjectSource, toName), OUTREACH_LIMITS.subject);
    const personalizedBody = applyNamePlaceholder(bodySource, toName).slice(0, OUTREACH_LIMITS.body);
    const prepared = prepareOutboundEmailBody(personalizedBody);
    const text = prepared.text;

    if (!toEmail || !EMAIL_RE.test(toEmail) || toEmail.length > OUTREACH_LIMITS.email || toEmail.includes(",")) {
      return {
        ok: false as const,
        toEmail: toEmail || "(invalid)",
        toName,
        subject,
        text,
        error: "Enter one valid email address for this recipient.",
      };
    }
    if (!subject) {
      return {
        ok: false as const,
        toEmail,
        toName,
        subject,
        text,
        error: "Subject is empty. Add a subject template or a subject for this person.",
      };
    }
    if (!text) {
      return {
        ok: false as const,
        toEmail,
        toName,
        subject,
        text,
        error: "Body is empty. Add a body template or a body for this person.",
      };
    }

    return {
      ok: true as const,
      toEmail,
      toName,
      subject,
      text,
      html: prepared.html,
    };
  });
}

/** Resend payload for exactly one recipient. Throws if `to` is not a single address. */
export function outreachResendPayload(message: OutreachTransportMessage) {
  const to = normalizeOutreachEmail(message.to);
  if (!EMAIL_RE.test(to) || to.includes(",")) {
    throw new Error("Refusing to send outreach to more than one recipient.");
  }
  const headers = message.headers && Object.keys(message.headers).length > 0 ? message.headers : undefined;
  return {
    from: OUTREACH_FROM_HEADER,
    to: [to] as [string],
    replyTo: OUTREACH_REPLY_TO,
    subject: message.subject,
    text: message.text,
    html: message.html,
    headers,
  };
}

export type OutreachDeliveryReason = "requested" | "test" | "non_production" | "env_flag" | "live";

export type OutreachEnv = {
  NODE_ENV?: string;
  OUTREACH_EMAIL_DRY_RUN?: string;
  OUTREACH_EMAIL_ALLOW_SEND?: string;
};

export function isOutreachDryRunEnv(env: OutreachEnv = process.env): boolean {
  const flag = (env.OUTREACH_EMAIL_DRY_RUN || "").trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes" || flag === "on";
}

/**
 * Real Resend calls happen only in production, with the dry-run box off,
 * and without OUTREACH_EMAIL_DRY_RUN. Tests and `next dev` stay on the log-only path
 * unless OUTREACH_EMAIL_ALLOW_SEND=1 is set on a non-production server.
 */
export function outreachDeliveryDecision(
  requestedDryRun: boolean,
  env: OutreachEnv = process.env,
): {
  mode: "dry_run" | "send";
  reason: OutreachDeliveryReason;
} {
  if (env.NODE_ENV === "test") return { mode: "dry_run", reason: "test" };
  if (requestedDryRun) return { mode: "dry_run", reason: "requested" };
  if (isOutreachDryRunEnv(env)) return { mode: "dry_run", reason: "env_flag" };
  if (env.NODE_ENV !== "production" && env.OUTREACH_EMAIL_ALLOW_SEND !== "1") {
    return { mode: "dry_run", reason: "non_production" };
  }
  return { mode: "send", reason: "live" };
}

export function assertRealOutreachSendAllowed(env: OutreachEnv = process.env): void {
  if (env.NODE_ENV === "test") {
    throw new Error("Refusing to send a real outreach email from tests.");
  }
  if (outreachDeliveryDecision(false, env).mode !== "send") {
    throw new Error("Refusing to send a real outreach email outside a live production send.");
  }
}

export function outreachDeliveryNote(reason: OutreachDeliveryReason): string {
  switch (reason) {
    case "requested":
      return "Dry run. Nothing was sent.";
    case "test":
      return "Test run. Nothing was sent.";
    case "env_flag":
      return "OUTREACH_EMAIL_DRY_RUN is set, so nothing was sent.";
    case "non_production":
      return "This server is not production, so nothing was sent. Set OUTREACH_EMAIL_ALLOW_SEND=1 only if you mean to send from a dev server.";
    case "live":
      return "Sent through Resend. Each person was a separate email.";
  }
}

function dedupeKey(campaign: string, email: string, subject: string) {
  return `${campaign}\n${email}\n${subject}`;
}

function sameDayBlockMessage(dryRun: boolean, force: boolean): string {
  if (dryRun && force) {
    return "Would send. The hello@ same-day guard would be overridden and your go-ahead recorded for the rest of today (Europe/Berlin). Nothing was sent.";
  }
  if (dryRun) {
    return "Would be blocked: this person already received a hello@ email today (Europe/Berlin). Nothing was sent.";
  }
  if (force) {
    return "Still blocked by the hello@ same-day guard after recording go-ahead. Nothing was sent.";
  }
  return "Blocked: this person already received a hello@ email today (Europe/Berlin). Tick send anyway to record your go-ahead and send.";
}

function guardFailureMessage(error: string, dryRun: boolean): string {
  if (error === OUTREACH_HELLO_SAME_DAY_BLOCKED) return sameDayBlockMessage(dryRun, false);
  if (error === OUTREACH_HELLO_GUARD_UNAVAILABLE) {
    return dryRun
      ? "Would be blocked: the hello@ same-day guard could not be checked. Nothing was sent."
      : "Blocked: the hello@ same-day guard could not be checked, so nothing was sent.";
  }
  return dryRun ? `Would be blocked: ${error}. Nothing was sent.` : `Blocked: ${error}`;
}

export async function runOutreachBatch(
  input: {
    sentBy: string | null;
    campaign: string;
    subjectTemplate?: string | null;
    bodyTemplate?: string | null;
    recipients: OutreachDraftRecipient[];
    dryRun: boolean;
    force: boolean;
    reply?: OutreachReplyHeaders | null;
  },
  deps: OutreachSendDeps,
): Promise<OutreachBatchResult> {
  const campaign = normalizeCampaignTag(input.campaign);
  const attempts = buildOutreachAttempts(input);
  const results: OutreachRecipientResult[] = [];
  const seen = new Set<string>();

  const logRow = (
    attempt: OutreachAttempt,
    patch: Pick<OutreachLogInsert, "status" | "error" | "resend_id" | "forced">,
  ): OutreachLogInsert => ({
    sent_by: input.sentBy,
    to_email: attempt.toEmail || "(invalid)",
    to_name: attempt.toName,
    subject: attempt.subject || "(no subject)",
    body: attempt.ok ? attempt.text : attempt.text || "",
    from_header: OUTREACH_FROM_HEADER,
    reply_to: OUTREACH_REPLY_TO,
    resend_id: patch.resend_id,
    status: patch.status,
    error: patch.error,
    campaign,
    forced: patch.forced,
  });

  async function record(
    attempt: OutreachAttempt,
    patch: Pick<OutreachLogInsert, "status" | "error" | "resend_id" | "forced">,
  ): Promise<string | null> {
    try {
      const inserted = await deps.insertLog(logRow(attempt, patch));
      return inserted.id;
    } catch (error) {
      console.error("[admin-outreach] failed to write log", error);
      return null;
    }
  }

  for (const attempt of attempts) {
    let claimedId: string | null = null;
    try {
      if (!attempt.ok) {
        const logId = await record(attempt, {
          status: "failed",
          error: attempt.error,
          resend_id: null,
          forced: false,
        });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "failed",
          resendId: null,
          error: attempt.error,
          logId,
        });
        continue;
      }

      const key = dedupeKey(campaign, attempt.toEmail, attempt.subject);
      if (seen.has(key)) {
        const error = "This recipient and subject is already in this batch, so the duplicate was not sent.";
        const logId = await record(attempt, { status: "skipped", error, resend_id: null, forced: false });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "skipped",
          resendId: null,
          error,
          logId,
        });
        continue;
      }
      seen.add(key);

      if (!input.force) {
        const duplicate = await deps.findSuccessfulDuplicate({
          campaign,
          toEmail: attempt.toEmail,
          subject: attempt.subject,
        });
        if (duplicate) {
          const error =
            "Already sent this subject to this person in the same campaign. Tick send anyway to send another.";
          const logId = await record(attempt, { status: "skipped", error, resend_id: null, forced: false });
          results.push({
            toEmail: attempt.toEmail,
            toName: attempt.toName,
            subject: attempt.subject,
            text: attempt.text,
            status: "skipped",
            resendId: null,
            error,
            logId,
          });
          continue;
        }
      }

      if (input.dryRun) {
        const gate = await deps.checkHelloGuard({ to: attempt.toEmail, subject: attempt.subject });
        let error: string | null = null;
        if (!gate.ok && gate.error === OUTREACH_HELLO_SAME_DAY_BLOCKED && input.force) {
          error = sameDayBlockMessage(true, true);
        } else if (!gate.ok) {
          error = guardFailureMessage(gate.error, true);
        }
        const logId = await record(attempt, {
          status: "dry_run",
          error,
          resend_id: null,
          forced: input.force,
        });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "dry_run",
          resendId: null,
          error,
          logId,
        });
        continue;
      }

      let gate = await deps.checkHelloGuard({ to: attempt.toEmail, subject: attempt.subject });
      if (!gate.ok && gate.error === OUTREACH_HELLO_SAME_DAY_BLOCKED && input.force) {
        await deps.approveSameDayHello(attempt.toEmail);
        gate = await deps.checkHelloGuard({ to: attempt.toEmail, subject: attempt.subject });
      }
      if (!gate.ok) {
        const error = guardFailureMessage(gate.error, false);
        const logId = await record(attempt, {
          status: "blocked",
          error,
          resend_id: null,
          forced: input.force,
        });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "blocked",
          resendId: null,
          error,
          logId,
        });
        continue;
      }

      const claimed = await deps.insertLog(
        logRow(attempt, { status: "sending", error: null, resend_id: null, forced: input.force }),
      );
      claimedId = claimed.id;
      if (claimed.duplicate || !claimed.id) {
        const error = "Another send for this recipient and subject was already in progress.";
        const logId = await record(attempt, { status: "skipped", error, resend_id: null, forced: false });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "skipped",
          resendId: null,
          error,
          logId,
        });
        continue;
      }

      const replyForThis =
        input.reply && normalizeOutreachEmail(input.reply.toEmail) === attempt.toEmail ? input.reply : null;
      const rfcMessageId = `<outreach.${crypto.randomUUID()}@doneunder.ai>`;
      const headers: Record<string, string> = { "Message-ID": rfcMessageId };
      if (replyForThis?.inReplyTo) {
        headers["In-Reply-To"] = replyForThis.inReplyTo;
        headers.References = replyForThis.references?.trim() || replyForThis.inReplyTo;
      }
      let resendId: string;
      let storedMessageId = rfcMessageId;
      try {
        const sent = await deps.send({
          to: attempt.toEmail,
          subject: attempt.subject,
          text: attempt.text,
          html: attempt.html,
          headers,
        });
        resendId = sent.id;
        if (sent.rfcMessageId?.trim()) storedMessageId = sent.rfcMessageId.trim();
      } catch (error) {
        const message = clipError(error instanceof Error ? error.message : "send_failed");
        await deps.updateLog(claimed.id, { status: "failed", error: message, resend_id: null });
        results.push({
          toEmail: attempt.toEmail,
          toName: attempt.toName,
          subject: attempt.subject,
          text: attempt.text,
          status: "failed",
          resendId: null,
          error: message,
          logId: claimed.id,
        });
        continue;
      }

      try {
        await deps.updateLog(claimed.id, { status: "sent", error: null, resend_id: resendId });
      } catch (error) {
        console.error("[admin-outreach] sent but log update failed", error);
      }
      try {
        await deps.recordHelloSent({
          to: attempt.toEmail,
          subject: attempt.subject,
          resendId,
        });
      } catch (error) {
        console.error("[admin-outreach] sent but hello@ guard record failed", error);
      }
      if (deps.rememberMessageId) {
        try {
          await deps.rememberMessageId({
            logId: claimed.id,
            rfcMessageId: storedMessageId,
            inReplyTo: replyForThis?.inReplyTo ?? null,
            references: replyForThis ? headers.References ?? null : null,
          });
        } catch (error) {
          console.error("[admin-outreach] sent but message id was not stored", error);
        }
      }
      results.push({
        toEmail: attempt.toEmail,
        toName: attempt.toName,
        subject: attempt.subject,
        text: attempt.text,
        status: "sent",
        resendId,
        error: null,
        logId: claimed.id,
      });
    } catch (error) {
      const message = clipError(error instanceof Error ? error.message : "outreach_failed");
      let logId = claimedId;
      if (claimedId) {
        try {
          await deps.updateLog(claimedId, { status: "failed", error: message, resend_id: null });
        } catch (updateError) {
          console.error("[admin-outreach] failed to mark send as failed", updateError);
        }
      } else {
        logId = await record(attempt, { status: "failed", error: message, resend_id: null, forced: false });
      }
      results.push({
        toEmail: attempt.toEmail,
        toName: attempt.toName,
        subject: attempt.subject,
        text: attempt.text,
        status: "failed",
        resendId: null,
        error: message,
        logId,
      });
    }
  }

  return {
    delivery: input.dryRun ? "dry_run" : "send",
    campaign,
    from: OUTREACH_FROM_HEADER,
    replyTo: OUTREACH_REPLY_TO,
    results,
  };
}
