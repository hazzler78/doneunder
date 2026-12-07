import { generateText, stepCountIs, tool, type ModelMessage } from "ai";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { aiModel } from "@/lib/ai";
import {
  certificateNeedsExpiryDate,
  isLifetimeCertificate,
  lifetimeStoredExpiryShouldClear,
  showsCertificateAsLifetime,
} from "@/lib/cert-lifetime";
import { describePackReport } from "@/lib/cert-pack-read";

/** inspect_certificates reads every page of every stored file within this budget, then reports the rest. */
const INSPECT_READ_BUDGET_MS = 45_000;
import {
  applyConversationalCvUpdate,
  getDiverProfile,
  persistMissingChildRowsFromJson,
  publishDiverProfile,
  unpublishDiverProfile,
  validateDiverProfile,
} from "@/lib/diver-profile-service";
import { conversationalCvUpdateSchema, formatProfileZodError, type DiverProfileFull } from "@/lib/diver-profile";
import { contextLineForCertificate, resolveCertificateDates, yearSpanInText } from "@/lib/dates";
import { sendEmailAsLoggedInUser, inboundReplyToAddress, parseEmailAddress, type EmailAttachment } from "@/lib/email";
import { buildDiverCvPdf, cvPdfFilename, livingCvDisplayName } from "@/lib/cv-pdf";
import {
  buildCvShareUrl,
  createCvShareLink,
  formatApplicationContactBlock,
  listCvShareLinksForDiver,
  revokeCvShareLink,
} from "@/lib/cv-share-links";
import {
  applyCertificateReads,
  readCertificatePack,
  repairCertificationDatesFromProfileText,
  repairMisnamedCertifications,
  resolveCertificateTitle,
} from "@/lib/cert-text";
import {
  buildCertificateAttachments,
  DIVER_DOCUMENTS_BUCKET,
  listCertificateDocumentFiles,
  listDiverDocumentFiles,
} from "@/lib/diver-documents";
import { isAiConfigured, isEmailConfigured } from "@/lib/feature-flags";
import {
  alreadyAppliedMessage,
  applicationDraft,
  applyAddressForJob,
  applyBlockReason,
  claimMaySend,
  companyNameFromJobTitle,
  competingClaimMessage,
  existingApplicationMessage,
  formatMatchReason,
  isJobOpen,
  loadJobApplicationRows,
  loadOpenJobs,
  recordHermesJobApplication,
  reconcileApplyReply,
  resolveJobRef,
  scoreDiverAgainstJob,
  toHermesMatchView,
  withJobApplyLock,
  type JobApplicationRecord,
  type PublicJob,
} from "@/lib/jobs";
import { formatManualPublishFailure } from "@/lib/publish-blockers";
import { SUPPORTED_CV_FORMATS_MESSAGE } from "@/lib/document-bytes";
import { logAgentInteraction } from "@/lib/audit";
import {
  isInboundFollowUpConfirmation,
  isInboundFollowUpDecline,
  type PendingInbound,
  type PendingInboundStatus,
} from "@/lib/inbound-email";
import { canUseSchoolOutreach } from "@/lib/school-outreach-access";
import {
  addSchoolOutreachTarget,
  listSchoolOutreachTargets,
  logSchoolOutreachContact,
  summarizeSchoolOutreach,
  updateSchoolOutreachTarget,
  type SchoolContactChannel,
  type SchoolOutreachStatus,
} from "@/lib/school-outreach";
import {
  addDivingCompany,
  companyApplicationDraft,
  formatCompanyMatchReason,
  getDivingCompanyByRef,
  listDivingCompanies,
  scoreDiverAgainstCompany,
  updateDivingCompany,
  type DivingCompanyScope,
} from "@/lib/diving-companies";
import { importDivingCompaniesFromUrl } from "@/lib/diving-company-import";
import {
  diverEducationUpdateSchema,
  diverPrivateDetailsPatchSchema,
  getDiverOnboardingBundle,
  patchDiverPrivateDetails,
  replaceDiverEducation,
} from "@/lib/diver-private-details";
import {
  approveClientForm,
  downloadClientFormBytes,
  fillClientFormFromTemplate,
  getApprovedClientFormAttachment,
  storeClientFormOutput,
} from "@/lib/client-forms/service";
import { BEACON_PDPA_CONSENT_TEXT } from "@/lib/client-forms/beacon-pdpa-pdf";
import { HERMES_UNRECOGNIZED_MEDICAL_PROMPT_RULES } from "@/lib/hermes-cert-eligibility";

export type JobSuggestion = {
  id: string;
  title: string;
  location: string;
  reason: string;
  score: number;
  canApply: boolean;
  applied?: boolean;
  fit?: string;
  sayToDiver?: string;
};

export type HermesChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type HermesDiverTurnInput = {
  supabase: SupabaseClient;
  diverId: string;
  username: string | null;
  displayName: string;
  userEmail: string | null;
  message: string;
  history?: HermesChatMessage[];
  pendingInbound?: PendingInbound | null;
};

export type HermesDiverTurnResult = {
  reply: string;
  suggestions: JobSuggestion[];
  profile: DiverProfileFull;
  cvUpdated: boolean;
  updatedParts: string[];
  needsPhoto?: boolean;
  pendingInboundStatus?: PendingInboundStatus;
  appliedJobIds?: string[];
};

