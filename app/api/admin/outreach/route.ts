import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/admin-access";
import { markOutreachDraftSent } from "@/lib/outreach-drafts";
import { executeAdminOutreach } from "@/lib/outreach-send";
import { OUTREACH_LIMITS, outreachDeliveryNote } from "@/lib/outreach-mail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const recipientSchema = z.object({
  email: z.string().max(400).optional().default(""),
  name: z.string().max(200).optional().default(""),
  subject: z.string().max(OUTREACH_LIMITS.subject).optional().default(""),
  body: z.string().max(OUTREACH_LIMITS.body).optional().default(""),
});

const requestSchema = z.object({
  campaign: z.string().max(80).optional().default(""),
  subjectTemplate: z.string().max(OUTREACH_LIMITS.subject).optional().default(""),
  bodyTemplate: z.string().max(OUTREACH_LIMITS.body).optional().default(""),
  recipients: z.array(recipientSchema).min(1).max(OUTREACH_LIMITS.recipients),
  dryRun: z.boolean().optional().default(true),
  force: z.boolean().optional().default(false),
  confirm: z.literal(true),
  reply: z
    .object({
      toEmail: z.string().max(400),
      inReplyTo: z.string().max(998),
      references: z.string().max(4000).optional().default(""),
    })
    .optional(),
  draftId: z.string().uuid().optional(),
});

function clientError(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : "";
  if (/outreach_emails|schema cache|hello_outbound/i.test(message)) {
    return {
      status: 503,
      error: "Apply supabase/migrations/027_outreach_emails.sql in the Supabase SQL editor, then try again.",
    };
  }
  if (/service role|email_not_configured|RESEND_API_KEY/i.test(message)) {
    return { status: 503, error: "Email or the Supabase service role is not configured on the server." };
  }
  return { status: 500, error: "Could not send outreach." };
}

export async function POST(req: Request) {
  try {
    const admin = await requireAdmin();
    if (!admin.ok) {
      const error = admin.status === 401 ? "Unauthorized." : "Forbidden.";
      return NextResponse.json({ error }, { status: admin.status });
    }

    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
    }

    const parsed = requestSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Check the recipients and tick the confirmation before sending." },
        { status: 400 },
      );
    }

    const result = await executeAdminOutreach({
      sentBy: admin.userId,
      campaign: parsed.data.campaign,
      subjectTemplate: parsed.data.subjectTemplate,
      bodyTemplate: parsed.data.bodyTemplate,
      recipients: parsed.data.recipients,
      dryRun: parsed.data.dryRun,
      force: parsed.data.force,
      reply: parsed.data.reply,
    });

    if (parsed.data.draftId && result.results.some((item) => item.status === "sent")) {
      await markOutreachDraftSent(parsed.data.draftId);
    }

    return NextResponse.json({
      ok: true,
      note: outreachDeliveryNote(result.deliveryReason),
      ...result,
    });
  } catch (error) {
    console.error("[admin-outreach] request failed", error);
    const body = clientError(error);
    return NextResponse.json({ error: body.error }, { status: body.status });
  }
}
