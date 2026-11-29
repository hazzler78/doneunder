import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requireAdmin } from "@/lib/admin-access";
import { readInbox } from "@/lib/inbox-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

export const metadata: Metadata = {
  title: "Inbox | doneunder.ai",
  robots: { index: false, follow: false },
};

function formatWhen(value: string | null) {
  if (!value) return "–";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-GB", { timeZone: "Europe/Berlin", hour12: false });
}

export default async function AdminInboxPage() {
  const admin = await requireAdmin();
  if (!admin.ok) {
    if (admin.status === 401) redirect(`/login?next=${encodeURIComponent("/admin/inbox")}`);
    notFound();
  }

  const result = await readInbox(null);
  if ("status" in result) notFound();

  return (
    <main className="mx-auto w-full max-w-5xl space-y-6 px-4 py-10">
      <div className="space-y-2">
        <p className="space-x-3 text-sm text-muted-foreground">
          <Link href="/dashboard/admin" className="underline">
            Admin
          </Link>
          <Link href="/admin/outreach" className="underline">
            Outreach
          </Link>
        </p>
        <h1 className="text-3xl font-bold">hello@ inbox</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Recent mail from the hello@doneunder.ai mailbox at one.com. Nothing on this page deletes or moves a message.
          Opening one marks it seen.
        </p>
      </div>
      {result.warning ? <p className="text-sm text-warning">{result.warning}</p> : null}
      {result.reason ? <p className="font-mono text-xs text-muted-foreground">{result.reason}</p> : null}
      {result.messages.length === 0 ? (
        <p className="text-sm text-muted-foreground">No messages in the saved inbox yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b text-left">
                <th className="py-2 pr-3">When (Berlin)</th>
                <th className="pr-3">From</th>
                <th className="pr-3">Subject</th>
                <th>Snippet</th>
              </tr>
            </thead>
            <tbody>
              {result.messages.map((message) => (
                <tr key={`${message.uidValidity}-${message.imapUid}`} className="border-b align-top">
                  <td className="py-2 pr-3 whitespace-nowrap">{formatWhen(message.receivedAt)}</td>
                  <td className="pr-3">
                    {message.unread ? <span className="mr-1 font-semibold">●</span> : null}
                    {message.fromName ? `${message.fromName} ` : ""}
                    <span className="text-muted-foreground">{message.fromEmail}</span>
                  </td>
                  <td className="pr-3">
                    <Link href={`/admin/inbox/${message.imapUid}`} className="underline">
                      {message.subject || "(no subject)"}
                    </Link>
                    {message.outreach.length > 0 ? (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {message.outreach[0]?.reason === "message-id" ? "Reply to outreach" : "Same address as outreach"}
                      </p>
                    ) : null}
                  </td>
                  <td className="max-w-md text-muted-foreground">{message.snippet}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
