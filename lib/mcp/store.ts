import "server-only";
import { readInbox } from "@/lib/inbox-service";
import {
  APPLICATION_COLUMNS,
  CERT_COLUMNS,
  COMPANY_COLUMNS,
  DIVER_PROFILE_COLUMNS,
  DIVER_USER_COLUMNS,
  EXPERIENCE_COLUMNS,
  JOB_COLUMNS,
  OUTREACH_COLUMNS,
  clampLimit,
  clip,
  diverMatches,
  shapeDiver,
  type DiverSearchFilters,
  type DraftRecipient,
  type PublicDiver,
} from "@/lib/mcp/shape";
import { createServiceSupabaseClient } from "@/lib/supabase/admin";

function dbError(error: { message: string } | null, fallback: string): asserts error is null {
  if (error) throw new Error(fallback);
}

export async function mcpListInbox(input: { since?: string | null; limit?: number }) {
  const result = await readInbox(input.since ?? null);
  if ("status" in result) throw new Error(result.error);
  const limit = clampLimit(input.limit, 20, 20);
  return {
    configured: result.configured,
    stale: result.stale,
    warning: result.warning,
    reason: result.reason,
    messages: result.messages.slice(0, limit).map((message) => ({
      uid: message.imapUid,
      fromName: message.fromName,
      fromEmail: message.fromEmail,
      subject: message.subject,
      receivedAt: message.receivedAt,
      snippet: message.snippet,
      unread: message.unread,
    })),
  };
}

export async function mcpGetInbox(uid: number) {
  const result = await readInbox(null);
  if ("status" in result) throw new Error(result.error);
  const message = result.messages.find((item) => item.imapUid === uid);
  if (!message) return { error: "That uid is not in the latest inbox fetch." };
  return {
    uid: message.imapUid,
    fromName: message.fromName,
    fromEmail: message.fromEmail,
    subject: message.subject,
    receivedAt: message.receivedAt,
    unread: message.unread,
    text: message.bodyText,
    outreach: message.outreach,
    warning: result.warning,
    reason: result.reason,
  };
}

export async function mcpSearchOutreach(input: {
  query?: string;
  campaign?: string;
  toEmail?: string;
  status?: string;
  limit?: number;
}) {
  const supabase = createServiceSupabaseClient();
  const limit = clampLimit(input.limit);
  let query = supabase.from("outreach_emails").select(OUTREACH_COLUMNS).order("created_at", { ascending: false }).limit(200);
  if (input.status) query = query.eq("status", input.status);
  if (input.campaign) query = query.eq("campaign", input.campaign);
  if (input.toEmail) query = query.eq("to_email", input.toEmail.trim().toLowerCase());
  const { data, error } = await query;
  dbError(error, "outreach_search_failed");
  const needle = input.query?.trim().toLowerCase();
  const rows = ((data ?? []) as Record<string, unknown>[]).filter((row) => {
    if (!needle) return true;
    const haystack = `${row.subject ?? ""} ${row.body ?? ""} ${row.to_name ?? ""}`.toLowerCase();
    return haystack.includes(needle);
  });
  return rows.slice(0, limit).map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    toEmail: row.to_email,
    toName: row.to_name,
    subject: row.subject,
    status: row.status,
    campaign: row.campaign,
    resendId: row.resend_id,
    body: clip(typeof row.body === "string" ? row.body : "", 2000),
  }));
}

export async function mcpCreateDraft(input: {
  campaign: string;
  subject: string;
  body: string;
  recipients: DraftRecipient[];
}) {
  const supabase = createServiceSupabaseClient();
  const { data, error } = await supabase
    .from("outreach_drafts")
    .insert({
      campaign: input.campaign,
      subject: input.subject,
      body: input.body,
      recipients: input.recipients,
      status: "pending",
      source: "mcp",
    })
    .select("id")
    .single();
  dbError(error, "draft_save_failed");
  return {
    id: (data as { id: string }).id,
    status: "pending",
    message: "Draft saved. It has not been sent. Open /admin/outreach, preview it, and confirm to send.",
  };
}

