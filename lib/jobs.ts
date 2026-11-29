import { checkCertificateDates, isLifetimeCertificate } from "@/lib/cert-lifetime";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isYearPlaceholderExpiry } from "@/lib/dates";
import { JOB_CATALOG, type PublicJob } from "@/lib/job-catalog";
import {
  isPlaceholderCertificate,
  ticketNeedsMedicalReview,
  ticketSatisfiesRequirement,
} from "@/lib/ticket-match";

/** Product policy for match/apply: docs/hiring-and-apply.md */

export type { PublicJob } from "@/lib/job-catalog";

/** True when the campaign has a verified contractor careers inbox. */
export function hasApplyInbox(job: Pick<PublicJob, "applyEmail">) {
  const email = job.applyEmail?.trim().toLowerCase();
  return Boolean(email && email.includes("@"));
}

export function isJobOpen(
  job: Pick<PublicJob, "status" | "closesAt" | "applyEmail">,
  now = new Date(),
) {
  if (job.status && job.status !== "open") return false;
  if (!hasApplyInbox(job)) return false;
  if (!job.closesAt) return true;
  return new Date(job.closesAt).getTime() > now.getTime();
}

export function listCatalogJobs(now = new Date()) {
  return JOB_CATALOG.filter((job) => isJobOpen(job, now)).sort(byCloseThenStart);
}

function byCloseThenStart(a: PublicJob, b: PublicJob) {
  const closeA = a.closesAt ? new Date(a.closesAt).getTime() : Number.MAX_SAFE_INTEGER;
  const closeB = b.closesAt ? new Date(b.closesAt).getTime() : Number.MAX_SAFE_INTEGER;
  if (closeA !== closeB) return closeA - closeB;
  return (a.startDate ?? "").localeCompare(b.startDate ?? "");
}

