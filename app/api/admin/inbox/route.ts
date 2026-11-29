import { NextResponse } from "next/server";
import { inboxApiMessage, authorizeInboxRequest, readInbox } from "@/lib/inbox-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Read-only hello@ inbox. Admin session or INBOX_READ_TOKEN. Cannot send mail. */
export async function GET(req: Request) {
  const auth = await authorizeInboxRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const since = new URL(req.url).searchParams.get("since");
  const result = await readInbox(since);
  if ("status" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json({
    ok: true,
    configured: result.configured,
    stale: result.stale,
    warning: result.warning,
    reason: result.reason,
    messages: result.messages.map(inboxApiMessage),
  });
}
