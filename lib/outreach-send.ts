import "server-only";
import { Resend } from "resend";
import { stripQuotes } from "@/lib/email";
import {
  assertCanSendHelloEmail,
  berlinCalendarDay,
  inspectHelloEmailAllowance,
  recordHelloEmailSent,
} from "@/lib/hello-email-guard";
import {
  OUTREACH_FROM_HEADER,
  assertRealOutreachSendAllowed,
  outreachDeliveryDecision,
  outreachResendPayload,
  runOutreachBatch,
  type OutreachBatchResult,
  type OutreachDeliveryReason,
  type OutreachDraftRecipient,
  type OutreachSendDeps,
  type OutreachTransportMessage,
} from "@/lib/outreach-mail";
import { createServiceSupabaseClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const FEATURE = "admin_outreach";

export type AdminOutreachInput = {
  sentBy: string;
  campaign: string;
  subjectTemplate?: string | null;
  bodyTemplate?: string | null;
  recipients: OutreachDraftRecipient[];
  dryRun: boolean;
  force: boolean;
  reply?: {
    toEmail: string;
    inReplyTo: string;
    references?: string | null;
  } | null;
};

export type AdminOutreachResponse = OutreachBatchResult & {
  deliveryReason: OutreachDeliveryReason;
};

function helloDecision(ok: boolean, error?: string): { ok: true } | { ok: false; error: string } {
  if (ok) return { ok: true };
  return { ok: false, error: error ?? "hello_guard_blocked" };
}

function supabaseDeps(
  supabase: ReturnType<typeof createServiceSupabaseClient>,
  sentBy: string,
  live: boolean,
): Omit<OutreachSendDeps, "send"> {
  return {
    async findSuccessfulDuplicate({ campaign, toEmail, subject }) {
      const { data, error } = await supabase
        .from("outreach_emails")
        .select("id")
        .eq("campaign", campaign)
        .eq("to_email", toEmail)
        .eq("subject", subject)
        .in("status", ["sending", "sent"])
        .limit(1);
      if (error) throw new Error(error.message);
      return (data?.length ?? 0) > 0;
    },
    async insertLog(row) {
      const { data, error } = await supabase.from("outreach_emails").insert(row).select("id").single();
      if (error) {
        if (error.code === "23505" || /duplicate key/i.test(error.message)) {
          return { id: null, duplicate: true };
        }
        throw new Error(error.message);
      }
      const id = typeof data?.id === "string" ? data.id : null;
      return { id, duplicate: false };
    },
    async updateLog(id, patch) {
      const { error } = await supabase.from("outreach_emails").update(patch).eq("id", id);
      if (error) throw new Error(error.message);
    },
    async checkHelloGuard({ to, subject }) {
      const input = { to, from: OUTREACH_FROM_HEADER, subject, feature: FEATURE };
      const decision = live
        ? await assertCanSendHelloEmail(input)
        : await inspectHelloEmailAllowance(input);
      return decision.ok ? helloDecision(true) : helloDecision(false, decision.error);
    },
    async approveSameDayHello(to) {
      const { error } = await supabase.from("hello_outbound_approvals").upsert(
        {
          recipient_email: to,
          day_berlin: berlinCalendarDay(),
          note: "Go-ahead from admin outreach (/admin/outreach)",
          approved_by: sentBy,
        },
        { onConflict: "recipient_email,day_berlin" },
      );
      if (error) throw new Error(error.message);
    },
    async recordHelloSent({ to, subject, resendId }) {
      await recordHelloEmailSent({
        to,
        from: OUTREACH_FROM_HEADER,
        subject,
        feature: FEATURE,
        resendId,
      });
    },
    async rememberMessageId({ logId, rfcMessageId, inReplyTo, references }) {
      const { error } = await supabase.from("outreach_message_ids").upsert(
        {
          outreach_email_id: logId,
          rfc_message_id: rfcMessageId,
          in_reply_to: inReplyTo,
          references_header: references,
        },
        { onConflict: "outreach_email_id" },
      );
      if (error) throw new Error(error.message);
    },
  };
}

export function createResendOutreachSender(): (
  message: OutreachTransportMessage,
) => Promise<{ id: string; rfcMessageId?: string | null }> {
  assertRealOutreachSendAllowed();
  const key = stripQuotes(process.env.RESEND_API_KEY || "");
  if (!key) throw new Error("email_not_configured");
  const resend = new Resend(key);
  return async (message) => {
    const payload = outreachResendPayload(message);
    const { data, error } = await resend.emails.send(payload);
    if (error) throw new Error(error.message);
    const id = data?.id;
    if (!id) throw new Error("Resend did not return an id.");
    let rfcMessageId = message.headers?.["Message-ID"] ?? null;
    try {
      const fetched = await resend.emails.get(id);
      const messageId = fetched.data?.message_id?.trim();
      if (messageId) rfcMessageId = messageId;
    } catch {
      // The send already succeeded. Keep the Message-ID we set on the payload.
    }
    return { id, rfcMessageId };
  };
}

export async function executeAdminOutreach(input: AdminOutreachInput): Promise<AdminOutreachResponse> {
  const decision = outreachDeliveryDecision(input.dryRun);
  const live = decision.mode === "send";
  const supabase = createServiceSupabaseClient();
  const send = live
    ? createResendOutreachSender()
    : async () => {
        throw new Error("Dry run tried to call Resend.");
      };

  const result = await runOutreachBatch(
    { ...input, dryRun: !live },
    { ...supabaseDeps(supabase, input.sentBy, live), send },
  );
  return { ...result, deliveryReason: decision.reason };
}

export type OutreachHistoryRow = {
  id: string;
  created_at: string;
  to_email: string;
  to_name: string | null;
  subject: string;
  body: string;
  status: string;
  error: string | null;
  campaign: string;
  resend_id: string | null;
};

export async function listOutreachHistory(): Promise<{ rows: OutreachHistoryRow[]; error: string | null }> {
  try {
    // Session client so RLS (admins only) is what allows the read.
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase
      .from("outreach_emails")
      .select("id, created_at, to_email, to_name, subject, body, status, error, campaign, resend_id")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return { rows: [], error: error.message };
    return { rows: (data ?? []) as OutreachHistoryRow[], error: null };
  } catch (error) {
    return {
      rows: [],
      error: error instanceof Error ? error.message : "Could not load outreach history.",
    };
  }
}
