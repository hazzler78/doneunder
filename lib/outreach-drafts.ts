import "server-only";
import { createServiceSupabaseClient } from "@/lib/supabase/admin";

export type OutreachDraftRow = {
  id: string;
  created_at: string;
  campaign: string;
  subject: string;
  body: string;
  recipients: { email: string; name: string | null }[];
  status: string;
};

const DRAFT_COLUMNS = "id,created_at,campaign,subject,body,recipients,status";

export async function listPendingOutreachDrafts(): Promise<OutreachDraftRow[]> {
  try {
    const supabase = createServiceSupabaseClient();
    const { data, error } = await supabase
      .from("outreach_drafts")
      .select(DRAFT_COLUMNS)
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) return [];
    return (data ?? []) as OutreachDraftRow[];
  } catch {
    return [];
  }
}

export async function getOutreachDraft(id: string): Promise<OutreachDraftRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  try {
    const supabase = createServiceSupabaseClient();
    const { data, error } = await supabase.from("outreach_drafts").select(DRAFT_COLUMNS).eq("id", id).maybeSingle();
    if (error || !data || data.status === "discarded") return null;
    return data as OutreachDraftRow;
  } catch {
    return null;
  }
}

export async function discardOutreachDraft(id: string): Promise<boolean> {
  const supabase = createServiceSupabaseClient();
  const { error } = await supabase.from("outreach_drafts").update({ status: "discarded" }).eq("id", id).eq("status", "pending");
  return !error;
}

export async function markOutreachDraftSent(id: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const supabase = createServiceSupabaseClient();
  await supabase.from("outreach_drafts").update({ status: "sent" }).eq("id", id).eq("status", "pending");
}
