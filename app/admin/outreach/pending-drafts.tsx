"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function PendingDrafts({
  drafts,
}: {
  drafts: {
    id: string;
    created_at: string;
    campaign: string;
    subject: string;
    body: string;
    recipients: { email: string; name: string | null }[];
  }[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  if (drafts.length === 0) return null;

  async function discard(id: string) {
    setBusy(id);
    try {
      await fetch("/api/admin/outreach/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">Pending drafts</h2>
      <p className="text-sm text-muted-foreground">Saved by the connector. Nothing here has been sent.</p>
      <ul className="space-y-3">
        {drafts.map((draft) => (
          <li key={draft.id} className="space-y-2 rounded-lg border border-border p-3 text-sm">
            <p className="font-medium">{draft.subject}</p>
            <p className="text-muted-foreground">
              {draft.campaign} · {draft.recipients.map((person) => person.email).join(", ")}
            </p>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-sans text-xs">{draft.body}</pre>
            <div className="flex gap-2">
              <Link href={`/admin/outreach?draft=${draft.id}`} className="underline">
                Load into composer
              </Link>
              <Button type="button" variant="ghost" disabled={busy === draft.id} onClick={() => discard(draft.id)}>
                Discard
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
