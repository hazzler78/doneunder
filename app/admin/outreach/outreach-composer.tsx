"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { OutreachReplyPrefill } from "@/lib/inbox-format";
import {
  OUTREACH_FROM_HEADER,
  OUTREACH_LIMITS,
  OUTREACH_REPLY_TO,
  buildOutreachAttempts,
  normalizeCampaignTag,
  parseRecipientLines,
  type OutreachRecipientResult,
} from "@/lib/outreach-mail";

const inputClass = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";

type Row = {
  key: string;
  email: string;
  name: string;
  subject: string;
  body: string;
  custom: boolean;
};

type Outcome =
  | {
      ok: true;
      note: string;
      campaign: string;
      delivery: "dry_run" | "send";
      results: OutreachRecipientResult[];
    }
  | { ok: false; error: string };

function blankRow(key: string): Row {
  return { key, email: "", name: "", subject: "", body: "", custom: false };
}

function rowIsBlank(row: Row) {
  return !row.email.trim() && !row.name.trim() && !row.subject.trim() && !row.body.trim();
}

export function OutreachComposer({
  liveSendAvailable,
  prefill = null,
  draft = null,
}: {
  liveSendAvailable: boolean;
  prefill?: OutreachReplyPrefill | null;
  draft?: {
    id: string;
    campaign: string;
    subject: string;
    body: string;
    recipients: { email: string; name: string | null }[];
  } | null;
}) {
  const router = useRouter();
  const starting = draft?.recipients?.length
    ? draft.recipients
    : prefill?.email
      ? [{ email: prefill.email, name: prefill.name }]
      : [];
  const nextKey = useRef(Math.max(2, starting.length + 1));
  const inflight = useRef(false);
  const replyRef = useRef(prefill);
  const draftIdRef = useRef(draft?.id ?? null);
  const [campaign, setCampaign] = useState(draft?.campaign ?? prefill?.campaign ?? "");
  const [subjectTemplate, setSubjectTemplate] = useState(draft?.subject ?? prefill?.subject ?? "");
  const [bodyTemplate, setBodyTemplate] = useState(draft?.body ?? prefill?.body ?? "");
  const [rows, setRows] = useState<Row[]>(
    starting.length
      ? starting.map((recipient, index) => ({
          ...blankRow(`row-${index + 1}`),
          email: recipient.email,
          name: recipient.name ?? "",
        }))
      : [blankRow("row-1")],
  );
  const [paste, setPaste] = useState("");
  const [dryRun, setDryRun] = useState(true);
  const [force, setForce] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const filled = rows.filter((row) => !rowIsBlank(row));
  const attempts = buildOutreachAttempts({
    recipients: filled.map((row) => ({
      email: row.email,
      name: row.name,
      subject: row.custom ? row.subject : "",
      body: row.custom ? row.body : "",
    })),
    subjectTemplate,
    bodyTemplate,
  });
  const ready = attempts.filter((attempt) => attempt.ok);
  const problems = attempts.filter((attempt) => !attempt.ok);
  const willDryRun = dryRun || !liveSendAvailable;
  const canConfirm = ready.length > 0 && problems.length === 0 && !sending;

  function markDirty() {
    setConfirmed(false);
    setOutcome(null);
  }

  function updateRow(key: string, patch: Partial<Row>) {
    markDirty();
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function addPasted() {
    const parsed = parseRecipientLines(paste);
    if (parsed.length === 0) return;
    markDirty();
    setRows((current) => [
      ...current.filter((row) => !rowIsBlank(row)),
      ...parsed.map((recipient) => ({
        ...blankRow(`row-${nextKey.current++}`),
        email: recipient.email,
        name: recipient.name ?? "",
      })),
    ]);
    setPaste("");
  }

  async function onSend() {
    if (inflight.current || !confirmed || !canConfirm) return;
    inflight.current = true;
    setSending(true);
    setOutcome(null);
    try {
      const response = await fetch("/api/admin/outreach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          campaign,
          subjectTemplate,
          bodyTemplate,
          recipients: filled.map((row) => ({
            email: row.email,
            name: row.name,
            subject: row.custom ? row.subject : "",
            body: row.custom ? row.body : "",
          })),
          dryRun: willDryRun,
          force,
          confirm: true,
          draftId: draftIdRef.current ?? undefined,
          reply: replyRef.current?.inReplyTo
            ? {
                toEmail: replyRef.current.email,
                inReplyTo: replyRef.current.inReplyTo,
                references: replyRef.current.references ?? "",
              }
            : undefined,
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | (Outcome & { error?: string })
        | { error?: string }
        | null;
      if (response.status === 401) {
        window.location.href = `/login?next=${encodeURIComponent("/admin/outreach")}`;
        return;
      }
      if (!response.ok || !data || !("ok" in data) || data.ok !== true) {
        setOutcome({ ok: false, error: data && "error" in data && data.error ? data.error : "Could not send." });
        return;
      }
      setOutcome(data);
      setConfirmed(false);
      router.refresh();
    } finally {
      inflight.current = false;
      setSending(false);
    }
  }

  return (
    <div className="space-y-8">
      {draft ? (
        <p className="text-sm text-muted-foreground">
          This is an unsent draft. Check the preview and confirm before anyone is emailed.
        </p>
      ) : null}
      {prefill ? (
        <p className="text-sm text-muted-foreground">
          Replying to {prefill.name ? `${prefill.name} ` : ""}
          &lt;{prefill.email}&gt;. The preview still has to be confirmed before anything is sent.
        </p>
      ) : null}
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">1. Write</h2>
        <label className="block space-y-1 text-sm">
          <span>Campaign tag</span>
          <input
            className={inputClass}
            value={campaign}
            maxLength={80}
            placeholder="diver-heads-up"
            onChange={(event) => {
              markDirty();
              setCampaign(event.target.value);
            }}
          />
          <span className="text-muted-foreground">
            Stored as <span className="font-mono">{normalizeCampaignTag(campaign)}</span>. The same recipient and
            subject in this campaign is skipped unless you tick send anyway.
          </span>
        </label>
        <label className="block space-y-1 text-sm">
          <span>Subject template</span>
          <input
            className={inputClass}
            value={subjectTemplate}
            maxLength={OUTREACH_LIMITS.subject}
            placeholder="Quick note, {{name}}"
            onChange={(event) => {
              markDirty();
              setSubjectTemplate(event.target.value);
            }}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span>Body template</span>
          <textarea
            className={`${inputClass} min-h-36`}
            value={bodyTemplate}
            maxLength={OUTREACH_LIMITS.body}
            placeholder={"Hi {{name}},\n\n..."}
            onChange={(event) => {
              markDirty();
              setBodyTemplate(event.target.value);
            }}
          />
        </label>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">2. Recipients</h2>
        <label className="block space-y-1 text-sm">
          <span>Paste a list</span>
          <textarea
            className={`${inputClass} min-h-24 font-mono`}
            value={paste}
            placeholder={"anna@example.com, Anna\nBob <bob@example.com>"}
            onChange={(event) => setPaste(event.target.value)}
          />
        </label>
        <Button type="button" variant="secondary" onClick={addPasted} disabled={!paste.trim()}>
          Add these recipients
        </Button>

        <ul className="space-y-4">
          {rows.map((row, index) => (
            <li key={row.key} className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-48 flex-1 space-y-1 text-sm">
                  <span>Email</span>
                  <input
                    className={inputClass}
                    type="email"
                    autoComplete="off"
                    value={row.email}
                    onChange={(event) => updateRow(row.key, { email: event.target.value })}
                  />
                </label>
                <label className="min-w-40 flex-1 space-y-1 text-sm">
                  <span>Name (optional)</span>
                  <input
                    className={inputClass}
                    value={row.name}
                    maxLength={OUTREACH_LIMITS.name}
                    onChange={(event) => updateRow(row.key, { name: event.target.value })}
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    markDirty();
                    setRows((current) => current.filter((item) => item.key !== row.key));
                  }}
                >
                  Remove
                </Button>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={row.custom}
                  onChange={(event) => updateRow(row.key, { custom: event.target.checked })}
                />
                <span>Own subject and body for recipient {index + 1}</span>
              </label>
              {row.custom ? (
                <div className="space-y-2">
                  <label className="block space-y-1 text-sm">
                    <span>Subject</span>
                    <input
                      className={inputClass}
                      value={row.subject}
                      maxLength={OUTREACH_LIMITS.subject}
                      onChange={(event) => updateRow(row.key, { subject: event.target.value })}
                    />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span>Body</span>
                    <textarea
                      className={`${inputClass} min-h-28`}
                      value={row.body}
                      maxLength={OUTREACH_LIMITS.body}
                      onChange={(event) => updateRow(row.key, { body: event.target.value })}
                    />
                  </label>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            markDirty();
            setRows((current) => [...current, blankRow(`row-${nextKey.current++}`)]);
          }}
          disabled={rows.length >= OUTREACH_LIMITS.recipients}
        >
          Add recipient
        </Button>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">3. Preview</h2>
        <p className="text-sm text-muted-foreground">
          From {OUTREACH_FROM_HEADER}. Reply-To {OUTREACH_REPLY_TO}. This is the plain text each person would receive.
        </p>
        {filled.length === 0 ? <p className="text-sm text-muted-foreground">Add at least one recipient.</p> : null}
        {problems.map((problem, index) => (
          <p key={`problem-${index}`} className="text-sm text-warning">
            {problem.toEmail}: {problem.error}
          </p>
        ))}
        {ready.map((message, index) => (
          <article key={`ready-${index}`} className="space-y-1 rounded-lg border border-border p-3">
            <p className="text-sm">
              <span className="text-muted-foreground">To </span>
              {message.toName ? `${message.toName} ` : null}
              &lt;{message.toEmail}&gt;
            </p>
            <p className="text-sm font-medium">{message.subject}</p>
            <pre className="whitespace-pre-wrap font-sans text-sm">{message.text}</pre>
          </article>
        ))}
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">4. Confirm</h2>
        {!liveSendAvailable ? (
          <p className="text-sm text-warning">
            This server will only log a dry run. Production sends when the dry-run box is off. A dev server also needs
            OUTREACH_EMAIL_ALLOW_SEND=1.
          </p>
        ) : (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={dryRun}
              onChange={(event) => {
                markDirty();
                setDryRun(event.target.checked);
              }}
            />
            <span>Dry run. Write the log and do not call Resend.</span>
          </label>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={force}
            onChange={(event) => {
              markDirty();
              setForce(event.target.checked);
            }}
          />
          <span>
            Send anyway if this campaign already sent the same subject to this person, or if they already got a hello@
            email today. That records your go-ahead for the rest of today (Europe/Berlin), which also allows other
            hello@ mail to them today. A duplicate inside this list is still skipped.
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={confirmed}
            disabled={!canConfirm}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>
            {willDryRun
              ? `I have read the preview for ${ready.length} ${ready.length === 1 ? "person" : "people"}. Log it and do not email anyone.`
              : `I have read the preview. Send ${ready.length} separate ${ready.length === 1 ? "email" : "emails"} from ${OUTREACH_FROM_HEADER}.`}
          </span>
        </label>
        <Button type="button" onClick={onSend} disabled={!confirmed || !canConfirm || sending}>
          {sending ? "Working…" : willDryRun ? "Log dry run" : `Send ${ready.length}`}
        </Button>
        {outcome && !outcome.ok ? <p className="text-sm text-warning">{outcome.error}</p> : null}
        {outcome && outcome.ok ? (
          <div className="space-y-2 text-sm">
            <p>{outcome.note}</p>
            <p className="text-muted-foreground">Campaign {outcome.campaign}</p>
            <ul className="space-y-1">
              {outcome.results.map((result, index) => (
                <li key={`result-${index}`}>
                  <span className="font-mono">{result.toEmail}</span> {result.status}
                  {result.resendId ? ` (${result.resendId})` : ""}
                  {result.error ? ` — ${result.error}` : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
    </div>
  );
}
