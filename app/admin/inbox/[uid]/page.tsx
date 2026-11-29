import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requireAdmin } from "@/lib/admin-access";
import { openInboxMessage } from "@/lib/inbox-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Message | doneunder.ai",
  robots: { index: false, follow: false },
};

function formatWhen(value: string | null) {
  if (!value) return "Unknown date";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-GB", { timeZone: "Europe/Berlin", hour12: false });
}

export default async function AdminInboxMessagePage({ params }: { params: Promise<{ uid: string }> }) {
  const { uid: uidRaw } = await params;
  const admin = await requireAdmin();
  if (!admin.ok) {
    if (admin.status === 401) redirect(`/login?next=${encodeURIComponent(`/admin/inbox/${uidRaw}`)}`);
    notFound();
  }
  if (!/^\d{1,12}$/.test(uidRaw)) notFound();

  const { message, warning } = await openInboxMessage(Number(uidRaw));
  if (!message) {
    if (warning) {
      return (
        <main className="mx-auto w-full max-w-3xl space-y-4 px-4 py-10">
          <p className="text-sm text-warning">{warning}</p>
          <Link href="/admin/inbox" className="underline">
            Back to inbox
          </Link>
        </main>
      );
    }
    notFound();
  }

  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-10">
      <p className="space-x-3 text-sm text-muted-foreground">
        <Link href="/admin/inbox" className="underline">
          Inbox
        </Link>
        <Link href="/admin/outreach" className="underline">
          Outreach
        </Link>
      </p>
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{message.subject || "(no subject)"}</h1>
        <p className="text-sm">
          {message.fromName ? `${message.fromName} ` : ""}
          &lt;{message.fromEmail}&gt;
        </p>
        <p className="text-sm text-muted-foreground">{formatWhen(message.receivedAt)}</p>
      </header>
      {message.outreach.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {message.outreach.map((item) => (
            <li key={item.id}>
              <Link href={`/admin/outreach#outreach-${item.id}`} className="underline">
                {item.reason === "message-id" ? "Reply to" : "Same address as"} {item.subject || "outreach"}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      <p>
        <Link
          href={`/admin/outreach?replyUid=${message.imapUid}`}
          className="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
        >
          Reply
        </Link>
      </p>
      <pre className="whitespace-pre-wrap rounded-lg border border-border bg-card p-4 font-sans text-sm">{message.bodyText || "(empty message)"}</pre>
    </main>
  );
}
