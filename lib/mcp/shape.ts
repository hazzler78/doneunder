import { SITE_URL } from "@/lib/site";
import { isValidPublicUsername } from "@/lib/usernames";
import { OUTREACH_LIMITS, normalizeOutreachEmail } from "@/lib/outreach-mail";

/** Columns the MCP may read. Anything else, including select *, is forbidden. */
export const DIVER_USER_COLUMNS = "id,full_name,username";
export const DIVER_PROFILE_COLUMNS =
  "user_id,headline,bio,sat_hours,dive_hours,welding_tickets,availability_status,location,mobilization_notice,verified,medical_expiry,profile_status";
export const CERT_COLUMNS = "diver_id,name,issuing_body,issue_date,expiry_date,no_expiry";
export const EXPERIENCE_COLUMNS =
  "diver_id,company,project_name,location,role_title,date_start,date_end,summary";
export const JOB_COLUMNS =
  "id,company_id,title,description,location,start_date,required_certs,budget_range,status,closes_at,scope,mobilization,created_at";
export const COMPANY_COLUMNS = "user_id,company_name,plan,subscription_status";
export const APPLICATION_COLUMNS = "id,job_id,diver_id,status,created_at";
export const OUTREACH_COLUMNS = "id,created_at,to_email,to_name,subject,status,campaign,resend_id,body";

export const MCP_SELECTS = [
  DIVER_USER_COLUMNS,
  DIVER_PROFILE_COLUMNS,
  CERT_COLUMNS,
  EXPERIENCE_COLUMNS,
  JOB_COLUMNS,
  COMPANY_COLUMNS,
  APPLICATION_COLUMNS,
  OUTREACH_COLUMNS,
] as const;

const FORBIDDEN_KEYS = new Set([
  "phone",
  "email",
  "passport",
  "passports",
  "date_of_birth",
  "dob",
  "home_address",
  "address",
  "cert_number",
  "signature_storage_path",
  "storage_path",
  "output_storage_path",
  "template_storage_path",
  "stripe_customer_id",
  "avatar_url",
  "seaman_book",
]);

const STORAGE_URL = /https?:\/\/[^\s)"']+\/storage\/v1\/object\/[^\s)"']+/gi;

export function publicProfileUrl(username: string | null | undefined, siteUrl = SITE_URL): string | null {
  const handle = username?.trim().toLowerCase();
  if (!handle || !isValidPublicUsername(handle)) return null;
  return `${siteUrl.replace(/\/$/, "")}/${handle}`;
}

function scrubString(value: string): string {
  return value.replace(STORAGE_URL, "[document removed]");
}

/** Drop forbidden keys and storage URLs from any tool payload. */
export function stripForbidden(value: unknown): unknown {
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map(stripForbidden);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || /passport|date_of_birth|home_address|storage_path|signed_url/i.test(key)) {
      continue;
    }
    out[key] = stripForbidden(child);
  }
  return out;
}

