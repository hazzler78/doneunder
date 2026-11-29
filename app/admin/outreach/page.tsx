import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { OutreachComposer } from "@/app/admin/outreach/outreach-composer";
import { PendingDrafts } from "@/app/admin/outreach/pending-drafts";
import { requireAdmin } from "@/lib/admin-access";
import { inboxHitsForOutreach, loadOutreachReply } from "@/lib/inbox-service";
import type { MailLink } from "@/lib/inbox-format";
import { outreachDeliveryDecision } from "@/lib/outreach-mail";
import { getOutreachDraft, listPendingOutreachDrafts } from "@/lib/outreach-drafts";
import { listOutreachHistory, type OutreachHistoryRow } from "@/lib/outreach-send";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Outreach | doneunder.ai",
  robots: { index: false, follow: false },
};

function formatWhen(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-GB", { timeZone: "Europe/Berlin", hour12: false });
}

function historyHint(error: string) {
  if (/outreach_emails|schema cache|does not exist|relation/i.test(error)) {
    return "Apply supabase/migrations/027_outreach_emails.sql in the Supabase SQL editor, then reload this page.";
  }
  return "The send log could not be loaded. Sends are unchanged.";
}

export default async function AdminOutreachPage({
  searchParams,
}: {
  searchParams: Promise<{ replyUid?: string; draft?: string }>;
}) {
  const admin = await requireAdmin();
  if (!admin.ok) {
    if (admin.status === 401) redirect(`/login?next=${encodeURIComponent("/admin/outreach")}`);
    notFound();
  }

  const query = await searchParams;
  const [history, prefill, drafts, loadedDraft] = await Promise.all([
    listOutreachHistory(),
    query.replyUid ? loadOutreachReply(query.replyUid) : Promise.resolve(null),
    listPendingOutreachDrafts(),
    query.draft ? getOutreachDraft(query.draft) : Promise.resolve(null),
  ]);
  const inboxHits = await inboxHitsForOutreach(history.rows);
  const liveSendAvailable = outreachDeliveryDecision(false).mode === "send";

  return (
    <main className="mx-auto w-full max-w-5xl space-y-10 px-4 py-10">
      <div className="space-y-2">
        <p className="space-x-3 text-sm text-muted-foreground">
          <Link href="/dashboard/admin" className="underline">
            Admin
          </Link>
          <Link href="/admin/inbox" className="underline">
            Inbox
          </Link>
        </p>
        <h1 className="text-3xl font-bold">Personal outreach</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          One email per person, from Mikael Söderberg &lt;hello@doneunder.ai&gt;, with replies to hello@doneunder.ai.
          A shared template can use {"{{name}}"}. Leave a person&apos;s own subject or body blank to use the template.
        </p>
      </div>

      <PendingDrafts drafts={drafts} />
      <OutreachComposer
        liveSendAvailable={liveSendAvailable}
        prefill={loadedDraft ? null : prefill}
        draft={
          loadedDraft && loadedDraft.status === "pending"
            ? {
                id: loadedDraft.id,
                campaign: loadedDraft.campaign,
                subject: loadedDraft.subject,
                body: loadedDraft.body,
                recipients: loadedDraft.recipients,
              }
            : null
        }
      />
      <History rows={history.rows} error={history.error} inboxHits={inboxHits} />
    </main>
  );
}

function History({
  rows,
  error,
  inboxHits,
}: {
  rows: OutreachHistoryRow[];
  error: string | null;
  inboxHits: Map<string, { uid: number; subject: string; reason: MailLink["reason"] }[]>;
}) {
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">Send history</h2>
      {error ? (
        <p className="text-sm text-warning">
          {historyHint(error)} <span className="text-muted-foreground">{error}</span>
        </p>
      ) : null}
      {rows.length === 0 && !error ? (
        <p className="text-sm text-muted-foreground">No outreach attempts yet.</p>
      ) : null}
      {rows.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b text-left">
                <th className="py-2 pr-3">When (Berlin)</th>
                <th className="pr-3">Campaign</th>
                <th className="pr-3">To</th>
                <th className="pr-3">Subject</th>
                <th className="pr-3">Status</th>
                <th>Resend</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} id={`outreach-${row.id}`} className="border-b align-top">
                  <td className="py-2 pr-3 whitespace-nowrap">{formatWhen(row.created_at)}</td>
                  <td className="pr-3">{row.campaign}</td>
                  <td className="pr-3">
                    {row.to_name ? `${row.to_name} ` : ""}
                    <span className="text-muted-foreground">{row.to_email}</span>
                  </td>
                  <td className="max-w-xs pr-3">
                    <div>{row.subject}</div>
                    <details className="mt-1">
                      <summary className="cursor-pointer text-muted-foreground">Body</summary>
                      <pre className="mt-1 max-w-md whitespace-pre-wrap font-sans text-xs">{row.body}</pre>
                    </details>
                    {row.error ? <p className="mt-1 text-xs text-warning">{row.error}</p> : null}
                    {(inboxHits.get(row.id) ?? []).map((hit) => (
                      <p key={hit.uid} className="mt-1 text-xs">
                        <Link href={`/admin/inbox/${hit.uid}`} className="underline">
                          {hit.reason === "message-id" ? "Reply in inbox" : "Same address in inbox"}
                          {hit.subject ? `: ${hit.subject}` : ""}
                        </Link>
                      </p>
                    ))}
                  </td>
                  <td className="pr-3">{row.status}</td>
                  <td className="font-mono text-xs">{row.resend_id ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