export async function mcpSearchDivers(filters: DiverSearchFilters) {
  const divers = await loadDivers();
  const limit = clampLimit(filters.limit);
  return divers.filter((diver) => diverMatches(diver, filters)).slice(0, limit).map(diverSummary);
}

export async function mcpGetDiver(id: string) {
  const divers = await loadDivers([id]);
  return divers[0] ?? null;
}

export async function mcpSearchJobs(input: { query?: string; status?: string; scope?: string; cert?: string; limit?: number }) {
  const supabase = createServiceSupabaseClient();
  const { data, error } = await supabase.from("jobs").select(JOB_COLUMNS).order("created_at", { ascending: false }).limit(200);
  dbError(error, "jobs_search_failed");
  const companies = await companyNames((data ?? []).map((row) => (row as { company_id?: string }).company_id).filter(Boolean) as string[]);
  const needle = input.query?.trim().toLowerCase();
  const cert = input.cert?.trim().toLowerCase();
  const rows = ((data ?? []) as Record<string, unknown>[]).filter((row) => {
    if (input.status && row.status !== input.status) return false;
    if (input.scope && String(row.scope ?? "").toLowerCase() !== input.scope.toLowerCase()) return false;
    if (cert) {
      const required = Array.isArray(row.required_certs) ? row.required_certs.join(" ") : "";
      if (!required.toLowerCase().includes(cert)) return false;
    }
    if (needle) {
      const haystack = `${row.title ?? ""} ${row.description ?? ""} ${row.location ?? ""}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
  return rows.slice(0, clampLimit(input.limit)).map((row) => ({
    id: row.id,
    title: row.title,
    description: clip(typeof row.description === "string" ? row.description : "", 2000),
    location: row.location,
    startDate: row.start_date,
    requiredCerts: row.required_certs,
    budgetRange: row.budget_range,
    status: row.status,
    closesAt: row.closes_at,
    scope: row.scope,
    mobilization: row.mobilization,
    companyName: companies.get(String(row.company_id ?? "")) ?? null,
  }));
}

export async function mcpSearchApplications(input: { jobId?: string; status?: string; limit?: number }) {
  const supabase = createServiceSupabaseClient();
  let query = supabase.from("applications").select(APPLICATION_COLUMNS).order("created_at", { ascending: false }).limit(200);
  if (input.jobId) query = query.eq("job_id", input.jobId);
  if (input.status) query = query.eq("status", input.status);
  const { data, error } = await query;
  dbError(error, "applications_search_failed");
  return ((data ?? []) as Record<string, unknown>[]).slice(0, clampLimit(input.limit)).map((row) => ({
    id: row.id,
    jobId: row.job_id,
    diverId: row.diver_id,
    status: row.status,
    createdAt: row.created_at,
  }));
}

export async function mcpSearchCompanies(input: { query?: string; limit?: number }) {
  const supabase = createServiceSupabaseClient();
  const { data, error } = await supabase.from("companies").select(COMPANY_COLUMNS).limit(200);
  dbError(error, "companies_search_failed");
  const needle = input.query?.trim().toLowerCase();
  return ((data ?? []) as Record<string, unknown>[])
    .filter((row) => !needle || String(row.company_name ?? "").toLowerCase().includes(needle))
    .slice(0, clampLimit(input.limit))
    .map((row) => ({
      id: row.user_id,
      companyName: row.company_name,
      plan: row.plan,
      subscriptionStatus: row.subscription_status,
    }));
}

export async function mcpStats() {
  const supabase = createServiceSupabaseClient();
  const [divers, published, jobs, companies, drafts] = await Promise.all([
    supabase.from("users").select("id", { count: "exact", head: true }).eq("role", "diver"),
    supabase.from("diver_profiles").select("user_id", { count: "exact", head: true }).eq("profile_status", "published"),
    supabase.from("jobs").select("id", { count: "exact", head: true }).eq("status", "open"),
    supabase.from("companies").select("user_id", { count: "exact", head: true }),
    supabase.from("outreach_drafts").select("id", { count: "exact", head: true }).eq("status", "pending"),
  ]);
  return {
    divers: divers.count ?? 0,
    publishedProfiles: published.count ?? 0,
    openJobs: jobs.count ?? 0,
    companies: companies.count ?? 0,
    pendingOutreachDrafts: drafts.error ? null : (drafts.count ?? 0),
  };
}

export async function mcpCountRecentAudit(): Promise<number> {
  try {
    const supabase = createServiceSupabaseClient();
    const since = new Date(Date.now() - 60_000).toISOString();
    const { count, error } = await supabase
      .from("mcp_audit")
      .select("id", { count: "exact", head: true })
      .gte("created_at", since);
    if (error) return 0;
    return count ?? 0;
  } catch {
    return 0;
  }
}

export async function mcpAudit(tool: string, ok: boolean): Promise<void> {
  const supabase = createServiceSupabaseClient();
  const { error } = await supabase.from("mcp_audit").insert({ tool_name: tool, ok });
  if (error) throw new Error("audit_failed");
}

async function loadDivers(onlyIds?: string[]): Promise<PublicDiver[]> {
  const supabase = createServiceSupabaseClient();
  let usersQuery = supabase.from("users").select(DIVER_USER_COLUMNS).eq("role", "diver").limit(400);
  if (onlyIds?.length) usersQuery = usersQuery.in("id", onlyIds);
  const { data: users, error } = await usersQuery;
  dbError(error, "divers_search_failed");
  const people = (users ?? []) as { id: string; full_name: string; username: string | null }[];
  const ids = people.map((person) => person.id);
  if (ids.length === 0) return [];
  const [profiles, certs, experiences] = await Promise.all([
    supabase.from("diver_profiles").select(DIVER_PROFILE_COLUMNS).in("user_id", ids),
    supabase.from("diver_certifications").select(CERT_COLUMNS).in("diver_id", ids),
    onlyIds?.length
      ? supabase.from("diver_experiences").select(EXPERIENCE_COLUMNS).in("diver_id", ids).limit(100)
      : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
  ]);
  dbError(profiles.error, "divers_search_failed");
  dbError(certs.error, "divers_search_failed");
  if (experiences.error) throw new Error("divers_search_failed");
  const profileById = new Map((profiles.data ?? []).map((row) => [(row as { user_id: string }).user_id, row as Record<string, unknown>]));
  const certsById = groupBy(certs.data ?? [], "diver_id");
  const experienceById = groupBy(experiences.data ?? [], "diver_id");
  return people.map((person) =>
    shapeDiver({
      id: person.id,
      fullName: person.full_name,
      username: person.username,
      profile: profileById.get(person.id) ?? null,
      certificates: certsById.get(person.id),
      experiences: experienceById.get(person.id),
    }),
  );
}

function diverSummary(diver: PublicDiver) {
  return {
    ...diver,
    bio: clip(diver.bio, 400),
    experiences: [],
  };
}

function groupBy(rows: unknown[], key: string): Map<string, Record<string, unknown>[]> {
  const map = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const id = String(record[key] ?? "");
    const list = map.get(id) ?? [];
    list.push(record);
    map.set(id, list);
  }
  return map;
}

async function companyNames(ids: string[]): Promise<Map<string, string>> {
  const unique = Array.from(new Set(ids));
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const supabase = createServiceSupabaseClient();
  const { data, error } = await supabase.from("companies").select(COMPANY_COLUMNS).in("user_id", unique);
  dbError(error, "jobs_search_failed");
  for (const row of (data ?? []) as { user_id: string; company_name: string }[]) {
    map.set(row.user_id, row.company_name);
  }
  return map;
}