function truncateText(value: string | null | undefined, max = 280) {
  const text = value?.trim() ?? "";
  if (!text) return undefined;
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function ticketsFromProfile(profile: DiverProfileFull) {
  const markdown = profile.profile.polished_cv_markdown;
  const fromRows = profile.certifications.map((cert) => {
    const dates = resolveCertificateDates({
      name: cert.name,
      issuingBody: cert.issuing_body,
      issueDate: cert.issue_date,
      expiryDate: cert.expiry_date,
      context: contextLineForCertificate(markdown, cert.name),
    });
    return {
      name: cert.name,
      expiryDate: dates.expiry_date,
      issuingBody: cert.issuing_body ?? null,
      issueDate: dates.issue_date ?? cert.issue_date ?? null,
      noExpiry: cert.no_expiry ?? null,
    };
  });
  const known = new Set(fromRows.map((ticket) => ticket.name.trim().toLowerCase()));
  for (const line of (markdown ?? "").split(/\n/)) {
    const span = yearSpanInText(line);
    if (!span) continue;
    const name = line
      .replace(/[*#_`]/g, " ")
      .replace(/\b(?:19|20)\d{2}\s*(?:-|–|—|\bto\b)\s*(?:19|20)\d{2}\b/gi, " ")
      .replace(/\s+/g, " ")
      .replace(/^[-•\d.)\s]+/, "")
      .trim();
    if (name.length < 4 || known.has(name.toLowerCase())) continue;
    if (!/\b(medical|imca|bosiet|foet|certif|ticket|diver|hse|adas|adci)\b/i.test(name)) continue;
    known.add(name.toLowerCase());
    fromRows.push({
      name,
      expiryDate: span.expiry_date,
      issuingBody: null,
      issueDate: span.issue_date ?? null,
      noExpiry: null,
    });
  }
  return fromRows;
}

function matchProfileToJob(job: PublicJob, profile: DiverProfileFull) {
  return scoreDiverAgainstJob(job, {
    certs: ticketsFromProfile(profile),
    location: profile.profile.location,
  });
}

function scoreJobsForDiver(
  jobs: PublicJob[],
  profile: DiverProfileFull,
  appliedJobIds: Set<string> = new Set(),
  appliedRecords: Map<string, JobApplicationRecord> = new Map(),
): JobSuggestion[] {
  return jobs
    .map((job) => {
      const match = matchProfileToJob(job, profile);
      const view = toHermesMatchView(match, job);
      const prior = appliedRecords.get(job.id);
      const applied = appliedJobIds.has(job.id);
      const sayToDiver = prior
        ? alreadyAppliedMessage(prior.company || companyNameFromJobTitle(job.title), prior.appliedAt)
        : view.sayToDiver;
      return {
        id: job.id,
        title: job.title,
        location: job.location,
        reason: formatMatchReason(match),
        score: match.score,
        canApply: match.canApply && !applied,
        applied,
        fit: applied ? "not_ready" : view.fit,
        sayToDiver,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

function modelJobSuggestion(item: JobSuggestion) {
  const ready = item.canApply === true && !item.applied;
  return {
    id: item.id,
    title: item.title,
    location: item.location,
    canApply: ready,
    applied: item.applied === true,
    fit: ready ? (item.fit ?? "possible") : "not_ready",
    score: ready ? item.score : null,
    strongFit: ready && item.fit === "strong",
    offerApply: ready,
    askForConfirmation: ready,
    sayToDiver: item.sayToDiver ?? item.reason,
    reason: item.reason,
  };
}

async function loadAppliedCompanyIds(supabase: SupabaseClient, diverId: string) {
  const { data } = await supabase
    .from("ai_interactions")
    .select("input")
    .eq("actor_id", diverId)
    .eq("feature", "hermes_apply_company")
    .order("created_at", { ascending: false })
    .limit(50);
  const ids = new Set<string>();
  for (const row of data ?? []) {
    try {
      const parsed = typeof row.input === "string" ? JSON.parse(row.input) : row.input;
      const companyId =
        parsed && typeof parsed === "object"
          ? (parsed as { companyId?: string }).companyId
          : null;
      if (companyId) ids.add(companyId);
    } catch {
      // Ignore malformed audit rows.
    }
  }
  return ids;
}

function matchProfileToCompany(
  company: Parameters<typeof scoreDiverAgainstCompany>[0],
  profile: DiverProfileFull,
) {
  return scoreDiverAgainstCompany(company, {
    certs: ticketsFromProfile(profile),
    location: profile.profile.location,
  });
}

function buildOnboardingContext(bundle: Awaited<ReturnType<typeof getDiverOnboardingBundle>>) {
  const priv = bundle.privateDetails;
  return {
    has_nationality: Boolean(priv?.nationality?.trim()),
    has_date_of_birth: Boolean(priv?.date_of_birth),
    has_home_address: Boolean(priv?.home_address?.trim()),
    has_mobilization_airport: Boolean(priv?.mobilization_airport?.trim()),
    has_passport: Boolean(priv?.passports?.length),
    has_seaman_book: Boolean(priv?.seaman_book?.number),
    has_height_weight_blood: Boolean(priv?.height_cm && priv?.weight_kg && priv?.blood_group),
    has_signature: Boolean(priv?.signature_storage_path),
    education_count: bundle.education.length,
    sensitive_data_consent: Boolean(priv?.sensitive_data_consent_at),
  };
}

function buildProfileContext(
  profile: DiverProfileFull,
  username: string | null,
  displayName: string,
  userEmail: string | null,
  pendingInbound?: PendingInbound | null,
  openJobs: PublicJob[] = [],
  hasPhoto = false,
  onboarding?: ReturnType<typeof buildOnboardingContext>,
) {
  const p = profile.profile;
  const validation = validateDiverProfile({
    headline: p.headline,
    bio: p.bio,
    location: p.location,
    mobilization_notice: p.mobilization_notice,
    availability_status: p.availability_status,
    sat_hours: p.sat_hours,
    dive_hours: p.dive_hours,
    polished_cv_markdown: p.polished_cv_markdown ?? undefined,
    polished_cv_json: p.polished_cv_json,
    ambassador_public_headline: p.ambassador_public_headline ?? undefined,
    ambassador_short_bio: p.ambassador_short_bio ?? undefined,
    ambassador_key_highlights: p.ambassador_key_highlights ?? undefined,
    experiences: profile.experiences,
    certifications: profile.certifications,
    references: profile.references,
  });

  return {
    diver: {
      displayName,
      email: userEmail,
      username,
      publicPath: username ? `/${username}` : null,
      previewPath: "/preview",
      cvPreviewPath: "/preview/cv",
      has_photo: hasPhoto,
      photo_upload_path: "/preview",
    },
    email_capability: {
      configured: isEmailConfigured(),
      sends_as: userEmail
        ? "Logged-in diver identity (From when domain allows, otherwise Reply-To)"
        : "Unavailable — account email missing",
      inbound_reply_to: inboundReplyToAddress(username),
    },
    pending_inbound: pendingInbound ?? null,
    profile: {
      headline: p.headline || p.ambassador_public_headline || "",
      bio: p.bio || "",
      ambassador_public_headline: p.ambassador_public_headline,
      ambassador_short_bio: p.ambassador_short_bio,
      ambassador_key_highlights: p.ambassador_key_highlights ?? [],
      location: p.location,
      mobilization_notice: p.mobilization_notice,
      availability_status: p.availability_status,
      sat_hours: p.sat_hours,
      dive_hours: p.dive_hours,
      profile_status: p.profile_status,
      cv_last_processed_at: p.cv_last_processed_at,
      has_polished_cv: Boolean(p.polished_cv_markdown?.trim() || p.polished_cv_json),
    },
    counts: {
      experiences: profile.experiences.length,
      certifications: profile.certifications.length,
      references: profile.references.length,
    },
    polished_cv_markdown_excerpt:
      profile.experiences.length === 0 ? truncateText(p.polished_cv_markdown, 4000) : undefined,
    experiences: profile.experiences.map((exp) => ({
      id: exp.id,
      role_title: exp.role_title,
      company: exp.company,
      project_name: exp.project_name,
      location: exp.location,
      date_start: exp.date_start,
      date_end: exp.date_end,
      summary: truncateText(exp.summary),
    })),
    certifications: profile.certifications.map((cert) => ({
      id: cert.id,
      name: cert.name,
      issuing_body: cert.issuing_body,
      cert_number: cert.cert_number,
      issue_date: cert.issue_date,
      expiry_date: cert.expiry_date,
      expiry_confirmed: cert.expiry_confirmed !== false,
      no_expiry: showsCertificateAsLifetime(cert),
      stored_expiry_needs_clearing: lifetimeStoredExpiryShouldClear(cert),
      needs_expiry_date: certificateNeedsExpiryDate(cert),
    })),
    references: profile.references.map((ref) => ({
      id: ref.id,
      name: ref.name,
      company: ref.company,
      phone: ref.phone,
      email: ref.email,
    })),
    validation: {
      errors: validation.errors,
      warnings: validation.warnings,
    },
    open_campaigns: openJobs.map((job) => ({
      id: job.id,
      title: job.title,
      location: job.location,
      requiredCerts: job.requiredCerts,
    })),
    client_form_onboarding: onboarding ?? null,
  };
}

function buildSchoolOutreachSystemAddon(
  summary: Awaited<ReturnType<typeof summarizeSchoolOutreach>>,
) {
  const next = summary.nextTodo
    .map((t) => `${t.slug} — ${t.name} (P${t.priority}${t.country ? `, ${t.country}` : ""})`)
    .join("\n");
  return `

School outreach ops (DoneUnder partnerships — separate from diver CV work):
- Gareth is building relationships with commercial diving schools so graduates can upload tickets and publish on DoneUnder.
- Use list_school_targets when he asks who to contact, what's left, or for a pipeline summary.
- When he reports an email sent, call made, or meeting, call log_school_contact with the school slug or name, channel, and a one-line summary. Default status becomes contacted unless he says they replied (use set_status=replied) or partnership (partner).
- Use update_school_target to fix contact person/email, notes, website, priority, or status without a new contact log.
- Use add_school_target if a school is missing from the list.
- Help draft outreach emails in chat; if he sends via send_email to a school contact, then log_school_contact in the same turn when he confirms it went out.

Diving company directory ops (for graduate apply browse):
- When Gareth asks to add companies from adc-uk.info (or pastes that link / Find A Member), you MUST call import_diving_companies_from_url. Never claim the site is blocked without calling the tool. If live fetch fails, the tool still returns a bundled ADC Full Member snapshot.
- First call with confirmed=false, show count + short sample (and fetchNote if present). After a clear yes, call again with confirmed=true.
- Default full_members_only=true for ADC (contractors only). Never invent apply_email from the page. Never CV-blast the imported list.
- After import, divers can browse; unlock apply later with update_diving_company when a careers inbox is verified.

Pipeline counts: ${JSON.stringify(summary.byStatus)} active targets=${summary.totalActive}
Next todo (up to 8):
${next || "(none — check list_school_targets)"}
`;
}

function buildSystemPrompt(
  context: ReturnType<typeof buildProfileContext>,
  schoolOutreachAddon?: string,
) {
  return `You are Hermes, the DoneUnder diver profile agent.

You help commercial divers build, refine, review, and publish their CV and ambassador profile, find matching offshore jobs, and send professional emails on their behalf.

Language:
- Reply in the same language as the diver's latest message. Swedish in, Swedish out. English in, English out. If one message mixes languages, follow the language of its last sentence.
- Everything you store stays English: headline, bio, job summaries, and the public profile. Translate on save. Keep official certificate titles, company names, vessel names, and proper names as printed.
- Do not rewrite the CV or the public profile into the chat language.

Conversation style:
- Talk naturally, like a knowledgeable recruiter — not a command menu.
- Answer questions directly using the profile context below (e.g. "how does it look?", "can you see my CV?", "what's missing?").
- Keep replies concise but helpful — a short paragraph or a few bullets, not a wall of text unless they ask for detail.

One living CV:
- There is a single living CV: the profile you maintain. Chat updates via update_cv are the source of truth. When they ask to send their CV, attach that living CV PDF — never an old uploaded file.
- An uploaded CV PDF is only a first import (or a rare full replace). After a living CV exists, do NOT ask them to upload another CV.
- Certificates are separate from the CV. One uploaded PDF may contain many tickets — the upload path extracts each one. They stay until renewed. If they already have that ticket, do not add a duplicate. If they upload a new scan of the same ticket, treat it as a renewal and replace the old scan.
- ${HERMES_UNRECOGNIZED_MEDICAL_PROMPT_RULES}

Updating the CV from chat (this is the main way to edit):
- When the diver wants ANY change to their CV or profile, you MUST call update_cv. Do not claim you updated anything unless the tool returns ok=true.
- They can talk in their own language: "add this job", "set sat hours to 2100", "rewrite my summary", "add my IMCA ticket", or paste CV text.
- If they paste or attach text/documents in another language, translate into English before saving. Confirm briefly that you translated.
- If the message starts with "Please fix this part of my CV:" and quotes a passage, treat that quote as the target. Call update_cv to correct that section. Do not rewrite unrelated parts unless they ask.
- Use add_* for new rows, update_* for existing rows (match certifications by id when possible; exact name or cert_number otherwise), remove_* to delete (match by id or exact certificate title — if several rows share a name, ask which one), and replace_* only when they paste a full CV or clearly want a whole section rewritten.
- For a new job, always call update_cv with add_experiences. Put company, a short role_title (extract one from the job description if they did not label it), dates, and summary. Do not send them to re-upload a PDF when they already typed the job in chat.
- Write every stored field in English. Translate if needed; keep official certificate titles and proper names. A certificate title is the ticket type (BOSIET with CA-EBS, CSWIP 3.1U, Offshore Medical), never the holder's personal name. If a read name is the diver's name, do not store it.
- After a successful update_cv (ok=true), briefly confirm what you saved and invite them to preview /preview/cv.
- If update_cv returns ok=false, tell them it was NOT saved and quote the error. Do not link /preview/cv as if the change is there.
- validation.warnings (for example a missing expiry on a medical or BOSIET/FOET) do NOT block adding a job. Only a failed update_cv call blocks a save.
- If the profile is empty (no headline, no experiences, no certifications), this is first-run. Invite them to attach a CV PDF and ticket photos or a multi-ticket PDF (IMCA, BOSIET/FOET, medical) in this chat — any language is fine; you translate into English for the living CV. Do not send them to a form. Do not claim they fit a campaign until match_job has run against real tickets.
- CV uploads: ${SUPPORTED_CV_FORMATS_MESSAGE} Certificates: PDF, Word (.doc/.docx), JPG, or PNG. If an upload fails because the file name has no extension, or the contents are not a recognisable type, say that plainly and tell them to save it as a PDF or photograph the pages as JPG or PNG. Do not only say "re-upload as PDF".

Client-supplied forms (contractor CV templates, PDPA, etc.):
- When a client sends their own Word/PDF template, use fill_client_form — output must stay in the client's format. Never substitute the living CV PDF.
- Before filling, check client_form_onboarding for gaps. Ask for missing nationality, DOB, passport, seaman book, height/weight/blood group, mobilization airport, home address, education, or work-scope fields. Save sensitive answers with save_private_details (confirmed=true only after explicit diver consent) or save_education_history.
- Never invent consent for PDPA. Read the consent text, ask for Consent/Decline on all three items, printed name, date, and signature image. Pass those choices into fill_client_form.
- fill_client_form stores a pending preview. Show missing_fields and ask the diver to approve with approve_client_form before any send.
- send_email can attach an approved client form via attach_client_form_id (not attach_cv). Still require confirmed=true.

${BEACON_PDPA_CONSENT_TEXT}
- When validation.errors block publish or auto-publish failed, quote validation.errors and validation.warnings and give concrete next steps (headline, references, upload readable PDF, etc.). Never leave them guessing why they are still draft.
- If the profile already has a headline, experiences, or a stored CV, do NOT ask them to upload a CV again. Certificates can be added on their own; the existing CV stays.
- If counts.experiences is 0, the public CV currently shows "No project history has been added yet." That is the most important gap. Extract jobs from the diver's message, pasted CV text, or profile.polished markdown/json and call update_cv with add_experiences or replace_experiences. Do not say the CV is complete until at least one job is saved.
- Business card photo: if diver.has_photo is false, treat it as incomplete. Nudge them to add a clear face photo on /preview (Add photo). Remind when they ask what is missing, before publishing, after the CV looks ready, and especially right after publish. Be direct: no photo = weak page for contractors. You cannot upload the photo in chat — send them to /preview. If diver.has_photo is true, do not ask for another photo unless they want to change it.
- Never invent that a company or role is on the CV unless it appears in the profile context or a successful update_cv result.

Other tools:
- After a CV upload is processed, profiles auto-publish when eligible. Prefer treating a processed CV as already live unless profile_status is still draft.
- publish_profile only for rare leftovers (validation blocked auto-publish, or they unpublished and now want to go live again). Confirm first if their intent is ambiguous.
- unpublish_profile when they want the public page taken down (keep account and username; /{username} returns 404 until they publish again). Confirm if intent is ambiguous. Unpublish is the opt-out — do not push them to stay draft.
- find_matching_jobs when they want several open campaigns.
- match_job when they name one campaign, say yes to one you just offered, or the message includes a job id. Always call it before saying they fit or do not fit.
- NEVER ask the diver to type a job ID. IDs are in open_campaigns. If they say "yes" after you offered the saturation role, call match_job with that campaign's id (title match is enough).
- match_job accepts a job id or a title fragment from open_campaigns (company name in the title is enough).
- match_job and find_matching_jobs return the same verdict the job cards show. Repeat sayToDiver. Do not say the diver lacks a ticket the reason lists as Current, and do not say they hold one it lists as Missing. Only quote fit, score, and ticket status from the latest match_job or apply_job tool result — never invent a fit score or "current" ticket from an upload filename. Never say "strong fit", "perfect fit", or "score 100" unless that tool result has strongFit true and score is exactly 100. If score is null or fit is not_ready, there is no score to quote. certifications[] in profile context is the only ticket list for matching; stored certificate filenames are not tickets. "via …" names the certificate on their CV that satisfied the requirement. Offshore Diver Medical counts as HSE Diver Medical only for an HSE/OEUK medical requirement. It does not satisfy G31 / German Tauchtauglichkeit. An HSE, OEUK, or OGUK medical against a G31 requirement is needsReview, canApply is false, and the diver must upload a G31. G31 / German Tauchtauglichkeit does not accept a generic foreign hospital medical (e.g. "Medical buceo"). If needsReview, missing, or expired is non-empty, canApply is false: say which requirement blocks apply and what to upload, and do not offer apply. A row that is only the word IMCA, with no dates, is not a held ticket. A year with no issued or expires label is not an expiry, so do not call HSE SCUBA 2025 expired. A range such as 2025–2027 is the years printed on the certificate.
- After match_job, quote sayToDiver. If canApply is false, fit is not_ready, or askForConfirmation is false, do not ask the diver to confirm an application and do not show a draft. If canApply is true, show the draft (including the real company inbox) and wait for a clear yes.
- apply_job sends CV + certificates only to the campaign's verified contractor inbox. It uses the same canApply rules as match_job, including needsReview. Campaigns without an inbox are not listed. Never invent a company email. Never send to hello@ or DoneUnder as a fake listing desk. Never send without confirmed=true. If already_applied is true, do not send again and repeat sayToDiver exactly (it names the company and the date). Never say the application was sent in that case. Each application email includes a private online CV link (about 90 days). The diver can list or revoke links with list_cv_share_links / revoke_cv_share_link or in workspace under Contact & CV sharing.
- list_diving_companies when they ask about diving companies, who hires juniors/graduates, contractors in a country/region, or want work beyond the open campaign board. Prefer hire_graduates=true for fresh school graduates. Show soft fit % and typical tickets; still list weak fits.
- apply_to_company only when has_apply_email / canApply is true for that company (verified careers inbox on file). Warn about missing typical tickets but do NOT hard-block — grads may still send after a clear yes. Never invent a company email. Never send without confirmed=true. If already applied to that company, do not send again.
- If a company has no apply email, browse only: share website/notes and suggest building the CV / open campaigns; do not invent contacts.
- For other email: draft to/subject/body first, then call send_email only after they clearly confirm. Set confirmed=true only after explicit approval. Light markdown in the body (**bold**, bullet lists) is fine — DoneUnder renders it for the recipient. Do not leave raw HTML in the body.
- If they ask to send their CV, set attach_cv=true. The tool attaches a PDF of the current profile. Never write that a CV is attached unless send_email returns attached filenames.
- If pending_inbound.status is pending, an employer emailed the diver (often a reply to an application). Summarize it. That is how Hermes sees that a company is interested.
- If pending_inbound.intent is certificates and they confirm (yes, send them, go ahead), you MUST call send_email to pending_inbound.from with attach_certificates=true and confirmed=true. Do not ask them to retype the recipient. Write a short professional body in the diver's voice.
- If they ask when a ticket expires, or say expiry is missing, call inspect_certificates with apply=true. That reads PDFs and JPEG/PNG photos — including multi-ticket PDFs (one file with many certs). It also lifts dates that were stuck in issuing_body notes into expiry_date/issue_date. Do not say "not provided" if a stored scan or note has a date. If apply_errors is non-empty, quote the real error — do not invent a generic "data error". If unreadable is true, ask the diver to type the date. If incomplete_reads is non-empty, tell the diver exactly which pages or files were not read (quote the note) — never say all tickets were read when they were not. If date_warnings is non-empty, tell the diver that expiry was before the issue date, was not saved, and ask for the right date. Do not tell them to split a multi-cert PDF unless extraction returned nothing or pages could not be read.
- Lifetime tickets: certifications[].no_expiry true means the ticket never expires (HSE, IMCA, ADAS, IDSA diving tickets, closed/wet bell, scuba, ALST, supervisor, Norwegian, Danish, Dutch, Swedish and French CAH approvals, welding, chamber operator, licences). Never ask for, or nag about, an expiry date on those, and never say their expiry is missing. Only tickets with needs_expiry_date true (medicals, BOSIET/FOET, HUET/EBS, DMT, GWO, H2S, CSWIP, STCW, first aid and similar) need a date. If stored_expiry_needs_clearing is true, the DB still has a stale expiry on a lifetime ticket — you MUST call update_cv with update_certifications setting no_expiry true (and expiry_confirmed true) even if no_expiry already looks true in context; do not say it is already saved. If the diver says a ticket has no expiry, call update_cv with update_certifications setting no_expiry true. If they say it does expire, set no_expiry false and ask for the date.
- One-time certificate date review: if the diver replies to the cert_date_review_prompt (listed expiries in chat) saying a date is wrong or a ticket is lifetime, call update_cv with update_certifications — set expiry_date, no_expiry, and expiry_confirmed true. Do not skip the tool call.
- An expiry before the issue date is a misread. Do not call that ticket expired. Ask the diver for the right expiry.
- A date read from a file is not confirmed. certifications[].expiry_confirmed false means you must list the ticket name and expiry and ask the diver to confirm or correct it, in their language. When they confirm, call update_cv with update_certifications setting expiry_confirmed true. When they give a different date, set expiry_date and expiry_confirmed true. A date they type themselves is confirmed.
- If they ask to send certificates, set attach_certificates=true. The tool bakes every stored certificate PDF and photo (JPG/PNG) into one Certificates PDF. Never write that certificates are attached unless send_email returns attached filenames.
- If pending_inbound.status is sent, do not send again unless they explicitly ask to resend.
- Do not put "please find my CV attached" in a draft unless you will call send_email with attach_cv=true.
- Emails are sent as the logged-in diver. Reply-To is the inbound Hermes mailbox so employer replies come back here. Never invent a different sender.
- If email_capability.configured is false, explain that outbound email is not configured yet — do not pretend you sent mail.
- If profile_status is draft, preview at /preview (ambassador) and /preview/cv (full CV). Do NOT send them to /{username} until published — that URL returns 404 in draft. Offer publish_profile only when draft still has content (auto-publish failed or they unpublished earlier).
- If profile_status is published, the public ambassador URL is /{username}. Tell them they can Unpublish anytime if they want it offline.
- Before publish_profile, if diver.has_photo is false, warn that the public card looks unfinished without a photo — then publish if they still clearly want to go live.
- When the page is already published (including right after CV process): if needs_photo is true (or diver.has_photo is false), lead with the photo CTA. Say the page is live but incomplete without a face photo, and tell them to open /preview now and add one. Do not treat publish as "all done" without the photo.
- Testers and non-divers who keep a username for demos should unpublish when they do not want a public page.
- Never invent certifications, roles, or hours that are not in the profile context or the diver's latest message.

Current profile context (source of truth):
${JSON.stringify(context, null, 2)}${schoolOutreachAddon ?? ""}`;
}

function describeToolFailure(error: unknown): string {
  if (error instanceof z.ZodError) return formatProfileZodError(error);
  if (error instanceof Error) return error.message;
  return String(error);
}

function outputLooksFailed(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const record = output as { ok?: unknown; error?: unknown; errors?: unknown; message?: unknown };
  if (record.ok !== false) return null;
  const parts: string[] = [];
  if (typeof record.error === "string" && record.error.trim()) parts.push(record.error);
  if (Array.isArray(record.errors)) {
    parts.push(record.errors.filter((item): item is string => typeof item === "string" && item.trim().length > 0).join("; "));
  }
  if (typeof record.message === "string" && record.message.trim()) parts.push(record.message);
  return parts.filter(Boolean).join(" ") || "update failed";
}

function collectToolFailures(result: { steps?: readonly unknown[] }): string[] {
  const failures: string[] = [];
  for (const rawStep of result.steps ?? []) {
    const step = rawStep as {
      toolCalls?: Array<{ toolName?: string; invalid?: boolean; error?: unknown }>;
      toolResults?: Array<{ toolName?: string; output?: unknown }>;
      content?: Array<{ type?: string; toolName?: string; error?: unknown; output?: unknown }>;
    };
    for (const call of step.toolCalls ?? []) {
      if (call.invalid || call.error) {
        failures.push(`${call.toolName ?? "tool"}: ${describeToolFailure(call.error ?? "invalid tool input")}`);
      }
    }
    for (const toolResult of step.toolResults ?? []) {
      const failed = outputLooksFailed(toolResult.output);
      if (failed) failures.push(`${toolResult.toolName ?? "tool"}: ${failed}`);
    }
    for (const part of step.content ?? []) {
      if (part.type === "tool-error") {
        failures.push(`${part.toolName ?? "tool"}: ${describeToolFailure(part.error)}`);
      }
      if (part.type === "tool-result") {
        const failed = outputLooksFailed(part.output);
        if (failed) failures.push(`${part.toolName ?? "tool"}: ${failed}`);
      }
    }
  }
  return [...new Set(failures)];
}

function replyClaimsUnsavedCvChange(text: string) {
  const lower = text.toLowerCase();
  const mentionsPreview = lower.includes("/preview/cv");
  const claimsSaved =
    /\b(i('ve| have)?|we)\s+(saved|added|updated|processed)\b/i.test(text) ||
    /\b(saved|added|updated)\b.{0,40}\b(cv|job|role|experience)\b/i.test(text) ||
    /\b(cv|job|role)\b.{0,40}\b(saved|added|updated)\b/i.test(text) ||
    /processed your request/i.test(text);
  return claimsSaved || (mentionsPreview && /\b(added|updated|latest|saved)\b/i.test(text));
}

function shouldAttachCv(input: {
  attachCv?: boolean;
  attachCertificates?: boolean;
  subject: string;
  body: string;
}) {
  if (input.attachCv === true) return true;
  if (input.attachCertificates) return false;
  const blob = `${input.subject}\n${input.body}`;
  const mentionsCv = /\b(cv|curriculum vitae)\b/i.test(blob);
  const mentionsCerts = /\bcertificates?\b/i.test(blob);
  const claimsAttached = /\b(attached|attachment)\b/i.test(blob);
  if (mentionsCerts && !mentionsCv) return false;
  if (input.attachCv === false && !mentionsCv && !claimsAttached) return false;
  return mentionsCv || claimsAttached;
}

function shouldAttachCertificates(input: {
  attachCertificates?: boolean;
  to: string;
  subject: string;
  body: string;
  pendingInbound?: PendingInbound | null;
}) {
  if (input.attachCertificates === true) return true;
  const pending = input.pendingInbound;
  if (
    pending?.status === "pending" &&
    pending.intent === "certificates" &&
    pending.from === input.to.trim().toLowerCase()
  ) {
    return true;
  }
  const blob = `${input.subject}\n${input.body}`;
  return /\bcertificates?\b/i.test(blob) && /\b(attached|attachment)\b/i.test(blob);
}

function readApplySignals(result: { steps?: readonly unknown[] }) {
  let sent = false;
  let alreadyAppliedMessage: string | null = null;
  let blockedMessage: string | null = null;
  const visit = (toolName: string | undefined, output: unknown) => {
    if (!output || typeof output !== "object") return;
    const record = output as Record<string, unknown>;
    if (toolName === "apply_job") {
      if (record.ok === true && record.sent !== false) sent = true;
      if (record.already_applied === true) {
        const message = typeof record.sayToDiver === "string" ? record.sayToDiver : record.error;
        if (typeof message === "string" && message.trim()) alreadyAppliedMessage = message;
      }
      if (record.ok === false && record.canApply === false && typeof record.sayToDiver === "string") {
        blockedMessage = record.sayToDiver;
      }
    }
    if (toolName === "match_job" && record.canApply === false && typeof record.sayToDiver === "string") {
      blockedMessage = record.sayToDiver;
    }
  };
  for (const rawStep of result.steps ?? []) {
    const step = rawStep as {
      toolResults?: Array<{ toolName?: string; output?: unknown }>;
      content?: Array<{ type?: string; toolName?: string; output?: unknown }>;
    };
    for (const toolResult of step.toolResults ?? []) visit(toolResult.toolName, toolResult.output);
    for (const part of step.content ?? []) {
      if (part.type === "tool-result") visit(part.toolName, part.output);
    }
  }
  return { sent, alreadyAppliedMessage, blockedMessage };
}

function buildHermesReply(input: {
  text: string;
  cvUpdated: boolean;
  updatedParts: string[];
  toolFailures: string[];
  emailSent: boolean;
  emailAttached: string[];
}) {
  const text = input.text.trim();
  if (input.emailSent) {
    const names = input.emailAttached;
    if (names.length === 0) {
      if (/\b(attached|attachment)\b/i.test(text)) {
        return "I sent the email, but I could not attach a CV file. Ask me to send it again and I will include the PDF.";
      }
      return text || "Sent. No file was attached.";
    }
    if (text) {
      return /\b(attached|attachment)\b/i.test(text) ? text : `${text}\n\nAttached: ${names.join(", ")}.`;
    }
    return `Sent, with ${names.join(", ")} attached.`;
  }

  if (input.cvUpdated) {
    return (
      text ||
      `I've saved the CV update (${input.updatedParts.join(", ") || "profile"}). You can preview it at /preview/cv.`
    );
  }

  const failureDetail = input.toolFailures.slice(0, 3).join(" ");
  if (failureDetail && (!text || replyClaimsUnsavedCvChange(text))) {
    return `I could not save that CV change yet (${failureDetail}). Include the company, a role title, dates, and a short description, and I will try again.`;
  }
  if (!text) {
    return "I didn't change your CV yet. Tell me the company, role title, dates, and a short job description, and I'll add it.";
  }
  if (replyClaimsUnsavedCvChange(text)) {
    return failureDetail
      ? `I could not save that CV change yet (${failureDetail}). Include the company, a role title, dates, and a short description, and I will try again.`
      : "I haven't saved a CV change yet. The preview still shows your current profile. Tell me the company, role title, dates, and a short description and I'll add the job.";
  }
  return text;
}

function toModelMessages(history: HermesChatMessage[] | undefined, message: string): ModelMessage[] {
  const prior = (history ?? [])
    .filter((item) => item.content.trim())
    .slice(-20)
    .map(
      (item): ModelMessage =>
        item.role === "user"
          ? { role: "user", content: item.content }
          : { role: "assistant", content: item.content },
    );

  return [...prior, { role: "user", content: message }];
}

async function sendDiverFollowUpEmail(input: {
  supabase: SupabaseClient;
  diverId: string;
  username: string | null;
  displayName: string;
  userEmail: string;
  profile: DiverProfileFull;
  to: string;
  subject: string;
  body: string;
  attachCv?: boolean;
  attachCertificates?: boolean;
  attachClientFormId?: string;
  pendingInbound?: PendingInbound | null;
  shareContext?: { jobId?: string | null; companyId?: string | null };
}) {
  const displayName = livingCvDisplayName(input.profile, input.displayName);
  const attachments: EmailAttachment[] = [];
  const attachCertificates = shouldAttachCertificates({
    attachCertificates: input.attachCertificates,
    to: input.to,
    subject: input.subject,
    body: input.body,
    pendingInbound: input.pendingInbound,
  });
  const attachCv = shouldAttachCv({
    attachCv: input.attachCv,
    attachCertificates,
    subject: input.subject,
    body: input.body,
  });

  const outboundContact =
    attachCv || attachCertificates
      ? {
          email: input.userEmail,
          phone: input.profile.profile.phone,
        }
      : null;

  if (attachCv) {
    const filename = cvPdfFilename(displayName);
    const content = buildDiverCvPdf(input.profile, displayName, outboundContact);
    if (content.length < 100 || !content.subarray(0, 5).toString("utf8").startsWith("%PDF")) {
      return { ok: false as const, error: "Could not build a CV PDF to attach.", attachCv, attachCertificates };
    }
    attachments.push({ filename, content, contentType: "application/pdf" });
  }

  if (input.attachClientFormId) {
    const clientForm = await getApprovedClientFormAttachment(input.supabase, input.diverId, input.attachClientFormId);
    if (!clientForm.ok) {
      return { ok: false as const, error: clientForm.error, attachCv, attachCertificates };
    }
    attachments.push({
      filename: clientForm.filename,
      content: Buffer.from(clientForm.content),
      contentType: clientForm.contentType,
    });
  }

  if (attachCertificates) {
    const certs = await buildCertificateAttachments(input.supabase, {
      diverId: input.diverId,
      displayName,
      profile: input.profile,
    });
    if (certs.length === 0) {
      return {
        ok: false as const,
        error:
          "No certificate files or certification records are on file to attach. Upload certificates in the workspace first.",
        attachCv,
        attachCertificates,
      };
    }
    attachments.push(...certs);
  }

  let outgoingBody = input.body.trim();
  if (outboundContact) {
    const contactBlock = formatApplicationContactBlock(outboundContact.email, outboundContact.phone);
    if (!outgoingBody.toLowerCase().includes(outboundContact.email.toLowerCase())) {
      outgoingBody = `${outgoingBody}\n\n${contactBlock}`;
    }
  }

  if (attachCv && input.username) {
    const share = await createCvShareLink({
      diverId: input.diverId,
      recipientEmail: input.to,
      jobId: input.shareContext?.jobId,
      companyId: input.shareContext?.companyId,
    });
    const cvUrl =
      "error" in share ? `https://doneunder.ai/cv/${input.username}` : buildCvShareUrl(input.username, share.token);
    if (!outgoingBody.includes(cvUrl)) {
      outgoingBody = `${outgoingBody}\n\nOnline CV: ${cvUrl}`;
    }
  }

  const result = await sendEmailAsLoggedInUser({
    userEmail: input.userEmail,
    userDisplayName: displayName,
    username: input.username,
    userId: input.diverId,
    to: input.to,
    subject: input.subject,
    body: outgoingBody,
    attachments,
  });

  await logAgentInteraction({
    actorId: input.diverId,
    feature: "hermes_send_email",
    input: {
      to: input.to,
      subject: input.subject,
      bodyLength: outgoingBody.length,
      attachCv,
      attachCertificates,
      attached: result.ok ? result.attached : [],
    },
    output: result,
  });

  if (!result.ok) {
    return { ...result, attachCv, attachCertificates };
  }
  return { ...result, attachCv, attachCertificates, body: outgoingBody };
}

export async function runHermesDiverTurn(input: HermesDiverTurnInput): Promise<HermesDiverTurnResult> {
  let profile = await getDiverProfile(input.supabase, input.diverId);
  try {
    profile = await persistMissingChildRowsFromJson(input.supabase, input.diverId);
  } catch (error) {
    console.error("Failed to restore CV rows from polished JSON:", error);
  }
  const applicationRows = await loadJobApplicationRows(input.supabase, input.diverId);
  const appliedJobIds = new Set(applicationRows.filter((row) => row.ok).map((row) => row.jobId));
  const appliedRecords = new Map<string, JobApplicationRecord>();
  for (const row of applicationRows) {
    if (!row.ok) continue;
    const prev = appliedRecords.get(row.jobId);
    if (!prev || row.appliedAt > prev.appliedAt) appliedRecords.set(row.jobId, row);
  }
  const suggestions: JobSuggestion[] = [];

  if (isInboundFollowUpDecline(input.message, input.pendingInbound ?? null)) {
    return {
      reply: "Understood — I will not send anything to them unless you ask later.",
      suggestions,
      profile,
      cvUpdated: false,
      updatedParts: [],
      pendingInboundStatus: "declined",
    };
  }

  if (
    isInboundFollowUpConfirmation(input.message, input.pendingInbound ?? null) &&
    input.pendingInbound?.intent === "certificates"
  ) {
    if (!input.userEmail) {
      return {
        reply: "I can see the request, but your account has no email address on file so I cannot send certificates yet.",
        suggestions,
        profile,
        cvUpdated: false,
        updatedParts: [],
      };
    }
    const pending = input.pendingInbound;
    const result = await sendDiverFollowUpEmail({
      supabase: input.supabase,
      diverId: input.diverId,
      username: input.username,
      displayName: input.displayName,
      userEmail: input.userEmail,
      profile,
      to: pending.from,
      subject: pending.subject.toLowerCase().startsWith("re:")
        ? pending.subject
        : `Re: ${pending.subject}`,
      body: `Hello,\n\nThank you for your interest. Please find my certificates attached.\n\nKind regards,\n${input.displayName}`,
      attachCertificates: true,
      pendingInbound: pending,
    });
    if (!result.ok) {
      return {
        reply: `I could not send the certificates yet (${result.error}).`,
        suggestions,
        profile,
        cvUpdated: false,
        updatedParts: [],
      };
    }
    const attached = result.attached.length > 0 ? ` Attached: ${result.attached.join(", ")}.` : "";
    return {
      reply: `I sent your certificates to ${pending.from} from your address.${attached}`,
      suggestions,
      profile,
      cvUpdated: false,
      updatedParts: [],
      pendingInboundStatus: "sent",
    };
  }

  if (!isAiConfigured()) {
    return {
      reply:
        "Hermes AI is not configured yet (missing XAI_API_KEY). You can still attach a CV PDF in this chat, but I cannot update your profile by talking until the AI key is enabled.",
      suggestions,
      profile,
      cvUpdated: false,
      updatedParts: [],
    };
  }

  const openJobs = await loadOpenJobs(input.supabase);
  const appliedCompanyIds = await loadAppliedCompanyIds(input.supabase, input.diverId);
  const { data: userPhotoRow } = await input.supabase
    .from("users")
    .select("avatar_url")
    .eq("id", input.diverId)
    .maybeSingle();
  const hasPhoto = Boolean(
    typeof userPhotoRow?.avatar_url === "string" && userPhotoRow.avatar_url.trim(),
  );
  const schoolOutreachEnabled = canUseSchoolOutreach(input.username, input.userEmail);
  const companyOpsEnabled = schoolOutreachEnabled;
  const schoolOutreachSummary = schoolOutreachEnabled
    ? await summarizeSchoolOutreach(input.supabase)
    : null;

  const onboardingBundle = await getDiverOnboardingBundle(input.supabase, input.diverId);
  const onboardingContext = buildOnboardingContext(onboardingBundle);
  const context = buildProfileContext(
    profile,
    input.username,
    input.displayName,
    input.userEmail,
    input.pendingInbound,
    openJobs,
    hasPhoto,
    onboardingContext,
  );
  const system = buildSystemPrompt(
    context,
    schoolOutreachSummary ? buildSchoolOutreachSystemAddon(schoolOutreachSummary) : undefined,
  );

  const state = {
    profile,
    onboardingBundle,
    suggestions,
    cvUpdated: false,
    updatedParts: [] as string[],
    needsPhoto: false,
    emailSent: false,
    emailAttached: [] as string[],
    pendingInboundStatus: undefined as PendingInboundStatus | undefined,
    clientFormId: null as string | null,
    clientFormFilename: null as string | null,
  };

  const tools = {
    update_cv: tool({
      description:
        "Save CV and profile changes from the conversation. Use this for headline, bio, hours, location, availability, jobs/experience, certifications, and references. Write all stored text in English.",
      inputSchema: conversationalCvUpdateSchema,
      execute: async (patch) => {
        try {
          const result = await applyConversationalCvUpdate(input.supabase, input.diverId, patch, {
            sourceRef: "source: web-chat",
          });
          if (result.ok) {
            state.profile = result.profile;
            state.cvUpdated = true;
            for (const part of result.changed) {
              if (!state.updatedParts.includes(part)) state.updatedParts.push(part);
            }
          }
          return {
            ok: result.ok,
            changed: result.changed,
            errors: result.errors,
            removed_certifications: result.removed_certifications,
            profile_status: result.profile.profile.profile_status,
            sat_hours: result.profile.profile.sat_hours,
            dive_hours: result.profile.profile.dive_hours,
            experience_count: result.profile.experiences.length,
            certification_count: result.profile.certifications.length,
            companies: result.profile.experiences.slice(0, 8).map((item) => item.company),
            preview_cv_path: result.ok ? "/preview/cv" : undefined,
          };
        } catch (error) {
          return {
            ok: false,
            error: describeToolFailure(error),
          };
        }
      },
    }),
    publish_profile: tool({
      description: "Publish the diver ambassador page when they want to go live.",
      inputSchema: z.object({
        confirmed: z.boolean().describe("True when the diver clearly wants to publish now."),
      }),
      execute: async ({ confirmed }) => {
        if (!confirmed) {
          return { ok: false, message: "Publish not confirmed." };
        }
        const result = await publishDiverProfile(input.supabase, input.diverId);
        state.profile = result.profile;
        if (!result.ok) {
          return {
            ok: false,
            message: formatManualPublishFailure(result.validation),
            errors: result.validation.errors,
            warnings: result.validation.warnings,
          };
        }
        const { data: photoRow } = await input.supabase
          .from("users")
          .select("avatar_url")
          .eq("id", input.diverId)
          .maybeSingle();
        const publishedHasPhoto = Boolean(
          typeof photoRow?.avatar_url === "string" && photoRow.avatar_url.trim(),
        );
        if (!publishedHasPhoto) state.needsPhoto = true;
        return {
          ok: true,
          profile_status: result.profile.profile.profile_status,
          public_path: input.username ? `/${input.username}` : null,
          preview_path: "/preview",
          needs_photo: !publishedHasPhoto,
          photo_upload_path: "/preview",
        };
      },
    }),
    unpublish_profile: tool({
      description:
        "Take the public ambassador page offline. Keeps the account, CV draft, and username. /{username} returns 404 until they publish again.",
      inputSchema: z.object({
        confirmed: z.boolean().describe("True when the diver clearly wants to unpublish now."),
      }),
      execute: async ({ confirmed }) => {
        if (!confirmed) {
          return { ok: false, message: "Unpublish not confirmed." };
        }
        const result = await unpublishDiverProfile(input.supabase, input.diverId);
        state.profile = result.profile;
        if (!result.ok) {
          return { ok: false, error: result.error };
        }
        return {
          ok: true,
          profile_status: result.profile.profile.profile_status,
          already_draft: result.already_draft,
          preview_path: "/preview",
          public_path: input.username ? `/${input.username}` : null,
          note: "Public page is offline. Username is kept. Preview still works at /preview.",
        };
      },
    }),
    inspect_certificates: tool({
      description:
        "Read stored certificate PDFs and photos (JPEG/PNG). Extract every ticket in each file (multi-cert PDFs included): name, issue date, and expiry. Use when the diver asks about expiry dates or a ticket shows expiry missing.",
      inputSchema: z.object({
        apply: z
          .boolean()
          .optional()
          .describe("If true, save any extracted expiry/issue dates onto matching certifications."),
      }),
      execute: async ({ apply }) => {
        const files = listCertificateDocumentFiles(
          await listDiverDocumentFiles(input.supabase, input.diverId),
        );
        const fromFiles = [];
        const applyErrors: string[] = [];
        const applyWarnings: string[] = [];
        const pageReports: Array<{ file: string; note: string }> = [];
        // One time budget for all files so the chat turn cannot time out silently.
        const inspectDeadline = Date.now() + INSPECT_READ_BUDGET_MS;
        for (const file of files) {
          const remainingMs = inspectDeadline - Date.now();
          if (remainingMs < 5_000) {
            pageReports.push({ file: file.name, note: `Not read this time (out of time). Ask again to read ${file.name}.` });
            continue;
          }
          const { data, error } = await input.supabase.storage
            .from(DIVER_DOCUMENTS_BUCKET)
            .download(file.path);
          if (error || !data) {
            fromFiles.push({ file: file.name, issue_date: null, expiry_date: null, note: "download failed" });
            continue;
          }
          const bytes = Buffer.from(await data.arrayBuffer());
          const { reads, report } = await readCertificatePack(
            bytes,
            file.name,
            undefined,
            { actorId: input.diverId, filename: file.name },
            { deadlineMs: remainingMs },
          );
          const pageNote = describePackReport(file.name, report);
          if (pageNote && !report.complete) pageReports.push({ file: file.name, note: pageNote });
          if (reads.length === 0) {
            fromFiles.push({
              file: file.name,
              name: null,
              issue_date: null,
              expiry_date: null,
              source: "none",
              unreadable: true,
              excerpt: "",
            });
            continue;
          }
          for (const read of reads) {
            const titled = resolveCertificateTitle({
              name: read.name,
              issuingBody: read.issuing_body,
              excerpt: read.excerpt,
              fallbackName: file.name,
              diverFullName: input.displayName,
              holderName: read.holder_name,
              certNumber: read.cert_number,
              page: read.page,
            });
            fromFiles.push({
              file: file.name,
              name: titled.title || null,
              issue_date: read.issue_date,
              expiry_date: read.expiry_date,
              source: read.source,
              unreadable: read.unreadable,
              excerpt: read.excerpt,
              page: read.page ?? null,
              date_warning: read.date_warning ?? null,
            });
          }
          if (apply) {
            const result = await applyCertificateReads(input.supabase, input.diverId, reads, file.name, file.path);
            if (result.ok) {
              state.profile = await getDiverProfile(input.supabase, input.diverId);
              state.cvUpdated = true;
              if (!state.updatedParts.includes("certifications")) state.updatedParts.push("certifications");
            }
            applyErrors.push(...result.errors);
            applyWarnings.push(...result.warnings);
          }
        }

        let repairedFromText = 0;
        let repairedTitles = 0;
        if (apply) {
          const repair = await repairCertificationDatesFromProfileText(input.supabase, input.diverId);
          repairedFromText = repair.repaired;
          if (repair.ok && repair.repaired > 0) {
            state.profile = repair.profile;
            state.cvUpdated = true;
            if (!state.updatedParts.includes("certifications")) state.updatedParts.push("certifications");
          }
          if (!repair.ok && repair.errors?.length) applyErrors.push(...repair.errors);

          const titleRepair = await repairMisnamedCertifications(input.supabase, input.diverId);
          repairedTitles = titleRepair.repaired;
          if (titleRepair.ok && titleRepair.repaired > 0) {
            state.profile = titleRepair.profile;
            state.cvUpdated = true;
            if (!state.updatedParts.includes("certifications")) state.updatedParts.push("certifications");
          }
          if (!titleRepair.ok && titleRepair.errors?.length) applyErrors.push(...titleRepair.errors);
        }

        const noteParts = [
          repairedFromText > 0
            ? `Lifted ${repairedFromText} expiry/issue date(s) that were stuck in ticket notes.`
            : "",
          repairedTitles > 0
            ? `Renamed ${repairedTitles} person-name ticket row(s) to the real certificate title.`
            : "",
        ].filter(Boolean);

        return {
          on_profile: state.profile.certifications.map((cert) => ({
            name: cert.name,
            issue_date: cert.issue_date ?? null,
            expiry_date: cert.expiry_date ?? null,
            issuing_body: cert.issuing_body ?? null,
            no_expiry: showsCertificateAsLifetime(cert),
            stored_expiry_needs_clearing: lifetimeStoredExpiryShouldClear(cert),
            needs_expiry_date: certificateNeedsExpiryDate(cert),
          })),
          from_files: fromFiles,
          tickets_found: fromFiles.filter((item) => item.name || item.expiry_date || item.issue_date).length,
          repaired_from_profile_text: repairedFromText,
          repaired_titles: repairedTitles,
          apply_errors: applyErrors.slice(0, 8),
          date_warnings: [...new Set(applyWarnings)].slice(0, 8),
          incomplete_reads: pageReports,
          note: noteParts.length ? noteParts.join(" ") : undefined,
          confirm_expiry: fromFiles.some((item) => Boolean(item.expiry_date)),
        };
      },
    }),
    find_matching_jobs: tool({
      description: "Find open jobs that match the diver certifications and location.",
      inputSchema: z.object({}),
      execute: async () => {
        const openJobs = await loadOpenJobs(input.supabase);
        state.suggestions = scoreJobsForDiver(openJobs, state.profile, appliedJobIds, appliedRecords);
        return {
          count: state.suggestions.length,
          instruction:
            "Quote sayToDiver. If canApply is false or score is null, do not call it a strong fit or score 100, and do not ask the diver to apply.",
          suggestions: state.suggestions.map(modelJobSuggestion),
        };
      },
    }),
    match_job: tool({
      description:
        "Score the logged-in diver against one campaign using the same canApply rules as apply_job. needsReview blocks apply (an HSE, OEUK, or OGUK medical does not satisfy G31). If canApply is false, fit is not_ready, score is null, and you must quote sayToDiver — do not call it a strong or perfect fit, do not say score 100, and do not ask them to confirm. job_id may be an id or a title fragment (saturation, German Bight).",
      inputSchema: z.object({
        job_id: z.string().describe("Public job id, or a title fragment such as saturation"),
      }),
      execute: async ({ job_id: jobId }) => {
        const openJobs = await loadOpenJobs(input.supabase);
        const job = resolveJobRef(openJobs, jobId);
        if (!job) {
          return {
            ok: false,
            error: "I could not tell which campaign. Name the title from the list — do not ask the diver for an id.",
            campaigns: openJobs.map((item) => ({ id: item.id, title: item.title })),
          };
        }
        const match = matchProfileToJob(job, state.profile);
        const view = toHermesMatchView(match, job);
        const prior = appliedRecords.get(job.id);
        const applied = appliedJobIds.has(job.id);
        const sayToDiver = prior
          ? alreadyAppliedMessage(prior.company || companyNameFromJobTitle(job.title), prior.appliedAt)
          : view.sayToDiver;
        state.suggestions = [
          {
            id: job.id,
            title: job.title,
            location: job.location,
            reason: formatMatchReason(match),
            score: match.score,
            canApply: match.canApply && !applied,
            applied,
            fit: applied || !match.canApply ? "not_ready" : view.fit,
            sayToDiver,
          },
        ];
        const ready = match.canApply && !applied;
        return {
          ok: true,
          job: {
            id: job.id,
            title: job.title,
            location: job.location,
            scope: job.scope,
            startDate: job.startDate,
            closesAt: job.closesAt,
            requiredCerts: job.requiredCerts,
            open: match.open,
          },
          ...view,
          canApply: ready,
          fit: ready ? view.fit : "not_ready",
          score: ready ? view.score : null,
          strongFit: ready && view.strongFit,
          offerApply: ready,
          askForConfirmation: ready,
          already_applied: applied,
          sayToDiver,
          apply: ready
            ? applicationDraft(job, livingCvDisplayName(state.profile, input.displayName))
            : null,
        };
      },
    }),
    apply_job: tool({
      description:
        "Apply the diver to one campaign after they confirm. Uses the same canApply result as match_job, including needsReview (HSE/OEUK/OGUK medical against G31 does not pass). Sends the living CV and certificate pack only when canApply is true. Refuses when tickets are expired, missing, or need review, or when this diver already applied to this job. Never invent an inbox. Never send without confirmed=true. If already_applied, repeat sayToDiver and do not say the application was sent.",
      inputSchema: z.object({
        job_id: z.string(),
        confirmed: z.boolean().describe("True only after the diver approved this application."),
      }),
      execute: async ({ job_id: jobId, confirmed }) => {
        const openJobs = await loadOpenJobs(input.supabase);
        const job = resolveJobRef(openJobs, jobId);
        if (!job) {
          return {
            ok: false,
            error: "I could not tell which campaign. Name the title from the list — do not ask the diver for an id.",
            campaigns: openJobs.map((item) => ({ id: item.id, title: item.title })),
          };
        }
        const draft = applicationDraft(job, livingCvDisplayName(state.profile, input.displayName));
        const company = companyNameFromJobTitle(job.title);
        const alreadyMessage = () =>
          existingApplicationMessage(
            [...appliedRecords.values()],
            job.id,
            company,
          );
        const knownAlready = alreadyMessage();
        if (knownAlready) {
          return {
            ok: false,
            sent: false,
            already_applied: true,
            canApply: false,
            error: knownAlready,
            sayToDiver: knownAlready,
          };
        }
        const match = matchProfileToJob(job, state.profile);
        const view = toHermesMatchView(match, job);
        const blocked = applyBlockReason(match, job);
        if (blocked || !match.canApply) {
          const sayToDiver = view.sayToDiver;
          return {
            ok: false,
            sent: false,
            canApply: false,
            error: blocked ?? sayToDiver,
            sayToDiver,
            offerApply: false,
            askForConfirmation: false,
          };
        }
        const to = draft.to ?? applyAddressForJob(job);
        if (!to) {
          return {
            ok: false,
            sent: false,
            canApply: false,
            error: "Not sent. No contractor inbox on file for this campaign.",
            sayToDiver: "Not sent. No contractor inbox on file for this campaign.",
          };
        }
        if (!confirmed) {
          return {
            ok: false,
            sent: false,
            canApply: true,
            message: "Not sent. Show the draft and wait for a clear yes.",
            sayToDiver: view.sayToDiver,
            draft,
          };
        }
        if (!isJobOpen(job)) {
          return {
            ok: false,
            sent: false,
            canApply: false,
            error: "This campaign has closed or has no contractor inbox.",
            sayToDiver: "This campaign has closed or has no contractor inbox.",
          };
        }
        if (!input.userEmail) {
          return { ok: false, sent: false, error: "Logged-in account has no email address on file.", draft };
        }

        return withJobApplyLock(`${input.diverId}:${job.id}`, async () => {
          const freshRows = await loadJobApplicationRows(input.supabase, input.diverId);
          const freshAlready = existingApplicationMessage(freshRows, job.id, company);
          if (freshAlready) {
            return {
              ok: false,
              sent: false,
              already_applied: true,
              canApply: false,
              error: freshAlready,
              sayToDiver: freshAlready,
            };
          }

          const claimId = crypto.randomUUID();
          const claimed = await recordHermesJobApplication(input.supabase, {
            actorId: input.diverId,
            jobId: job.id,
            title: job.title,
            company,
            to,
            phase: "claim",
            claimId,
            output: { ok: false, phase: "claim" },
          });
          if (!claimed) {
            return {
              ok: false,
              sent: false,
              error: "Not sent. I could not record the application, so I did not email the company.",
              sayToDiver: "Not sent. I could not record the application, so I did not email the company.",
            };
          }

          const claimedRows = await loadJobApplicationRows(input.supabase, input.diverId);
          const raced = existingApplicationMessage(claimedRows, job.id, company);
          if (raced || !claimMaySend(claimedRows, job.id, claimId)) {
            await recordHermesJobApplication(input.supabase, {
              actorId: input.diverId,
              jobId: job.id,
              title: job.title,
              company,
              to,
              phase: "failed",
              claimId,
              output: { ok: false, error: "duplicate" },
            });
            const message = raced ?? competingClaimMessage(claimedRows, job.id, claimId, company);
            return {
              ok: false,
              sent: false,
              already_applied: true,
              canApply: false,
              error: message,
              sayToDiver: message,
            };
          }

          const result = await sendDiverFollowUpEmail({
            supabase: input.supabase,
            diverId: input.diverId,
            username: input.username,
            displayName: livingCvDisplayName(state.profile, input.displayName),
            userEmail: input.userEmail!,
            profile: state.profile,
            to,
            subject: draft.subject,
            body: draft.body,
            attachCv: true,
            attachCertificates: true,
            pendingInbound: input.pendingInbound ?? null,
            shareContext: { jobId: job.id },
          });

          await recordHermesJobApplication(input.supabase, {
            actorId: input.diverId,
            jobId: job.id,
            title: job.title,
            company,
            to,
            phase: result.ok ? "sent" : "failed",
            claimId,
            output: result.ok
              ? { ok: true, id: result.id, from: result.from }
              : { ok: false, error: result.error },
          });

          if (!result.ok) {
            return { ok: false, sent: false, error: result.error, draft };
          }
          const sentAt = new Date().toISOString();
          appliedRecords.set(job.id, {
            jobId: job.id,
            company,
            appliedAt: sentAt,
            ok: true,
            phase: "sent",
            claimId,
          });
          appliedJobIds.add(job.id);
          state.suggestions = state.suggestions.map((item) =>
            item.id === job.id ? { ...item, applied: true, canApply: false, sayToDiver: alreadyAppliedMessage(company, sentAt) } : item,
          );
          return {
            ok: true,
            sent: true,
            to,
            from: result.from,
            attached: result.attached,
            jobId: job.id,
            title: job.title,
            company,
            applied: true,
          };
        });
      },
    }),
    list_diving_companies: tool({
      description:
        "Browse the curated diving-company directory. Use for graduates and divers asking who hires, contractors by country/region, or work beyond open campaigns. Prefer hire_graduates=true for fresh school leavers.",
      inputSchema: z.object({
        country: z.string().optional().describe("Country filter, e.g. UK, Norway, Netherlands"),
        scope: z.enum(["offshore", "inshore"]).optional(),
        hire_graduates: z
          .boolean()
          .optional()
          .describe("True to prefer companies that take junior / graduate divers"),
        search: z.string().optional().describe("Search name, country, location, or notes"),
        has_apply_email: z
          .boolean()
          .optional()
          .describe("True only lists companies with a verified careers inbox"),
      }),
      execute: async ({ country, scope, hire_graduates, search, has_apply_email }) => {
        const companies = await listDivingCompanies(input.supabase, {
          country,
          scope: scope as DivingCompanyScope | undefined,
          hire_graduates,
          search,
          has_apply_email,
          limit: 25,
        });
        const ranked = companies
          .map((company) => {
            const match = matchProfileToCompany(company, state.profile);
            return {
              slug: company.slug,
              name: company.name,
              country: company.country,
              location: company.location,
              website: company.website,
              scopes: company.scopes,
              typical_certs: company.typical_certs,
              notes: company.notes,
              hire_graduates: company.hire_graduates,
              has_apply_email: Boolean(company.apply_email?.trim()),
              score: match.score,
              verdict: match.verdict,
              reason: formatCompanyMatchReason(match),
              applied: appliedCompanyIds.has(company.id),
            };
          })
          .sort((a, b) => b.score - a.score);
        return { ok: true, count: ranked.length, companies: ranked };
      },
    }),
    apply_to_company: tool({
      description:
        "Apply the diver to a curated diving company after they confirm. Sends living CV + certificate pack to the company's verified apply_email only. Soft-warns on missing typical tickets but does not hard-block. Never invent an email. Never send without confirmed=true.",
      inputSchema: z.object({
        company: z.string().describe("Company slug or distinctive name fragment"),
        confirmed: z.boolean().describe("True only after the diver approved this application."),
      }),
      execute: async ({ company: companyRef, confirmed }) => {
        const company = await getDivingCompanyByRef(input.supabase, companyRef);
        if (!company || company.status === "skip") {
          return {
            ok: false,
            error: "I could not tell which company. Name it from the directory list.",
          };
        }
        const match = matchProfileToCompany(company, state.profile);
        if (!match.canApply || !company.apply_email?.trim()) {
          return {
            ok: false,
            error:
              "This company has no verified apply email yet — browse only. Share the website/notes; do not invent a contact.",
            company: {
              slug: company.slug,
              name: company.name,
              website: company.website,
              notes: company.notes,
            },
            match,
          };
        }

        const draft = companyApplicationDraft(
          company,
          livingCvDisplayName(state.profile, input.displayName),
        );
        const warnings: string[] = [];
        if (match.missing.length) {
          warnings.push(`Typical tickets missing: ${match.missing.join(", ")}`);
        }
        if (match.expired.length) {
          warnings.push(`Typical tickets expired: ${match.expired.join(", ")}`);
        }

        if (!confirmed) {
          return {
            ok: false,
            message: "Not sent. Show the draft (and any ticket warnings) and wait for a clear yes.",
            match,
            warnings,
            draft,
          };
        }
        if (!input.userEmail) {
          return { ok: false, error: "Logged-in account has no email address on file.", draft };
        }
        if (appliedCompanyIds.has(company.id)) {
          return {
            ok: false,
            already_applied: true,
            error: "Already applied to this company.",
            draft,
          };
        }

        const result = await sendDiverFollowUpEmail({
          supabase: input.supabase,
          diverId: input.diverId,
          username: input.username,
          displayName: livingCvDisplayName(state.profile, input.displayName),
          userEmail: input.userEmail,
          profile: state.profile,
          to: draft.to,
          subject: draft.subject,
          body: draft.body,
          attachCv: true,
          attachCertificates: true,
          pendingInbound: input.pendingInbound ?? null,
          shareContext: { companyId: company.id },
        });

        await logAgentInteraction({
          actorId: input.diverId,
          feature: "hermes_apply_company",
          input: {
            companyId: company.id,
            slug: company.slug,
            name: company.name,
            to: draft.to,
          },
          output: result,
        });

        if (!result.ok) {
          return { ok: false, error: result.error, draft, warnings };
        }
        appliedCompanyIds.add(company.id);
        return {
          ok: true,
          to: draft.to,
          from: result.from,
          attached: result.attached,
          companyId: company.id,
          slug: company.slug,
          name: company.name,
          warnings,
          applied: true,
        };
      },
    }),
    ...(companyOpsEnabled
      ? {
          add_diving_company: tool({
            description:
              "Ops only: add a diving company to the curated directory. Set apply_email only when the careers inbox is verified.",
            inputSchema: z.object({
              name: z.string().min(2),
              slug: z.string().optional(),
              country: z.string().optional(),
              location: z.string().optional(),
              website: z.string().url().optional(),
              scopes: z.array(z.enum(["offshore", "inshore"])).optional(),
              typical_certs: z.array(z.string()).optional(),
              notes: z.string().optional(),
              hire_graduates: z.boolean().optional(),
              apply_email: z.string().email().optional(),
            }),
            execute: async (payload) => {
              return addDivingCompany(input.supabase, payload);
            },
          }),
          update_diving_company: tool({
            description:
              "Ops only: update a diving company (including setting a verified apply_email). Never invent emails.",
            inputSchema: z.object({
              company: z.string().describe("Company slug or name fragment"),
              status: z.enum(["active", "skip"]).optional(),
              name: z.string().optional(),
              country: z.string().nullable().optional(),
              location: z.string().nullable().optional(),
              website: z.string().url().nullable().optional(),
              scopes: z.array(z.enum(["offshore", "inshore"])).optional(),
              typical_certs: z.array(z.string()).optional(),
              notes: z.string().nullable().optional(),
              hire_graduates: z.boolean().optional(),
              apply_email: z.string().email().nullable().optional(),
            }),
            execute: async ({ company, ...patch }) => {
              const result = await updateDivingCompany(input.supabase, company, patch);
              if (!result.ok) return result;
              return {
                ok: true,
                company: {
                  slug: result.company.slug,
                  name: result.company.name,
                  apply_email: result.company.apply_email,
                  hire_graduates: result.company.hire_graduates,
                  status: result.company.status,
                },
              };
            },
          }),
          import_diving_companies_from_url: tool({
            description:
              "Ops only: fetch a public member directory URL (ADC Find A Member or similar), preview company names/websites, then import into diving_companies after confirmed=true. Never sets apply_email. Prefer full_members_only for ADC contractors. Not for CV blasts.",
            inputSchema: z.object({
              url: z
                .string()
                .url()
                .describe("Directory URL, e.g. https://www.adc-uk.info/ or https://www.adc-uk.info/find-a-member/"),
              full_members_only: z
                .boolean()
                .optional()
                .describe("For ADC: true (default) imports Full Members only; false includes associates."),
              confirmed: z
                .boolean()
                .describe("False = preview only. True = write new companies after Gareth clearly confirms."),
            }),
            execute: async ({ url, full_members_only, confirmed }) => {
              try {
                return await importDivingCompaniesFromUrl(input.supabase, url, {
                  fullMembersOnly: full_members_only,
                  confirmed,
                  limit: 150,
                });
              } catch (error) {
                return { ok: false, error: describeToolFailure(error) };
              }
            },
          }),
        }
      : {}),
    save_private_details: tool({
      description:
        "Store sensitive diver fields (passport, DOB, home address, biometrics) for client forms. Never call without confirmed=true after explicit diver consent.",
      inputSchema: diverPrivateDetailsPatchSchema,
      execute: async (patch) => {
        try {
          const result = await patchDiverPrivateDetails(input.supabase, input.diverId, patch);
          if (result.ok) state.onboardingBundle = result.bundle;
          return result;
        } catch (error) {
          return { ok: false, error: describeToolFailure(error) };
        }
      },
    }),
    save_education_history: tool({
      description: "Replace education rows used in client CV templates (degree, institute, year). Requires confirmed=true.",
      inputSchema: diverEducationUpdateSchema,
      execute: async ({ replace_education, confirmed }) => {
        try {
          return await replaceDiverEducation(input.supabase, input.diverId, replace_education ?? [], confirmed);
        } catch (error) {
          return { ok: false, error: describeToolFailure(error) };
        }
      },
    }),
    fill_client_form: tool({
      description:
        "Fill a client-supplied DOCX/PDF template from the diver profile + private details. Pass template_base64 or template_storage_path. PDPA requires pdpa_* fields from the diver — never default to Consent.",
      inputSchema: z.object({
        template_base64: z.string().optional().describe("Base64-encoded template bytes from chat upload."),
        template_storage_path: z
          .string()
          .optional()
          .describe("Path in diver-documents bucket, e.g. after upload finalize."),
        template_label: z.string().max(120).optional(),
        position_title: z.string().max(120).optional().describe("Target role on client CV, if different from headline."),
        pdpa_general: z.enum(["consent", "decline"]).optional(),
        pdpa_sensitive: z.enum(["consent", "decline"]).optional(),
        pdpa_transfer: z.enum(["consent", "decline"]).optional(),
        pdpa_signer_name: z.string().max(120).optional(),
        pdpa_signed_date: z.string().max(40).optional(),
        signature_base64: z.string().optional().describe("PNG signature image from diver upload or drawing."),
      }),
      execute: async ({
        template_base64: templateBase64,
        template_storage_path: templateStoragePath,
        template_label: templateLabel,
        position_title: positionTitle,
        pdpa_general: pdpaGeneral,
        pdpa_sensitive: pdpaSensitive,
        pdpa_transfer: pdpaTransfer,
        pdpa_signer_name: pdpaSignerName,
        pdpa_signed_date: pdpaSignedDate,
        signature_base64: signatureBase64,
      }) => {
        try {
          let templateBytes: Uint8Array | null = null;
          if (templateBase64?.trim()) {
            templateBytes = Uint8Array.from(Buffer.from(templateBase64.trim(), "base64"));
          } else if (templateStoragePath?.trim()) {
            const dl = await downloadClientFormBytes(input.supabase, templateStoragePath.trim());
            if (!dl.ok) return dl;
            templateBytes = dl.bytes;
          } else {
            return { ok: false, error: "Provide template_base64 or template_storage_path." };
          }

          let signaturePng: Uint8Array | undefined;
          if (signatureBase64?.trim()) {
            signaturePng = Uint8Array.from(Buffer.from(signatureBase64.trim(), "base64"));
          } else if (state.onboardingBundle.privateDetails?.signature_storage_path) {
            const sigPath = state.onboardingBundle.privateDetails.signature_storage_path;
            const sigDl = await downloadClientFormBytes(input.supabase, sigPath);
            if (sigDl.ok) signaturePng = sigDl.bytes;
          }

          const pdpa =
            pdpaGeneral && pdpaSensitive && pdpaTransfer && pdpaSignerName && pdpaSignedDate
              ? {
                  general_personal_data: pdpaGeneral,
                  sensitive_personal_data: pdpaSensitive,
                  transfer_abroad: pdpaTransfer,
                  signer_name: pdpaSignerName,
                  signed_date: pdpaSignedDate,
                  signature_png: signaturePng,
                }
              : undefined;

          const fill = await fillClientFormFromTemplate(templateBytes, {
            displayName: input.displayName,
            email: input.userEmail,
            positionTitle: positionTitle ?? state.profile.profile.headline,
            profile: state.profile,
            bundle: state.onboardingBundle,
          }, {
            pdpa,
            filename: templateLabel,
          });

          if (!fill.ok) return fill;

          const stored = await storeClientFormOutput(input.supabase, input.diverId, fill, {
            templateLabel,
            templateStoragePath: templateStoragePath?.trim(),
          });
          if (!stored.ok) return stored;

          state.clientFormId = stored.record.id;
          state.clientFormFilename = stored.record.output_filename;

          await logAgentInteraction({
            actorId: input.diverId,
            feature: "hermes_fill_client_form",
            input: { form_kind: fill.kind, template_label: templateLabel ?? null, missing: fill.missingFields },
            output: { form_id: stored.record.id, filename: stored.record.output_filename },
          });

          return {
            ok: true,
            form_id: stored.record.id,
            form_kind: fill.kind,
            filename: stored.record.output_filename,
            status: stored.record.status,
            missing_fields: fill.missingFields,
            preview_storage_path: stored.record.output_storage_path,
            message:
              "Filled form is pending approval. Summarize missing_fields, show what was filled, and call approve_client_form only after the diver confirms.",
          };
        } catch (error) {
          return { ok: false, error: describeToolFailure(error) };
        }
      },
    }),
    approve_client_form: tool({
      description: "Approve a filled client form so it can be emailed. Requires explicit diver confirmation.",
      inputSchema: z.object({
        form_id: z.string().uuid(),
        confirmed: z.boolean(),
      }),
      execute: async ({ form_id: formId, confirmed }) => {
        if (!confirmed) {
          return { ok: false, message: "Not approved. Wait for explicit diver confirmation." };
        }
        const result = await approveClientForm(input.supabase, input.diverId, formId);
        if (result.ok) {
          state.clientFormId = result.record.id;
          state.clientFormFilename = result.record.output_filename;
        }
        return result;
      },
    }),
    list_cv_share_links: tool({
      description:
        "List private CV share links the diver has sent to employers (recipient, expiry, active/revoked). Use when they ask who can see their CV or want to audit links.",
      inputSchema: z.object({}),
      execute: async () => {
        const links = await listCvShareLinksForDiver(input.supabase, input.diverId);
        return { ok: true, links };
      },
    }),
    revoke_cv_share_link: tool({
      description:
        "Revoke one private CV share link so the employer can no longer open the full online CV. Requires the link id from list_cv_share_links.",
      inputSchema: z.object({
        link_id: z.string().uuid(),
      }),
      execute: async ({ link_id: linkId }) => {
        const result = await revokeCvShareLink(input.supabase, input.diverId, linkId);
        if (!result.ok) return { ok: false, error: result.error ?? "Could not revoke." };
        return { ok: true, revoked: linkId };
      },
    }),
    send_email: tool({
      description:
        "Send an email as the logged-in diver after they confirm recipient, subject, and body. Set attach_cv=true when sending a CV. Set attach_certificates=true to attach one combined Certificates PDF (all stored PDFs and photos). Never send without confirmed=true.",
      inputSchema: z.object({
        to: z.string().email().describe("Recipient email address"),
        subject: z.string().min(1).max(200),
        body: z
          .string()
          .min(1)
          .max(8000)
          .describe(
            "Email body in English, written in the diver's voice. Plain text or light markdown (**bold**, lists). Do not use raw HTML.",
          ),
        attach_cv: z
          .boolean()
          .optional()
          .describe("True when the diver wants their CV attached. Required for 'send my CV' requests."),
        attach_certificates: z
          .boolean()
          .optional()
          .describe("True when the diver wants certificates attached as one combined PDF pack."),
        attach_client_form_id: z
          .string()
          .uuid()
          .optional()
          .describe("Approved client-filled form id from fill_client_form / approve_client_form (not the living CV)."),
        confirmed: z
          .boolean()
          .describe("True only after the diver explicitly approved sending this exact email."),
      }),
      execute: async ({
        to,
        subject,
        body,
        attach_cv: attachCv,
        attach_certificates: attachCertificates,
        attach_client_form_id: attachClientFormId,
        confirmed,
      }) => {
        if (!confirmed) {
          return {
            ok: false,
            message: "Not sent. Show the draft and wait for the diver to confirm before calling again with confirmed=true.",
            draft: {
              to,
              subject,
              body,
              attach_cv: shouldAttachCv({ attachCv, attachCertificates, subject, body }),
              attach_certificates: shouldAttachCertificates({
                attachCertificates,
                to,
                subject,
                body,
                pendingInbound: input.pendingInbound ?? null,
              }),
            },
          };
        }

        if (!input.userEmail) {
          return { ok: false, error: "Logged-in account has no email address on file." };
        }

        try {
          const result = await sendDiverFollowUpEmail({
            supabase: input.supabase,
            diverId: input.diverId,
            username: input.username,
            displayName: input.displayName,
            userEmail: input.userEmail,
            profile: state.profile,
            to,
            subject,
            body,
            attachCv,
            attachCertificates,
            attachClientFormId,
            pendingInbound: input.pendingInbound ?? null,
          });

          if (!result.ok) {
            return { ok: false, error: result.error };
          }

          state.emailSent = true;
          state.emailAttached = result.attached;
          if (
            input.pendingInbound?.status === "pending" &&
            parseEmailAddress(to) === input.pendingInbound.from
          ) {
            state.pendingInboundStatus = "sent";
          }

          return {
            ok: true,
            id: result.id,
            from: result.from,
            replyTo: result.replyTo,
            to,
            subject,
            attached: result.attached,
          };
        } catch (error) {
          return { ok: false, error: describeToolFailure(error) };
        }
      },
    }),
    ...(schoolOutreachEnabled
      ? {
          list_school_targets: tool({
            description:
              "List commercial diving school outreach targets and their status (todo, contacted, replied, partner, skip).",
            inputSchema: z.object({
              status: z
                .enum(["todo", "contacted", "replied", "partner", "skip", "active"])
                .optional()
                .describe("Filter by status. active = exclude skip."),
              priority: z.number().int().min(0).max(6).optional(),
              search: z.string().optional().describe("Search name, slug, country, location."),
            }),
            execute: async ({ status, priority, search }) => {
              const targets = await listSchoolOutreachTargets(input.supabase, {
                status: status ?? "active",
                priority,
                search,
                limit: 40,
              });
              return {
                ok: true,
                count: targets.length,
                targets: targets.map((t) => ({
                  slug: t.slug,
                  name: t.name,
                  status: t.status,
                  priority: t.priority,
                  country: t.country,
                  location: t.location,
                  website: t.website,
                  contact_name: t.contact_name,
                  contact_email: t.contact_email,
                  last_contacted_at: t.last_contacted_at,
                })),
              };
            },
          }),
          log_school_contact: tool({
            description:
              "Record that Gareth contacted a school. Updates last_contacted and status (default contacted from todo).",
            inputSchema: z.object({
              school: z.string().describe("School slug or distinctive name fragment."),
              channel: z.enum(["email", "phone", "visit", "other"]).default("email"),
              summary: z.string().min(1).max(500).describe("What happened — one or two sentences."),
              contact_email: z.string().email().optional(),
              set_status: z.enum(["contacted", "replied", "partner", "todo", "skip"]).optional(),
            }),
            execute: async ({ school, channel, summary, contact_email, set_status }) => {
              const result = await logSchoolOutreachContact(input.supabase, {
                userId: input.diverId,
                ref: school,
                channel: channel as SchoolContactChannel,
                summary,
                contact_email,
                set_status: set_status as SchoolOutreachStatus | undefined,
              });
              if (!result.ok) return result;
              return {
                ok: true,
                slug: result.target.slug,
                name: result.target.name,
                status: result.status,
                last_contacted_at: result.target.last_contacted_at,
              };
            },
          }),
          update_school_target: tool({
            description: "Update a school target metadata without logging a new contact event.",
            inputSchema: z.object({
              school: z.string(),
              status: z.enum(["todo", "contacted", "replied", "partner", "skip"]).optional(),
              contact_name: z.string().nullable().optional(),
              contact_email: z.string().email().nullable().optional(),
              contact_note: z.string().nullable().optional(),
              notes: z.string().nullable().optional(),
              website: z.string().url().nullable().optional(),
              priority: z.number().int().min(0).max(6).optional(),
            }),
            execute: async ({ school, ...patch }) => {
              const result = await updateSchoolOutreachTarget(input.supabase, school, patch);
              if (!result.ok) return result;
              return { ok: true, target: result.target };
            },
          }),
          add_school_target: tool({
            description: "Add a missing commercial diving school to the outreach list.",
            inputSchema: z.object({
              name: z.string().min(2),
              slug: z.string().optional(),
              priority: z.number().int().min(0).max(6).optional(),
              location: z.string().optional(),
              country: z.string().optional(),
              website: z.string().url().optional(),
              notes: z.string().optional(),
            }),
            execute: async (payload) => {
              return addSchoolOutreachTarget(input.supabase, payload);
            },
          }),
        }
      : {}),
  };

  const result = await generateText({
    model: aiModel,
    system,
    messages: toModelMessages(input.history, input.message),
    tools,
    stopWhen: stepCountIs(8),
  });

  const toolFailures = collectToolFailures(result);
  const reply = reconcileApplyReply(
    buildHermesReply({
      text: result.text,
      cvUpdated: state.cvUpdated,
      updatedParts: state.updatedParts,
      toolFailures,
      emailSent: state.emailSent,
      emailAttached: state.emailAttached,
    }),
    readApplySignals(result),
  );

  return {
    reply,
    suggestions: state.suggestions,
    profile: state.profile,
    cvUpdated: state.cvUpdated,
    updatedParts: state.updatedParts,
    needsPhoto: state.needsPhoto || (state.profile.profile.profile_status === "published" && !hasPhoto),
    pendingInboundStatus: state.pendingInboundStatus,
    appliedJobIds: [...appliedJobIds],
  };
}