export function daysUntilClose(closesAt: string | null, now = new Date()) {
  if (!closesAt) return null;
  const ms = new Date(closesAt).getTime() - now.getTime();
  if (ms <= 0) return 0;
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

export function findCatalogJob(id: string) {
  return JOB_CATALOG.find((job) => job.id === id) ?? null;
}

/** Resolve a board job from an id, a full title, or a short name like "saturation". */
export function resolveJobRef(jobs: PublicJob[], ref: string) {
  const needle = ref.trim().toLowerCase();
  if (!needle) return null;
  const byId =
    jobs.find((job) => job.id.toLowerCase() === needle) ?? findCatalogJob(ref);
  if (byId) return jobs.find((job) => job.id === byId.id) ?? byId;
  const titled = jobs.filter(
    (job) => job.title.toLowerCase().includes(needle) || needle.includes(job.title.toLowerCase()),
  );
  if (titled.length === 1) return titled[0]!;
  const tokens = needle.split(/[^a-z0-9]+/).filter((token) => token.length >= 4);
  if (tokens.length === 0) return null;
  const hits = jobs.filter((job) => {
    const title = job.title.toLowerCase();
    return tokens.every((token) => title.includes(token) || job.id.toLowerCase().includes(token));
  });
  return hits.length === 1 ? hits[0]! : null;
}

export function workspaceMatchHref(jobId: string) {
  return `/workspace?job=${encodeURIComponent(jobId)}`;
}

export function matchPromptForJob(job: PublicJob) {
  return [
    `Match me to this campaign (job id ${job.id}).`,
    `Title: ${job.title}`,
    `Location: ${job.location}`,
    `Scope: ${job.scope}`,
    job.startDate ? `Starts: ${job.startDate}` : null,
    job.closesAt ? `Apply by: ${job.closesAt}` : null,
    job.mobilization ? `Mobilisation: ${job.mobilization}` : null,
    `Required tickets: ${job.requiredCerts.join(", ") || "not listed"}`,
    `Description: ${job.description}`,
    `You MUST call match_job with job_id="${job.id}". Repeat sayToDiver from that tool. Do not invent tickets I do not have. An expired required ticket is not current.`,
    `If canApply is false (missing, expired, or needs review — including an HSE, OEUK, or OGUK medical against a G31 requirement), do not call it a strong fit or score 100, and do not ask me to confirm an application. Name the requirement that blocks apply and what I should upload.`,
    `If canApply is true, wait for a clear yes, then call apply_job with this job_id. Do not invent a company email.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function listedJobMatchPrompt(job: Pick<PublicJob, "id" | "title">) {
  return [
    `Match me to this campaign (job id ${job.id}).`,
    `Title: ${job.title}`,
    `You MUST call match_job with job_id="${job.id}". Repeat sayToDiver. If canApply is false, do not call it a strong fit or score 100, and do not ask me to apply.`,
  ].join("\n");
}

/** Workspace job cards show Apply only when the matcher says the diver can apply. */
export function shouldShowJobApplyButton(input: { canApply: boolean; applied?: boolean }): boolean {
  return input.canApply === true && !input.applied;
}

export function applyPromptForJob(job: Pick<PublicJob, "id" | "title">) {
  return [
    `Apply me to this campaign (job id ${job.id}).`,
    `Title: ${job.title}`,
    `I confirm this application. You MUST call apply_job with job_id="${job.id}" and confirmed=true.`,
    `If canApply is false (missing, expired, or needs review), do not send — tell me which requirement blocks and what to upload. If I already applied, say so and do not send again. Do not invent a company email.`,
  ].join("\n");
}

export type DiverTicket = {
  name: string;
  expiryDate?: string | null;
  issuingBody?: string | null;
  issueDate?: string | null;
  /** Explicit lifetime flag from diver_certifications.no_expiry (null = decide from name). */
  noExpiry?: boolean | null;
};

export type JobMatch = {
  have: string[];
  missing: string[];
  expired: string[];
  unknownExpiry: string[];
  /** Required label where a ticket looks related but does not meet strict diving-medical rules. */
  needsReview: string[];
  locationFit: boolean;
  score: number;
  verdict: "strong" | "possible" | "weak";
  open: boolean;
  canApply: boolean;
  /** Requirement label → the certificate name that satisfied it. */
  matched?: Record<string, string>;
};

function calendarDay(value: Date | string) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

/** True when the expiry calendar day is before today. Same-day expiry is still current. */
export function isTicketExpired(expiryDate: string | null | undefined, now = new Date()) {
  if (!expiryDate?.trim()) return false;
  // A printed year was stored as 1 January or 31 December. That is not a real expiry day.
  if (isYearPlaceholderExpiry(expiryDate)) return false;
  const exp = calendarDay(expiryDate);
  const today = calendarDay(now);
  if (!exp || !today) return false;
  return exp < today;
}

export function scoreDiverAgainstJob(
  job: PublicJob,
  input: {
    certs?: DiverTicket[];
    certNames?: string[];
    location?: string | null;
  },
  now = new Date(),
): JobMatch {
  const tickets: DiverTicket[] =
    input.certs ?? (input.certNames ?? []).map((name) => ({ name, expiryDate: null }));

  const required = job.requiredCerts;
  const have: string[] = [];
  const missing: string[] = [];
  const expired: string[] = [];
  const unknownExpiry: string[] = [];
  const needsReview: string[] = [];
  const matched: Record<string, string> = {};

  for (const cert of required) {
    const hit = tickets.find((ticket) => {
      const bareImcaYear =
        ticket.name.trim().toLowerCase() === "imca" && isYearPlaceholderExpiry(ticket.expiryDate);
      if (isPlaceholderCertificate(ticket) || bareImcaYear) {
        return false;
      }
      return ticketSatisfiesRequirement(cert, {
        name: ticket.name,
        issuingBody: ticket.issuingBody,
      });
    });
    if (!hit) {
      const maybe = tickets.find(
        (ticket) =>
          !isPlaceholderCertificate(ticket) &&
          ticketNeedsMedicalReview(cert, { name: ticket.name, issuingBody: ticket.issuingBody }),
      );
      if (maybe) {
        needsReview.push(cert);
        matched[cert] = maybe.name;
      } else {
        missing.push(cert);
      }
      continue;
    }
    matched[cert] = hit.name;
    // An expiry before the issue date is a misread, not proof the ticket lapsed.
    const impossibleExpiry = Boolean(
      hit.issueDate && hit.expiryDate && checkCertificateDates({ issue_date: hit.issueDate, expiry_date: hit.expiryDate }).warning,
    );
    const yearOnly = isYearPlaceholderExpiry(hit.expiryDate) || impossibleExpiry;
    const lifetime = isLifetimeCertificate({
      name: hit.name,
      issuing_body: hit.issuingBody,
      no_expiry: hit.noExpiry,
    });
    // A ticket the diver marked as never expiring is never expired, whatever date is stored.
    if (hit.noExpiry !== true && !yearOnly && isTicketExpired(hit.expiryDate, now)) {
      expired.push(cert);
      continue;
    }
    have.push(cert);
    // Lifetime tickets (HSE/IMCA diver, bell, Norwegian, Danish, ...) need no expiry on file.
    if (impossibleExpiry || (!lifetime && (yearOnly || !hit.expiryDate?.trim()))) unknownExpiry.push(cert);
  }

  const loc = (input.location ?? "").toLowerCase();
  const jobLoc = job.location.toLowerCase();
  const locationFit = Boolean(loc && jobLoc && (loc.includes(jobLoc) || jobLoc.includes(loc)));
  const ticketGap = missing.length > 0 || expired.length > 0 || needsReview.length > 0;
  const complete = required.length > 0 && !ticketGap;
  const open = isJobOpen(job, now);
  const canApply = open && !ticketGap;
  let score = Math.max(
    0,
    Math.min(100, have.length * 28 + (complete ? 16 : 0) + (locationFit ? 10 : 0) - expired.length * 12),
  );
  // A blocked application must not look like a perfect score. Apply uses the same canApply flag.
  if (!canApply) score = Math.min(score, 69);
  const verdict: "strong" | "possible" | "weak" =
    canApply && complete ? "strong" : have.length > 0 || needsReview.length > 0 ? "possible" : "weak";
  return {
    have,
    missing,
    expired,
    unknownExpiry,
    needsReview,
    locationFit,
    score,
    verdict,
    open,
    canApply,
    matched,
  };
}

function withTicketName(label: string, matched?: Record<string, string>) {
  const via = matched?.[label]?.trim();
  if (!via || via.toLowerCase() === label.toLowerCase()) return label;
  return `${label} (via ${via})`;
}

export function formatMatchReason(match: JobMatch) {
  const parts: string[] = [];
  if (match.have.length) {
    parts.push(`Current: ${match.have.map((label) => withTicketName(label, match.matched)).join(", ")}`);
  }
  if (match.expired.length) parts.push(`Expired: ${match.expired.join(", ")}`);
  if (match.missing.length) parts.push(`Missing: ${match.missing.join(", ")}`);
  if (match.unknownExpiry.length) parts.push(`No expiry on file: ${match.unknownExpiry.join(", ")}`);
  if (match.needsReview.length) {
    parts.push(
      `Needs review: ${match.needsReview.map((label) => withTicketName(label, match.matched)).join(", ")}`,
    );
  }
  if (!parts.length) parts.push("No required tickets listed");
  if (!match.canApply) {
    if (!match.open) parts.push("Campaign is closed or has no contractor inbox");
    else if (match.expired.length) parts.push("Do not apply until expired tickets are renewed");
    else if (match.needsReview.length) parts.push("Do not apply until flagged tickets are confirmed");
    else if (match.missing.length) parts.push("Do not apply until missing tickets are on file");
    parts.push(...requirementBlockSentences(match));
  }
  return finishSentences(parts);
}

function finishSentences(parts: string[]) {
  const text = parts
    .map((part) => part.trim().replace(/\.+$/, ""))
    .filter(Boolean)
    .join(". ");
  return text ? `${text}.` : "";
}

function isGermanMedicalRequirement(label: string) {
  return /\bg\s*31\b|tauchtauglich/i.test(label);
}

/** What the diver must do before apply will accept this requirement. */
export function requirementBlockSentences(match: JobMatch): string[] {
  const labels = [...match.expired, ...match.missing, ...match.needsReview];
  return labels.map((label) => requirementBlockSentence(label, match));
}

function requirementBlockSentence(label: string, match: JobMatch): string {
  const via = match.matched?.[label]?.trim();
  const held =
    via && via.toLowerCase() !== label.toLowerCase() ? ` ${via} is on file and does not count.` : "";
  const germanMedical = isGermanMedicalRequirement(label);
  if (match.expired.includes(label)) {
    return germanMedical
      ? `${label} is expired. Upload a current G31 / Tauchtauglichkeit certificate before applying.`
      : `${label} is expired. Upload a renewed ${label} before applying.`;
  }
  if (match.missing.includes(label)) {
    return germanMedical
      ? `${label} is missing. Upload a current G31 / Tauchtauglichkeit certificate before applying.`
      : `${label} is missing. Upload a current ${label} before applying.`;
  }
  if (germanMedical) {
    return `${label} blocks this application.${held} An HSE, OEUK, OGUK, or foreign hospital diving medical does not satisfy a German G31. Upload a current G31 / Tauchtauglichkeit certificate before applying.`;
  }
  return `${label} blocks this application.${held} Upload a certificate that clearly matches ${label} before applying.`;
}

export function applyBlockReason(match: JobMatch, job?: Pick<PublicJob, "applyEmail">) {
  if (job && !hasApplyInbox(job)) {
    return "Not sent. No contractor inbox on file for this campaign.";
  }
  if (!match.open) return "This campaign has closed or has no contractor inbox.";
  const sentences = requirementBlockSentences(match);
  if (sentences.length) return `Not sent. ${finishSentences(sentences)}`;
  return null;
}

/** What Hermes should quote. When apply would reject, this is not a score and not a strong fit. */
export function toHermesMatchView(match: JobMatch, job?: Pick<PublicJob, "applyEmail">) {
  const reason = formatMatchReason(match);
  const blocker = applyBlockReason(match, job);
  const tickets = {
    current: match.have,
    missing: match.missing,
    expired: match.expired,
    needsReview: match.needsReview,
    unknownExpiry: match.unknownExpiry,
  };
  if (!match.canApply) {
    const sayToDiver = blocker ?? reason;
    return {
      canApply: false as const,
      fit: "not_ready" as const,
      score: null,
      strongFit: false as const,
      offerApply: false as const,
      askForConfirmation: false as const,
      blocker,
      sayToDiver,
      ...tickets,
    };
  }
  const fitLabel = match.verdict === "strong" ? "strong" : match.verdict;
  return {
    canApply: true as const,
    fit: fitLabel,
    score: match.score,
    strongFit: match.verdict === "strong",
    offerApply: true as const,
    askForConfirmation: true as const,
    blocker: null,
    sayToDiver: `${fitLabel} fit (score ${match.score}). ${reason} They can apply after a clear yes.`,
    ...tickets,
  };
}

const APPLY_REPLY_CONTRADICTION =
  /strong fit|perfect fit|score\s*100|confirm you want to apply|want to apply|shall I apply|should I apply|ready to apply|application sent/i;

export function applyReplyContradictsBlock(text: string) {
  return APPLY_REPLY_CONTRADICTION.test(text);
}

/** Keep the chat reply aligned with apply gating when the model invents a perfect fit or a second send. */
export function reconcileApplyReply(
  text: string,
  signals: {
    sent?: boolean;
    alreadyAppliedMessage?: string | null;
    blockedMessage?: string | null;
  },
) {
  if (signals.sent) return text;
  if (signals.alreadyAppliedMessage) return signals.alreadyAppliedMessage;
  if (signals.blockedMessage && applyReplyContradictsBlock(text)) return signals.blockedMessage;
  return text;
}

/** Company careers inbox only — never falls back to hello@. */
export function applyAddressForJob(job: Pick<PublicJob, "applyEmail">): string | null {
  const custom = job.applyEmail?.trim().toLowerCase();
  if (custom && custom.includes("@")) return custom;
  return null;
}

export function applicationDraft(job: PublicJob, displayName: string) {
  const to = applyAddressForJob(job);
  const subject = `Application: ${job.title} — ${displayName}`;
  const body = [
    "Hello,",
    "",
    `Please consider my application for ${job.title} (${job.location}).`,
    job.mobilization ? `I can mobilise ${job.mobilization}.` : null,
    "",
    "CV and certificates are attached.",
    "",
    "Kind regards,",
    displayName,
  ]
    .filter((line) => line !== null)
    .join("\n");
  return { to, subject, body, attachCv: true as const, attachCertificates: true as const };
}

type JobRow = {
  id: string;
  title: string;
  description: string;
  location: string | null;
  start_date: string | null;
  required_certs: string[] | null;
  status: string | null;
  closes_at?: string | null;
  scope?: string | null;
  mobilization?: string | null;
  created_at?: string | null;
};

function rowToPublicJob(row: JobRow): PublicJob {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    location: row.location ?? "",
    startDate: row.start_date,
    closesAt: row.closes_at ?? null,
    requiredCerts: row.required_certs ?? [],
    scope: row.scope === "inshore" ? "inshore" : "offshore",
    mobilization: row.mobilization ?? "",
    status: row.status === "filled" || row.status === "draft" ? row.status : "open",
    applyEmail: null,
    postedAt: row.created_at ?? null,
  };
}

export const APPLY_CLAIM_WINDOW_MS = 10 * 60 * 1000;

export type JobApplicationRecord = {
  jobId: string;
  company: string | null;
  appliedAt: string;
  ok: boolean;
  phase: "claim" | "sent" | "failed" | "unknown";
  claimId: string | null;
};

export function companyNameFromJobTitle(title: string) {
  const trimmed = title.trim();
  const parts = trimmed.split(/\s+[—–-]\s+/);
  const after = parts.length > 1 ? parts.slice(1).join(" - ").trim() : trimmed;
  const company = after.split("(")[0]?.trim() ?? trimmed;
  return company || trimmed;
}

export function formatAppliedOn(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function alreadyAppliedMessage(company: string, appliedAt: string) {
  const name = company.trim() || "this company";
  return `You already applied to ${name} on ${formatAppliedOn(appliedAt)}.`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (typeof value === "object") return value as Record<string, unknown>;
  return null;
}

export function parseJobApplicationRow(row: {
  input: unknown;
  output: unknown;
  created_at?: string | null;
}): JobApplicationRecord | null {
  const input = asRecord(row.input);
  if (!input || typeof input.jobId !== "string" || !input.jobId) return null;
  const output = asRecord(row.output) ?? {};
  const phaseRaw = typeof input.phase === "string" ? input.phase : typeof output.phase === "string" ? output.phase : null;
  const phase =
    phaseRaw === "claim" || phaseRaw === "sent" || phaseRaw === "failed" ? phaseRaw : "unknown";
  const company =
    typeof input.company === "string" && input.company.trim()
      ? input.company.trim()
      : typeof input.title === "string"
        ? companyNameFromJobTitle(input.title)
        : null;
  const ok = output.ok === true && phase !== "claim" && phase !== "failed";
  return {
    jobId: input.jobId,
    company,
    appliedAt: row.created_at ?? new Date(0).toISOString(),
    ok,
    phase: ok ? "sent" : phase,
    claimId: typeof input.claimId === "string" ? input.claimId : null,
  };
}

export function latestSuccessfulApplication(rows: JobApplicationRecord[], jobId: string) {
  return rows
    .filter((row) => row.ok && row.jobId === jobId)
    .sort((a, b) => b.appliedAt.localeCompare(a.appliedAt))[0] ?? null;
}

export function existingApplicationMessage(
  rows: JobApplicationRecord[],
  jobId: string,
  companyFallback: string,
) {
  const success = latestSuccessfulApplication(rows, jobId);
  if (!success) return null;
  return alreadyAppliedMessage(success.company || companyFallback, success.appliedAt);
}

function compareClaims(a: JobApplicationRecord, b: JobApplicationRecord) {
  const byTime = a.appliedAt.localeCompare(b.appliedAt);
  if (byTime !== 0) return byTime;
  return (a.claimId ?? "").localeCompare(b.claimId ?? "");
}

export function activeApplyClaims(rows: JobApplicationRecord[], jobId: string, now = new Date()) {
  const forJob = rows.filter((row) => row.jobId === jobId);
  const failedClaimIds = new Set(
    forJob.filter((row) => row.phase === "failed" && row.claimId).map((row) => row.claimId),
  );
  const windowStart = now.getTime() - APPLY_CLAIM_WINDOW_MS;
  return forJob.filter((row) => {
    if (row.phase !== "claim" || !row.claimId) return false;
    if (failedClaimIds.has(row.claimId)) return false;
    const at = new Date(row.appliedAt).getTime();
    return !Number.isNaN(at) && at >= windowStart;
  });
}

/** Only the earliest in-flight claim for this diver+job may send. */
export function claimMaySend(
  rows: JobApplicationRecord[],
  jobId: string,
  claimId: string,
  now = new Date(),
) {
  const active = activeApplyClaims(rows, jobId, now);
  if (active.length === 0) return true;
  const winner = [...active].sort(compareClaims)[0]!;
  return winner.claimId === claimId;
}

export function competingClaimMessage(
  rows: JobApplicationRecord[],
  jobId: string,
  claimId: string,
  companyFallback: string,
  now = new Date(),
) {
  const earlier = activeApplyClaims(rows, jobId, now)
    .filter((row) => row.claimId !== claimId)
    .sort(compareClaims)[0];
  if (!earlier) return alreadyAppliedMessage(companyFallback, now.toISOString());
  return alreadyAppliedMessage(earlier.company || companyFallback, earlier.appliedAt);
}

const jobApplyLocks = new Map<string, Promise<void>>();

/** Serialize apply attempts for one diver+job inside this server instance. */
export function withJobApplyLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = jobApplyLocks.get(key) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  jobApplyLocks.set(key, tail);
  return previous
    .catch(() => undefined)
    .then(run)
    .finally(() => {
      release();
      if (jobApplyLocks.get(key) === tail) jobApplyLocks.delete(key);
    });
}

export async function loadJobApplicationRows(supabase: SupabaseClient, diverId: string) {
  const { data, error } = await supabase
    .from("ai_interactions")
    .select("input, output, created_at")
    .eq("actor_id", diverId)
    .eq("feature", "hermes_apply_job")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    console.error("Failed to load job applications:", error.message);
    return [];
  }
  return (data ?? [])
    .map((row) => parseJobApplicationRow(row))
    .filter((row): row is JobApplicationRecord => row !== null);
}

export async function loadAppliedJobIds(supabase: SupabaseClient, diverId: string) {
  const rows = await loadJobApplicationRows(supabase, diverId);
  return new Set(rows.filter((row) => row.ok).map((row) => row.jobId));
}

export async function recordHermesJobApplication(
  supabase: SupabaseClient,
  input: {
    actorId: string;
    jobId: string;
    title: string;
    company: string;
    to?: string | null;
    phase: "claim" | "sent" | "failed";
    claimId: string;
    output: Record<string, unknown>;
  },
) {
  const { error } = await supabase.from("ai_interactions").insert({
    actor_id: input.actorId,
    feature: "hermes_apply_job",
    input: JSON.stringify({
      jobId: input.jobId,
      title: input.title,
      company: input.company,
      to: input.to ?? null,
      phase: input.phase,
      claimId: input.claimId,
    }),
    output: { ...input.output, phase: input.phase },
  });
  if (error) {
    console.error("hermes_apply_job record failed:", error.message);
    return false;
  }
  return true;
}

export async function loadOpenJobs(supabase?: SupabaseClient | null, now = new Date()): Promise<PublicJob[]> {
  if (supabase) {
    try {
      const full = await supabase
        .from("jobs")
        .select(
          "id,title,description,location,start_date,required_certs,status,closes_at,scope,mobilization,created_at",
        )
        .eq("status", "open")
        .order("created_at", { ascending: false })
        .limit(40);
      const rows = !full.error && full.data?.length ? full.data : null;
      if (!rows) {
        const basic = await supabase
          .from("jobs")
          .select("id,title,description,location,start_date,required_certs,status,created_at")
          .eq("status", "open")
          .order("created_at", { ascending: false })
          .limit(40);
        if (!basic.error && basic.data?.length) {
          return (basic.data as JobRow[])
            .map(rowToPublicJob)
            .filter((job) => isJobOpen(job, now))
            .sort(byCloseThenStart);
        }
      } else {
        return (rows as JobRow[]).map(rowToPublicJob).filter((job) => isJobOpen(job, now)).sort(byCloseThenStart);
      }
    } catch (error) {
      console.error("Failed to load jobs from database:", error);
    }
  }
  return listCatalogJobs(now);
}