export function clip(value: string | null | undefined, max: number): string {
  const text = (value ?? "").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export type PublicCert = {
  name: string;
  issuingBody: string | null;
  issueDate: string | null;
  expiryDate: string | null;
  noExpiry: boolean | null;
};

export type PublicExperience = {
  company: string;
  projectName: string | null;
  location: string | null;
  roleTitle: string;
  dateStart: string | null;
  dateEnd: string | null;
  summary: string;
};

export type PublicDiver = {
  id: string;
  fullName: string;
  username: string | null;
  profileUrl: string | null;
  headline: string | null;
  bio: string;
  satHours: number;
  diveHours: number;
  weldingTickets: string[];
  availability: string | null;
  location: string | null;
  mobilizationNotice: string | null;
  verified: boolean;
  medicalExpiry: string | null;
  profileStatus: string | null;
  certificates: PublicCert[];
  experiences: PublicExperience[];
};

export function shapeDiver(input: {
  id: string;
  fullName: string;
  username?: string | null;
  profile?: Record<string, unknown> | null;
  certificates?: Record<string, unknown>[];
  experiences?: Record<string, unknown>[];
  siteUrl?: string;
}): PublicDiver {
  const profile = input.profile ?? {};
  const tickets = Array.isArray(profile.welding_tickets)
    ? profile.welding_tickets.filter((item): item is string => typeof item === "string")
    : [];
  return {
    id: input.id,
    fullName: input.fullName,
    username: input.username ?? null,
    profileUrl: publicProfileUrl(input.username, input.siteUrl),
    headline: textOrNull(profile.headline),
    bio: clip(textOrNull(profile.bio) ?? "", 4000),
    satHours: numberOrZero(profile.sat_hours),
    diveHours: numberOrZero(profile.dive_hours),
    weldingTickets: tickets,
    availability: textOrNull(profile.availability_status),
    location: textOrNull(profile.location),
    mobilizationNotice: textOrNull(profile.mobilization_notice),
    verified: profile.verified === true,
    medicalExpiry: textOrNull(profile.medical_expiry),
    profileStatus: textOrNull(profile.profile_status),
    certificates: (input.certificates ?? []).slice(0, 40).map(shapeCert),
    experiences: (input.experiences ?? []).slice(0, 20).map(shapeExperience),
  };
}

function shapeCert(row: Record<string, unknown>): PublicCert {
  return {
    name: textOrNull(row.name) ?? "",
    issuingBody: textOrNull(row.issuing_body),
    issueDate: textOrNull(row.issue_date),
    expiryDate: textOrNull(row.expiry_date),
    noExpiry: typeof row.no_expiry === "boolean" ? row.no_expiry : null,
  };
}

function shapeExperience(row: Record<string, unknown>): PublicExperience {
  return {
    company: textOrNull(row.company) ?? "",
    projectName: textOrNull(row.project_name),
    location: textOrNull(row.location),
    roleTitle: textOrNull(row.role_title) ?? "",
    dateStart: textOrNull(row.date_start),
    dateEnd: textOrNull(row.date_end),
    summary: clip(textOrNull(row.summary) ?? "", 500),
  };
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export type DiverSearchFilters = {
  text?: string;
  competency?: string;
  certificate?: string;
  availability?: string;
  country?: string;
  publishedOnly?: boolean;
  limit?: number;
};

export function diverMatches(diver: PublicDiver, filters: DiverSearchFilters): boolean {
  if (filters.publishedOnly && diver.profileStatus !== "published") return false;
  if (filters.availability && (diver.availability ?? "").toLowerCase() !== filters.availability.trim().toLowerCase()) {
    return false;
  }
  if (filters.country && !includesFold(diver.location, filters.country)) return false;
  if (filters.certificate) {
    const hit = diver.certificates.some((cert) => includesFold(cert.name, filters.certificate!));
    if (!hit) return false;
  }
  if (filters.competency) {
    const inTickets = diver.weldingTickets.some((ticket) => includesFold(ticket, filters.competency!));
    const inHeadline = includesFold(diver.headline, filters.competency);
    const inCerts = diver.certificates.some((cert) => includesFold(cert.name, filters.competency!));
    if (!inTickets && !inHeadline && !inCerts) return false;
  }
  if (filters.text) {
    const haystack = [
      diver.fullName,
      diver.username,
      diver.headline,
      diver.bio,
      diver.location,
      diver.weldingTickets.join(" "),
    ]
      .filter(Boolean)
      .join("\n");
    if (!includesFold(haystack, filters.text)) return false;
  }
  return true;
}

function includesFold(haystack: string | null | undefined, needle: string): boolean {
  return (haystack ?? "").toLowerCase().includes(needle.trim().toLowerCase());
}

export function clampLimit(value: number | undefined, fallback = 20, max = 50): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type DraftRecipient = { email: string; name: string | null };

export function validateOutreachDraft(input: {
  recipients: { email?: string | null; name?: string | null }[];
  subject: string;
  body: string;
  campaign?: string | null;
}): { ok: true; campaign: string; subject: string; body: string; recipients: DraftRecipient[] } | { ok: false; error: string } {
  if (!Array.isArray(input.recipients) || input.recipients.length === 0) {
    return { ok: false, error: "Add at least one recipient." };
  }
  if (input.recipients.length > OUTREACH_LIMITS.recipients) {
    return { ok: false, error: `At most ${OUTREACH_LIMITS.recipients} recipients.` };
  }
  const recipients: DraftRecipient[] = [];
  for (const recipient of input.recipients) {
    const email = normalizeOutreachEmail(recipient.email ?? "");
    if (!EMAIL_RE.test(email) || email.includes(",")) {
      return { ok: false, error: `Invalid recipient email: ${recipient.email ?? ""}`.slice(0, 200) };
    }
    recipients.push({
      email,
      name: (recipient.name ?? "").trim().slice(0, OUTREACH_LIMITS.name) || null,
    });
  }
  const subject = input.subject.replace(/[\r\n]+/g, " ").trim().slice(0, OUTREACH_LIMITS.subject);
  const body = input.body.trim().slice(0, OUTREACH_LIMITS.body);
  if (!subject || !body) return { ok: false, error: "Subject and body are required." };
  const campaign = (input.campaign ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "mcp-draft";
  return { ok: true, campaign, subject, body, recipients };
}
