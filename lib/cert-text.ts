import { generateObject } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { extractPdfText } from "@/lib/pdf-text";
import { aiModel, ENGLISH_ONLY_INSTRUCTION } from "@/lib/ai";
import { classifyCertificateFile, imageBytesToCertificatePdf } from "@/lib/certificate-pack";
import { logAgentInteraction } from "@/lib/audit";
import { extractCertificateDates, parseFlexibleDate } from "@/lib/dates";
import { certificationDocumentSourceRef } from "@/lib/certification-profile-utils";
import {
  CERTIFICATE_REVIEW_TITLE,
  certificateMatchSourceRefs,
  fileReadIsSingleTicket,
  isDatelessPlaceholder,
  isGenericCertificateTitle,
  planCertificateUploadMerge,
  readsRepresentSameCertificate,
} from "@/lib/certificate-row-plan";
import {
  applyCertificateRowChanges,
  applyConversationalCvUpdate,
  getDiverProfile,
  insertDiverCertification,
  syncPolishedCvDocument,
} from "@/lib/diver-profile-service";
import { isAiConfigured } from "@/lib/feature-flags";
import { extractPdfPageTexts } from "@/lib/pdf-text";
import {
  checkCertificateDates,
  isLifetimeTicketType,
  lifetimeExpiryExplicitlyPrinted,
  sanitizeLifetimeCertificateExpiry,
} from "@/lib/cert-lifetime";
import {
  emptyPackReport,
  planPackBatches,
  runPackRead,
  type CertificatePackRead,
  type PackReadOptions,
} from "@/lib/cert-pack-read";

export type { CertificatePackRead, CertificatePackReport } from "@/lib/cert-pack-read";

export type CertificateRead = {
  name: string | null;
  issuing_body: string | null;
  cert_number: string | null;
  issue_date: string | null;
  expiry_date: string | null;
  excerpt: string;
  source: "pdf-text" | "vision" | "none";
  unreadable: boolean;
  /** Page of the pack the ticket was printed on, when known. */
  page?: number | null;
  /** Set when a read date was rejected (for example expiry before issue). */
  date_warning?: string | null;
  /** Holder printed on the ticket. Used to reject person-name titles. Not stored as the certificate name. */
  holder_name?: string | null;
};

/** Per model call (one text batch or a few page images), not per file. */
const MAX_MULTI_CERTS = 40;
const MIN_VISION_MAX_EDGE = 1200;

export type CertificateReadContext = {
  actorId?: string;
  filename?: string;
};

export function certificateReadsFromVisionResult(read: CertificateRead): CertificateRead[] {
  return read.unreadable && !read.name && !read.expiry_date && !read.issue_date ? [] : [read];
}

/** Auto-rotate (EXIF), normalize contrast, and upscale small photos before vision. */
export async function prepareCertificateImageForVision(
  bytes: Buffer,
  mediaType: "image/jpeg" | "image/png",
): Promise<{ bytes: Buffer; mediaType: "image/jpeg" | "image/png" }> {
  try {
    const sharp = (await import("sharp")).default;
    const base = sharp(bytes, { failOn: "none" }).rotate();
    const meta = await base.clone().metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const maxEdge = Math.max(width, height);
    let pipeline = base.normalize();
    if (maxEdge > 0 && maxEdge < MIN_VISION_MAX_EDGE) {
      const scale = MIN_VISION_MAX_EDGE / maxEdge;
      pipeline = pipeline.resize(Math.round(width * scale), Math.round(height * scale), {
        fit: "inside",
        withoutEnlargement: false,
      });
    }
    if (mediaType === "image/png") {
      return { bytes: await pipeline.png().toBuffer(), mediaType: "image/png" };
    }
    return {
      bytes: await pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer(),
      mediaType: "image/jpeg",
    };
  } catch (error) {
    console.error(
      "Certificate image preprocess failed:",
      error instanceof Error ? error.message : error,
    );
    return { bytes, mediaType };
  }
}

const visionSchema = z.object({
  name: z
    .string()
    .nullable()
    .describe(
      "Certificate type or course title only, e.g. BOSIET with CA-EBS, CSWIP 3.1U, Offshore Medical, IMCA Surface Supplied. Never the holder's personal name. null if the title is not visible.",
    ),
  holder_name: z
    .string()
    .nullable()
    .describe("The certificate holder's personal name if it is printed. This is not the certificate title."),
  issuing_body: z
    .string()
    .nullable()
    .describe("Organisation that issued the certificate, e.g. OPITO, TWI, IMCA. Not the holder's name."),
  cert_number: z.string().nullable(),
  issue_date: z.string().nullable().describe("YYYY-MM-DD if clearly visible, else null"),
  expiry_date: z.string().nullable().describe("YYYY-MM-DD if clearly visible, else null"),
  visible_text: z.string(),
  unreadable: z.boolean(),
});

const certFieldsSchema = z.object({
  name: z
    .string()
    .min(2)
    .nullable()
    .describe(
      "Certificate type or course title only, e.g. BOSIET with CA-EBS, CSWIP 3.1U, Offshore Medical, HSE Diver Medical. Never the holder's personal name, even when that name is the largest text on the page. null if the title is not visible.",
    ),
  holder_name: z
    .string()
    .nullable()
    .describe("The certificate holder's personal name if it is printed. Do not copy this into name."),
  issuing_body: z
    .string()
    .nullable()
    .describe("Organisation that issued the certificate, e.g. OPITO, TWI, IMCA, HSE. Not the holder's name and not the course title."),
  cert_number: z.string().nullable(),
  issue_date: z.string().nullable().describe("YYYY-MM-DD if clearly visible, else null"),
  expiry_date: z.string().nullable().describe("YYYY-MM-DD if clearly visible, else null"),
  page: z.number().int().nullable().describe("Page number the ticket is printed on, from the page labels. null if unsure."),
  visible_text: z
    .string()
    .nullable()
    .describe(
      "The certificate title line and any course wording printed on that ticket. Leave out the holder's personal name.",
    ),
});

const multiCertSchema = z.object({
  certificates: z
    .array(certFieldsSchema)
    .max(MAX_MULTI_CERTS)
    .describe("Every distinct certificate found in the document. One entry per ticket."),
});

function emptyRead(): CertificateRead {
  return {
    name: null,
    issuing_body: null,
    cert_number: null,
    issue_date: null,
    expiry_date: null,
    excerpt: "",
    source: "none",
    unreadable: true,
  };
}

export function normalizeRead(partial: Partial<CertificateRead> & { excerpt?: string }): CertificateRead {
  const name = partial.name?.trim() || null;
  const issuing_body = partial.issuing_body?.trim() || null;
  const parsedExpiry = parseFlexibleDate(partial.expiry_date) ?? null;
  const lifetimeExpiry = sanitizeLifetimeCertificateExpiry({
    name,
    issuing_body,
    expiry_date: parsedExpiry,
    excerpt: partial.excerpt ?? "",
  });
  const dates = checkCertificateDates({
    name,
    issue_date: parseFlexibleDate(partial.issue_date) ?? null,
    expiry_date: lifetimeExpiry,
  });
  return {
    name,
    issuing_body: partial.issuing_body?.trim() || null,
    cert_number: partial.cert_number?.trim() || null,
    issue_date: dates.issue_date,
    expiry_date: dates.expiry_date,
    excerpt: (partial.excerpt ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
    source: partial.source ?? "none",
    unreadable: Boolean(partial.unreadable) && !partial.expiry_date && !partial.issue_date && !partial.name,
    page: typeof partial.page === "number" && partial.page > 0 ? partial.page : null,
    date_warning: dates.warning ?? partial.date_warning ?? null,
    holder_name: partial.holder_name?.trim() || null,
  };
}

export function dedupeReads(reads: CertificateRead[]): CertificateRead[] {
  const seen = new Set<string>();
  const out: CertificateRead[] = [];
  for (const read of reads) {
    if (!read.name && !read.expiry_date && !read.issue_date) continue;
    const key = [
      (read.name || "").toLowerCase(),
      (read.issuing_body || "").toLowerCase(),
      read.cert_number || "",
      read.expiry_date || "",
      read.issue_date || "",
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(read);
  }
  return out;
}

const MULTI_CERT_INSTRUCTIONS =
  `${ENGLISH_ONLY_INSTRUCTION}\n` +
  "This document may contain ONE or MANY commercial diving certificates in a single file " +
  "(for example IMCA diver ticket, BOSIET/FOET, DMT, OEUK/HSE medical, Escape Chute, and more). " +
  "It may also contain CV pages, which are not certificates. " +
  "Extract EVERY distinct certificate. One array entry per ticket. " +
  "Do not merge different tickets into one entry. Do not copy a name, issuer, number or date from one ticket to another. " +
  "Do not invent missing fields. Many diving tickets (HSE, IMCA, Norwegian, Danish) have no expiry: leave expiry_date null for those unless Valid until / expiry is clearly printed on that ticket. " +
  "Each certificate on its own page must be a separate array entry even when titles look similar (for example Norwegian vs Danish competence). " +
  "Dates are usually day/month/year (European). Return issue_date and expiry_date as YYYY-MM-DD. " +
  "The name field is the certificate type or course title (BOSIET with CA-EBS, CSWIP 3.1U, Offshore Medical, IMCA Surface Supplied). " +
  "Never put the certificate holder's personal name in name. The holder's name is often printed largest on the page — put that name in holder_name only. " +
  "If you cannot see a certificate title, set name to null. Do not guess a title from the holder's name. " +
  "Keep official certificate titles; translate other wording into English when helpful.";

/** Text of one labelled page inside a batch, for a page-scoped excerpt. */
function pageSection(text: string, page: number | null | undefined, batchPages: number[]) {
  if (!page) return batchPages.length === 1 ? text : "";
  const marker = `=== Page ${page} ===`;
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const after = text.indexOf("=== Page ", start + marker.length);
  return text.slice(start + marker.length, after < 0 ? undefined : after);
}

/** Read certificates from labelled pack text. Throws on reader failure so callers can report it. */
async function extractCertificatesFromText(text: string, pages: number[]): Promise<CertificateRead[]> {
  if (text.trim().length < 40) return [];
  const { object } = await generateObject({
    model: aiModel,
    schema: multiCertSchema,
    prompt:
      `${MULTI_CERT_INSTRUCTIONS}\n` +
      "Each page starts with a label like '=== Page 3 ==='. Set page to the page the ticket is printed on.\n\n" +
      `Text from pages ${pages.join(", ")} of the uploaded certificate pack follows:\n\n` +
      text,
  });
  return (object.certificates || []).map((item) => {
    const page = item.page && pages.includes(item.page) ? item.page : pages.length === 1 ? pages[0] : null;
    return normalizeRead({
      ...item,
      page,
      excerpt: pageSection(text, page, pages),
      source: "pdf-text",
      unreadable: false,
    });
  });
}

function imageMediaType(image: Buffer) {
  return image.length >= 2 && image[0] === 0xff && image[1] === 0xd8 ? ("image/jpeg" as const) : ("image/png" as const);
}

/** Read certificates from rendered page images. Throws on reader failure. */
async function extractCertificatesFromImages(images: Buffer[], pages: number[]): Promise<CertificateRead[]> {
  if (images.length === 0) return [];
  const { object } = await generateObject({
    model: aiModel,
    schema: multiCertSchema,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `${MULTI_CERT_INSTRUCTIONS}\n` +
              `There are ${images.length} page image(s): pages ${pages.join(", ")} of the file, in that order. Read all of them. ` +
              "Set page to the page number the ticket is on. If a page is a different certificate from the previous page, add a new entry.",
          },
          ...images.map((image) => ({
            type: "image" as const,
            image,
            mediaType: imageMediaType(image),
          })),
        ],
      },
    ],
  });
  return (object.certificates || []).map((item) => {
    const page = item.page && pages.includes(item.page) ? item.page : pages.length === 1 ? pages[0] : null;
    return normalizeRead({
      ...item,
      page,
      excerpt: [item.visible_text, item.name].filter(Boolean).join(" "),
      source: "vision",
      unreadable: false,
    });
  });
}

export async function extractDatesFromPdfBuffer(bytes: Buffer) {
  const read = await readCertificateBytes(bytes, "document.pdf", "application/pdf");
  return {
    issue_date: read.issue_date,
    expiry_date: read.expiry_date,
    excerpt: read.excerpt,
  };
}

async function readPdfTextSingle(bytes: Buffer, context?: CertificateReadContext): Promise<CertificateRead> {
  try {
    const text = await extractPdfText(bytes);
    const dates = extractCertificateDates(text);
    const excerpt = text.replace(/\s+/g, " ").trim();
    const hasDates = Boolean(dates.expiry_date || dates.issue_date);
    if (hasDates || excerpt.length >= 40) {
      return normalizeRead({
        ...dates,
        excerpt,
        source: "pdf-text",
        unreadable: false,
      });
    }
  } catch {
    // Fall through to a rendered first-page vision read.
  }

  try {
    const { renderPdfPagesAsImages } = await import("@/lib/pdf-ocr");
    const pages = await renderPdfPagesAsImages(bytes, { maxPages: 1, scale: 1.6 });
    const first = pages[0];
    if (!first) return emptyRead();
    const mediaType = first.length >= 2 && first[0] === 0xff && first[1] === 0xd8 ? "image/jpeg" : "image/png";
    return readImageWithVision(first, mediaType, context);
  } catch {
    return emptyRead();
  }
}

export type PdfPackDeps = {
  readText?: (text: string, pages: number[]) => Promise<CertificateRead[]>;
  readImages?: (bytes: Buffer, pages: number[]) => Promise<CertificateRead[]>;
  pageTexts?: (bytes: Buffer) => Promise<{ totalPages: number; pages: string[]; error: string | null }>;
  aiConfigured?: () => boolean;
  now?: () => number;
};

async function renderAndReadPages(bytes: Buffer, pages: number[]) {
  const { renderPdfPagesAsImages } = await import("@/lib/pdf-ocr");
  const images = await renderPdfPagesAsImages(bytes, { pages, scale: 1.5 });
  if (images.length !== pages.length) {
    throw new Error(`rendered ${images.length} of ${pages.length} page images`);
  }
  return extractCertificatesFromImages(images, pages);
}

/**
 * Read every page of a PDF pack. Text pages go to the model in labelled batches,
 * scanned pages are rendered and read a few at a time. Skipped or failed pages are reported.
 */
export async function readPdfCertificatePack(
  bytes: Buffer,
  context?: CertificateReadContext,
  options?: PackReadOptions,
  deps?: PdfPackDeps,
): Promise<CertificatePackRead> {
  const label = context?.filename;
  const texts = await (deps?.pageTexts ?? extractPdfPageTexts)(bytes);
  let totalPages = texts.totalPages;
  if (!totalPages && !deps?.pageTexts) {
    const { countPdfPages } = await import("@/lib/pdf-ocr");
    totalPages = await countPdfPages(bytes);
  }
  if (!totalPages) {
    return { reads: [], report: emptyPackReport(0, texts.error ? `Could not open the PDF: ${texts.error}` : "Could not open the PDF.") };
  }

  const aiReady = (deps?.aiConfigured ?? isAiConfigured)();
  if (!aiReady) {
    const single = certificateReadsFromVisionResult(await readPdfTextSingle(bytes, context));
    return {
      reads: single,
      report: {
        ...emptyPackReport(totalPages, "The certificate reader is not configured."),
        pagesFailed: [],
        pagesSkipped: Array.from({ length: totalPages }, (_, index) => index + 1),
      },
    };
  }

  const plan = planPackBatches(texts.pages, totalPages, options);
  const result = await runPackRead(
    plan,
    {
      readText: deps?.readText ?? extractCertificatesFromText,
      readImages: (pages) => (deps?.readImages ? deps.readImages(bytes, pages) : renderAndReadPages(bytes, pages)),
      now: deps?.now,
    },
    { ...options, label },
  );

  if (!result.report.complete) {
    console.error(
      `Certificate pack read incomplete${label ? ` (${label})` : ""}: read ${result.report.pagesRead.length}/${totalPages} pages, ` +
        `skipped ${result.report.pagesSkipped.length}, failed ${result.report.pagesFailed.length}.`,
    );
  }

  // One-page photo-PDF where the multi reader found nothing: keep the single-ticket fallback.
  if (result.reads.length === 0 && totalPages === 1 && result.report.pagesFailed.length === 0 && !deps?.readText) {
    const single = certificateReadsFromVisionResult(await readPdfTextSingle(bytes, context));
    if (single.length === 0 && context?.actorId) {
      await logAgentInteraction({
        actorId: context.actorId,
        feature: "cert_vision_zero_read",
        input: {
          filename: label ?? "certificate.pdf",
          bytes: bytes.length,
          pdfFallbackTried: true,
        },
        output: {
          ticketCount: 0,
          source: "pdf_pack",
        },
      });
    }
    return { reads: single, report: result.report };
  }
  if (result.reads.length === 0 && context?.actorId) {
    await logAgentInteraction({
      actorId: context.actorId,
      feature: "cert_vision_zero_read",
      input: {
        filename: label ?? "certificate.pdf",
        bytes: bytes.length,
        pdfFallbackTried: false,
      },
      output: {
        ticketCount: 0,
        source: "pdf_pack",
      },
    });
  }
  return result;
}

async function runCertificateVisionObject(
  bytes: Buffer,
  mediaType: "image/jpeg" | "image/png",
) {
  return generateObject({
    model: aiModel,
    schema: visionSchema,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `${ENGLISH_ONLY_INSTRUCTION}\n` +
              "This is a photo of a commercial diving certificate or medical. " +
              "The document may be in any language. Read it carefully and translate field values into English where needed, " +
              "but keep official certificate titles and proper names as printed when that is clearer. " +
              "name is the certificate type or course title (for example BOSIET with CA-EBS, CSWIP 3.1U, Offshore Medical). " +
              "The holder's personal name is often the largest text. Put that name in holder_name, never in name. " +
              "If the certificate title is not visible, set name to null. " +
              "Extract only what is clearly printed. Do not guess. " +
              "Dates are usually day/month/year (European). Return issue_date and expiry_date as YYYY-MM-DD. " +
              "If a field is blurry or missing, use null and set unreadable true if you cannot read the document.",
          },
          { type: "image", image: bytes, mediaType },
        ],
      },
    ],
  });
}

async function readImageWithVision(
  bytes: Buffer,
  mediaType: "image/jpeg" | "image/png",
  context?: CertificateReadContext,
): Promise<CertificateRead> {
  if (!isAiConfigured()) return emptyRead();
  const prepared = await prepareCertificateImageForVision(bytes, mediaType);
  const label = context?.filename ? ` (${context.filename})` : "";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { object } = await runCertificateVisionObject(prepared.bytes, prepared.mediaType);
      const read = normalizeRead({
        name: object.name,
        issuing_body: object.issuing_body,
        cert_number: object.cert_number,
        issue_date: object.issue_date,
        expiry_date: object.expiry_date,
        excerpt: object.visible_text,
        source: "vision",
        unreadable: object.unreadable,
        holder_name: object.holder_name,
      });
      if (read.unreadable && !read.name && !read.expiry_date && !read.issue_date) {
        console.error(
          `Certificate vision marked unreadable${label}:`,
          read.excerpt.slice(0, 160) || "(no visible text returned)",
        );
      }
      return read;
    } catch (error) {
      console.error(
        `Certificate vision read failed${label}${attempt === 0 ? ", retrying once" : ""}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  return emptyRead();
}

async function readAllFromImageBytes(
  bytes: Buffer,
  filename: string,
  kind: "jpg" | "png",
  context?: CertificateReadContext,
): Promise<CertificateRead[]> {
  const mediaType = kind === "png" ? "image/png" : "image/jpeg";
  let reads = certificateReadsFromVisionResult(await readImageWithVision(bytes, mediaType, context));
  if (reads.length > 0) return reads;

  let pdfFallbackTried = false;
  try {
    pdfFallbackTried = true;
    const pdfBytes = await imageBytesToCertificatePdf(bytes, kind);
    reads = (await readPdfCertificatePack(pdfBytes, context)).reads;
    if (reads.length > 0) {
      console.error(
        `Certificate vision read empty for ${filename}; PDF fallback extracted ${reads.length} ticket(s).`,
      );
      return reads;
    }
  } catch (error) {
    console.error(
      `Certificate PDF fallback read failed for ${filename}:`,
      error instanceof Error ? error.message : error,
    );
  }

  if (context?.actorId) {
    await logAgentInteraction({
      actorId: context.actorId,
      feature: "cert_vision_zero_read",
      input: {
        filename,
        bytes: bytes.length,
        pdfFallbackTried,
      },
      output: {
        ticketCount: 0,
        source: "vision",
      },
    });
  }

  return [];
}

/** Read every certificate in a file and report how much of it was read. */
export async function readCertificatePack(
  bytes: Buffer,
  filename: string,
  contentType?: string,
  context?: CertificateReadContext,
  options?: PackReadOptions,
): Promise<CertificatePackRead> {
  const readContext = { ...context, filename: context?.filename ?? filename };
  const kind = classifyCertificateFile(filename, contentType);
  if (kind === "pdf") {
    return readPdfCertificatePack(bytes, readContext, options);
  }
  if (kind === "jpg" || kind === "png") {
    const reads = await readAllFromImageBytes(bytes, filename, kind, readContext);
    return {
      reads,
      report: {
        totalPages: null,
        pagesRead: [],
        pagesSkipped: [],
        pagesFailed: [],
        errors: reads.length ? [] : ["No ticket could be read from the photo."],
        complete: reads.length > 0,
      },
    };
  }
  if (kind === "doc" || kind === "docx") {
    try {
      const { extractTextFromWordBytes } = await import("@/lib/word-text");
      const extracted = await extractTextFromWordBytes(bytes, filename);
      if (extracted.text.trim().length < 40 || !isAiConfigured()) {
        return {
          reads: [],
          report: { ...emptyPackReport(null, "No readable text in the Word file."), totalPages: null },
        };
      }
      const plan = planPackBatches([extracted.text], 1, options);
      const result = await runPackRead(
        plan,
        { readText: extractCertificatesFromText, readImages: async () => [] },
        { ...options, label: filename },
      );
      return { reads: result.reads, report: { ...result.report, totalPages: null } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Certificate Word read failed (${filename}):`, message.slice(0, 160));
      return { reads: [], report: { ...emptyPackReport(null, `Could not read the Word file: ${message.slice(0, 160)}`) } };
    }
  }
  return { reads: [], report: emptyPackReport(null, "Unsupported certificate file type.") };
}

/** Read every distinct certificate from a PDF/JPG/PNG/Word file (multi-ticket packs supported). */
export async function readAllCertificatesFromBytes(
  bytes: Buffer,
  filename: string,
  contentType?: string,
  context?: CertificateReadContext,
): Promise<CertificateRead[]> {
  return (await readCertificatePack(bytes, filename, contentType, context)).reads;
}

/** Legacy single-cert helper — returns the first ticket found (or an empty read). */
export async function readCertificateBytes(
  bytes: Buffer,
  filename: string,
  contentType?: string,
): Promise<CertificateRead> {
  const all = await readAllCertificatesFromBytes(bytes, filename, contentType);
  return all[0] ?? emptyRead();
}

/**
 * In-memory PDF of a photo, used only when vision returns nothing and the reader
 * retries through the PDF path. Do not store this next to the photo: the Files
 * list shows both under the same name.
 */
export async function pdfCopyFromImage(bytes: Buffer, filename: string, contentType?: string) {
  const kind = classifyCertificateFile(filename, contentType);
  if (kind !== "jpg" && kind !== "png") return null;
  try {
    return await imageBytesToCertificatePdf(bytes, kind);
  } catch {
    return null;
  }
}

const CERTIFICATE_SIGNAL =
  /\b(diver|divers|medic|medical|certificate|certification|ticket|diving|first\s*aid|oxygen|supervisor|bosiet|foet|imca|hse|opito|aed|provider|cswip|offshore|huet|ca[\s-]*ebs|\bebs\b|gwo|stcw|ndt|welder|welding|alst|idsa|adas|escape|chute|competence|competency|inspector|hyperbar|scuba|saturation|\bbell\b|surface|supplied|oguk|oeuk|mist|\bh2s\b|fitness|pcn|underwater|commercial|norwegian|danish|swedish|dutch|approval|licence|license|chamber|top[\s-]*up)\b/i;

/**
 * Course words. Title case ("Helideck Firefighting") is a certificate, not a person's name.
 * Medical, offshore, first aid and certificate are also in CERTIFICATE_SIGNAL.
 */
const CERTIFICATE_VOCABULARY =
  /\b(fire\s*-?\s*fight(?:ing|er)?|\bfire\b|safety|training|medical|awareness|survival|helideck|offshore|first\s*aid|certificates?|certification|advanced|elementary|refresher|proficiency)\b/i;

const ORGANISATION_WORD =
  /\b(ltd|limited|inc|llc|plc|register|authority|institute|academy|training|group|services|international|association|board|council|university|college|school|clinic|hospital|centre|center|veritas|lloyd|dnv|bureau)\b/i;

const GENERIC_FILE_STEM =
  /^(?:img|image|scan|photo|picture|cert|certs|certificate|certificates|document|file|upload|dsc|pxl|screenshot|cam|camera)(?:[\s-]?\d+)?$/i;

const REVIEW_TITLE = CERTIFICATE_REVIEW_TITLE;

/** Strip accents so "Håkan Gustafsson" matches the same shape as "Hakan Gustafsson". */
function foldPersonText(value: string) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'")
    .replace(/[^A-Za-z'\s-]+/g, " ")
    .replace(/-+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameTokens(value: string) {
  return foldPersonText(value)
    .toLowerCase()
    .split(/[^a-z']+/)
    .map((token) => token.replace(/^'+|'+$/g, ""))
    .filter((token) => token.length >= 2 && !/^(mr|mrs|ms|miss|dr|sir|van|de|da|di)$/.test(token));
}

function editDistance(left: string, right: string) {
  if (left === right) return 0;
  const prev = new Array<number>(right.length + 1);
  const curr = new Array<number>(right.length + 1);
  for (let j = 0; j <= right.length; j += 1) prev[j] = j;
  for (let i = 1; i <= left.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= right.length; j += 1) prev[j] = curr[j];
  }
  return prev[right.length] ?? 0;
}

/** One-character OCR slips such as Gustafsson / Gustavsson, only on longer tokens. */
function tokensClose(left: string, right: string) {
  if (left === right) return true;
  if (left.length < 8 || right.length < 8) return false;
  if (Math.abs(left.length - right.length) > 1) return false;
  return editDistance(left, right) <= 1;
}

function hasCertificateSignal(value: string) {
  return CERTIFICATE_SIGNAL.test(value);
}

function hasCertificateVocabulary(value: string) {
  return hasCertificateSignal(value) || CERTIFICATE_VOCABULARY.test(value);
}

export function isReviewPlaceholder(title: string) {
  return title.trim().toLowerCase().startsWith(REVIEW_TITLE.toLowerCase());
}

function looksLikePersonName(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (hasCertificateVocabulary(trimmed) || ORGANISATION_WORD.test(trimmed)) return false;
  if (/\d/.test(trimmed)) return false;
  const tokens = foldPersonText(trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return false;
  if (tokens.some((token) => /^(with|and|of|for|the|to|in|on|from)$/i.test(token))) return false;
  if (!tokens.every((token) => /^[A-Za-z][A-Za-z']*$/.test(token))) return false;
  if (tokens.length === 1) {
    const token = tokens[0] ?? "";
    return token.length >= 5 && /^[A-Z]/.test(token);
  }
  const capitalized = tokens.every((token) => /^[A-Z]/.test(token));
  const lowercase = tokens.every((token) => /^[a-z]/.test(token));
  return capitalized || lowercase;
}

export function certificationNameMatchesDiver(name: string, diverFullName?: string | null) {
  if (!diverFullName?.trim() || !name.trim()) return false;
  if (hasCertificateVocabulary(name) || ORGANISATION_WORD.test(name)) return false;
  const leftTokens = nameTokens(name);
  const rightTokens = nameTokens(diverFullName);
  if (leftTokens.length === 0 || rightTokens.length < 2) return false;
  if (leftTokens.length === 1) {
    const token = leftTokens[0] ?? "";
    const surname = rightTokens[rightTokens.length - 1] ?? "";
    if (token.length < 4 || surname.length < 4) return false;
    return token === surname || tokensClose(token, surname);
  }
  const hits = leftTokens.filter((token) => rightTokens.some((right) => tokensClose(token, right))).length;
  return hits >= 2;
}

function knownPeople(diverFullName?: string | null, holderName?: string | null) {
  return [diverFullName, holderName].filter((value): value is string => Boolean(value?.trim()));
}

/**
 * True when a stored or read title is a person's name rather than a certificate.
 * Certificate words (Helideck, Firefighting, Safety, Training, and the rest of
 * CERTIFICATE_VOCABULARY) are never a person. When the document holder or the
 * diver's profile name is known, the title is a person only if it matches one of them.
 */
export function isPersonCertificateTitle(
  name: string,
  diverFullName?: string | null,
  holderName?: string | null,
) {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (hasCertificateVocabulary(trimmed) || ORGANISATION_WORD.test(trimmed)) return false;
  const people = knownPeople(diverFullName, holderName);
  if (people.some((person) => certificationNameMatchesDiver(trimmed, person))) return true;
  if (people.length > 0) return false;
  return looksLikePersonName(trimmed);
}

function stripHolderFromTitle(title: string, diverFullName?: string | null, holderName?: string | null) {
  const words = title.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const people = knownPeople(diverFullName, holderName).map((person) => nameTokens(person));
  const drop = new Set<number>();
  const folded = words.map((word) => nameTokens(word)[0] ?? "");
  for (let index = 0; index < words.length; index += 1) {
    const token = folded[index] ?? "";
    if (!token) continue;
    for (const person of people) {
      const surname = person[person.length - 1];
      if (surname && token.length >= 4 && (token === surname || tokensClose(token, surname))) drop.add(index);
      if (person.includes(token) && token.length >= 4) drop.add(index);
    }
  }
  for (let index = 0; index < words.length; index += 1) {
    for (let length = 2; length <= 4 && index + length <= words.length; length += 1) {
      const slice = words.slice(index, index + length).join(" ");
      const people = knownPeople(diverFullName, holderName);
      const matchesHolder = people.some((person) => certificationNameMatchesDiver(slice, person));
      // With a known holder, only that person's name is stripped. Otherwise a title-case
      // course fragment such as "Advanced Fire" would be removed.
      const unknownPerson = people.length === 0 && looksLikePersonName(slice);
      if (matchesHolder || unknownPerson) {
        for (let cursor = index; cursor < index + length; cursor += 1) drop.add(cursor);
      }
    }
  }
  return words
    .filter((_, index) => !drop.has(index))
    .join(" ")
    .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "")
    .trim();
}

function formatSurvivalTitle(raw: string) {
  const upper = raw.toUpperCase();
  const base = /\bFOET\b/.test(upper) ? "FOET" : "BOSIET";
  const extras: string[] = [];
  if (/\bHUET\b/.test(upper)) extras.push("HUET");
  if (/CA[\s-]*EBS/.test(upper)) extras.push("CA-EBS");
  else if (/\bEBS\b/.test(upper)) extras.push("EBS");
  const title = extras.length ? `${base} with ${extras.join(" and ")}` : base;
  return /\bOPITO\b/.test(upper) ? `OPITO ${title}` : title;
}

function formatCswipTitle(raw: string) {
  const level = raw.match(/3\s*\.\s*([124])\s*U/i);
  return level ? `CSWIP 3.${level[1]}U` : "CSWIP";
}

function formatMedicalTitle(raw: string) {
  const upper = raw.toUpperCase();
  if (/\bOFFSHORE\b/.test(upper)) return "Offshore Medical";
  if (/\bOEUK\b/.test(upper)) return "OEUK Medical";
  if (/\bOGUK\b/.test(upper)) return "OGUK Medical";
  if (/\bHSE\b/.test(upper)) return "HSE Diver Medical";
  if (/\bDIVER\b/.test(upper) || /\bDIVING\b/.test(upper)) return "Diver Medical";
  return "Medical";
}

const PRINTED_TITLE_RULES: Array<{ pattern: RegExp; label: (raw: string) => string }> = [
  {
    pattern: /\b(?:OPITO\s+)?(?:BOSIET|FOET)\b(?:\s*(?:\+|\/|,|&|with|and)?\s*(?:HUET|CA[\s-]*EBS|EBS)){0,3}/gi,
    label: formatSurvivalTitle,
  },
  {
    pattern: /\bCSWIP(?:\s*3\s*\.\s*[124]\s*U)?\b/gi,
    label: formatCswipTitle,
  },
  {
    pattern:
      /\b(?:offshore\s+(?:diver\s+|diving\s+)?|oeuk\s+|oguk\s+|hse\s+(?:diver\s+|diving\s+)?|diver\s+|diving\s+)medical\b(?!\s+technician)/gi,
    label: formatMedicalTitle,
  },
  {
    pattern: /\b(?:dmt|diver\s*medic(?:\s*technician)?|dive(?:r)?\s*medical\s*technician|idm\/\d+)\b/gi,
    label: () => "Diver Medic Technician (DMT)",
  },
  {
    pattern: /\b(?:imca\s+)?surface\s*supplied(?:\s*(?:diver)?)?(?:\s*\(?\s*top\s*[- ]?up\s*\)?)?/gi,
    label: (raw) =>
      /\btop\s*[- ]?up\b/i.test(raw) || /\bimca\b/i.test(raw)
        ? "IMCA Surface Supplied (Top Up)"
        : "Surface Supplied",
  },
  {
    pattern: /\b(?:imca\s+|hse\s+)?closed\s*bell(?:\s+saturation)?(?:\s+diver)?/gi,
    label: (raw) => (/\bhse\b/i.test(raw) ? "HSE Closed Bell" : "IMCA Closed Bell"),
  },
  {
    pattern: /\bfirst\s+aid(?:\s+at\s+work)?\b/gi,
    label: (raw) => (/\bat\s+work\b/i.test(raw) ? "First Aid at Work" : "First Aid"),
  },
  {
    pattern: /\bHUET\b/gi,
    label: () => "HUET",
  },
  {
    pattern: /\bGWO\b(?:\s+basic\s+safety(?:\s+training)?)?/gi,
    label: (raw) => (/\bbasic\b/i.test(raw) ? "GWO Basic Safety Training" : "GWO"),
  },
  {
    pattern: /\bSTCW\b(?:\s+basic\s+safety(?:\s+training)?)?/gi,
    label: (raw) =>
      /\btraining\b/i.test(raw) ? "STCW Basic Safety Training" : /\bbasic\b/i.test(raw) ? "STCW Basic Safety" : "STCW",
  },
  {
    pattern: /\bH2S\b(?:\s+awareness)?/gi,
    label: (raw) => (/\bawareness\b/i.test(raw) ? "H2S Awareness" : "H2S"),
  },
];

/** Lift a certificate type printed in page text, an issuer line, or a filename. */
export function printedCertificateTitle(text: string | null | undefined) {
  const source = text?.trim() ?? "";
  if (!source) return null;
  let best: { index: number; length: number; label: string } | null = null;
  for (const rule of PRINTED_TITLE_RULES) {
    const flags = rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`;
    const expression = new RegExp(rule.pattern.source, flags);
    for (const match of source.matchAll(expression)) {
      const label = rule.label(match[0]).replace(/\s+/g, " ").trim();
      if (label.length < 3) continue;
      const index = match.index ?? 0;
      const length = match[0].length;
      if (!best || index < best.index - 12 || (Math.abs(index - best.index) <= 12 && length > best.length)) {
        best = { index, length, label };
      }
    }
  }
  return best?.label ?? null;
}

function filenameStem(fallbackName?: string | null) {
  return (fallbackName ?? "")
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const FILENAME_TITLE =
  /\(\s*\d+\s*\)|\bcompressed\b|\bmerged\b|\.(?:pdf|jpe?g|png|docx?)\b|[_-](?:copy|\d+)\b/i;

/** A download name such as "Diver_Gaurav_CV_compressed (1)-1" is not a certificate title. */
export function looksLikeFilenameTitle(name: string) {
  const trimmed = name.trim();
  if (!trimmed || isReviewPlaceholder(trimmed)) return false;
  const printed = printedCertificateTitle(trimmed);
  if (printed && normalizedTitle(printed) === normalizedTitle(trimmed)) return false;
  return FILENAME_TITLE.test(trimmed);
}

function filenameAsCertificateTitle(
  fallbackName?: string | null,
  diverFullName?: string | null,
  holderName?: string | null,
) {
  const stem = filenameStem(fallbackName);
  if (!stem || GENERIC_FILE_STEM.test(stem)) return null;
  const stripped = stripHolderFromTitle(stem, diverFullName, holderName);
  const candidate = stripped || stem;
  if (!candidate || GENERIC_FILE_STEM.test(candidate) || isPersonCertificateTitle(candidate, diverFullName, holderName)) {
    return null;
  }
  return printedCertificateTitle(candidate);
}

export type CertificateTitleResolution = {
  /** Title safe to store. Empty when the read had no name and no fallback. */
  title: string;
  /** The read title was a person's name and was not kept. */
  rejectedPersonName: boolean;
  /** Fallback is a review label or an uncertain filename and should be confirmed. */
  needsReview: boolean;
  reviewNote: string | null;
};

function personTitleNote(original: string, saved: string | null) {
  const shown = original.trim() || "the holder's name";
  if (saved && !isReviewPlaceholder(saved)) {
    return `The read title "${shown}" is a person's name, so this ticket was saved as "${saved}". Please confirm the certificate name.`;
  }
  return `The read title "${shown}" is a person's name, so it was not used as the certificate title. Please tell me the certificate name (for example BOSIET with CA-EBS, CSWIP 3.1U, or Offshore Medical).`;
}

function issuerTitleNote(original: string) {
  const shown = original.trim() || "the issuing body";
  return `The read title "${shown}" is the issuing body, not the certificate name. Please tell me the certificate name.`;
}

/** "STCW" or "STCW Basic Safety" grows to the full phrase when the page text has it. Other titles stay as read. */
function expandStcwTitle(title: string, context: string) {
  const current = normalizedTitle(title);
  if (!/^stcw(?: basic safety(?: training)?)?$/.test(current)) return title.trim();
  const source = `${title}\n${context}`;
  if (/\bstcw\s+basic\s+safety\s+training\b/i.test(source)) return "STCW Basic Safety Training";
  if (current === "stcw" && /\bstcw\s+basic\s+safety\b/i.test(source)) return "STCW Basic Safety";
  return title.trim();
}

function isIssuingBodyTitle(title: string, issuingBody?: string | null) {
  const titleKey = normalizedTitle(title);
  const bodyKey = normalizedTitle(issuingBody);
  return Boolean(titleKey && bodyKey && titleKey === bodyKey);
}

function keptCertificateTitle(title: string, context: string) {
  const printed = printedCertificateTitle(title);
  const printedKeepsWords = Boolean(printed) && normalizedTitle(printed).length >= normalizedTitle(title).length;
  return expandStcwTitle(printedKeepsWords && printed ? printed : title, `${title}\n${context}`);
}

/**
 * Choose a certificate title. A holder's name, including accented names such as
 * "Håkan Gustafsson", is never returned. The issuing body is never used as the title.
 */
export function resolveCertificateTitle(input: {
  name?: string | null;
  issuingBody?: string | null;
  excerpt?: string | null;
  fallbackName?: string | null;
  diverFullName?: string | null;
  holderName?: string | null;
  certNumber?: string | null;
  page?: number | null;
}): CertificateTitleResolution {
  const raw = (input.name ?? "").trim();
  const filenameNamed = Boolean(raw) && looksLikeFilenameTitle(raw);
  const named = filenameNamed ? "" : raw;
  const rejected = Boolean(named) && isPersonCertificateTitle(named, input.diverFullName, input.holderName);
  // The organisation name is not a title. A certificate type that was written in that field still is.
  const namedIsIssuer =
    Boolean(named) && isIssuingBodyTitle(named, input.issuingBody) && !printedCertificateTitle(named);
  const stripped = named && !namedIsIssuer ? stripHolderFromTitle(named, input.diverFullName, input.holderName) : "";
  const context = [named, input.excerpt].filter(Boolean).join("\n");
  const titleUseful = (value: string) =>
    Boolean(value) &&
    !isPersonCertificateTitle(value, input.diverFullName, input.holderName) &&
    hasCertificateVocabulary(value);
  const strippedUseful = titleUseful(stripped);

  if (named && !rejected && !namedIsIssuer) {
    const cleaned = stripHolderFromTitle(named, input.diverFullName, input.holderName);
    if (cleaned && cleaned !== raw && titleUseful(cleaned)) {
      return {
        title: keptCertificateTitle(cleaned, input.excerpt ?? ""),
        rejectedPersonName: true,
        needsReview: false,
        reviewNote: null,
      };
    }
    return {
      title: expandStcwTitle(named, context),
      rejectedPersonName: false,
      needsReview: false,
      reviewNote: null,
    };
  }

  if (strippedUseful) {
    return {
      title: keptCertificateTitle(stripped, input.excerpt ?? ""),
      rejectedPersonName: true,
      needsReview: false,
      reviewNote: null,
    };
  }

  const recovered = printedCertificateTitle(
    [input.excerpt, input.issuingBody, input.fallbackName, filenameNamed ? raw : ""].filter(Boolean).join("\n"),
  );
  if (recovered) {
    return {
      title: expandStcwTitle(recovered, `${context}\n${recovered}`),
      rejectedPersonName: rejected,
      needsReview: false,
      reviewNote: null,
    };
  }

  const fromFile = filenameAsCertificateTitle(input.fallbackName, input.diverFullName, input.holderName);
  if (fromFile) {
    const confident = Boolean(printedCertificateTitle(fromFile));
    const title = expandStcwTitle(fromFile, `${context}\n${fromFile}`);
    return {
      title,
      rejectedPersonName: rejected,
      needsReview: rejected && !confident,
      reviewNote: rejected && !confident ? personTitleNote(raw, title) : null,
    };
  }

  if (!rejected && !namedIsIssuer) {
    const printedFromFile = printedCertificateTitle(filenameStem(input.fallbackName));
    if (printedFromFile && !looksLikeFilenameTitle(printedFromFile)) {
      return {
        title: expandStcwTitle(printedFromFile, `${context}\n${printedFromFile}`),
        rejectedPersonName: false,
        needsReview: false,
        reviewNote: null,
      };
    }
    return { title: "", rejectedPersonName: false, needsReview: false, reviewNote: null };
  }

  const extra = [input.certNumber?.trim(), input.page ? `page ${input.page}` : ""].filter(Boolean).join(", ");
  const title = extra ? `${REVIEW_TITLE} (${extra})` : REVIEW_TITLE;
  return {
    title,
    rejectedPersonName: rejected,
    needsReview: true,
    reviewNote: namedIsIssuer && !rejected ? issuerTitleNote(raw) : personTitleNote(raw, null),
  };
}

/** Fix AI/OCR cert rows that used the diver's name instead of the ticket title. */
export function sanitizeParsedCertificationName(
  name: string,
  issuingBody?: string | null,
  diverFullName?: string | null,
) {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return trimmed;
  const resolved = resolveCertificateTitle({ name: trimmed, issuingBody, diverFullName });
  if (!resolved.rejectedPersonName) return resolved.title || trimmed;
  if (resolved.title && !isReviewPlaceholder(resolved.title)) return resolved.title;
  return "";
}

/**
 * Guard for chat edits. A person's name is replaced when a real certificate type is known,
 * and refused when the only title would be the holder.
 */
export function certificationNameForStorage(input: {
  name?: string | null;
  issuingBody?: string | null;
  excerpt?: string | null;
  fallbackName?: string | null;
  diverFullName?: string | null;
  holderName?: string | null;
}): { name: string } | { error: string } {
  const trimmed = input.name?.trim() ?? "";
  if (!trimmed) return { name: trimmed };
  const resolved = resolveCertificateTitle(input);
  if (!resolved.rejectedPersonName) return { name: resolved.title || trimmed };
  if (resolved.title && !isReviewPlaceholder(resolved.title)) return { name: resolved.title };
  return {
    error: `Refused certificate title "${trimmed}" because it is a person's name. Use the certificate type (for example BOSIET with CA-EBS, CSWIP 3.1U, or Offshore Medical).`,
  };
}

/** When OCR labels a ticket with the diver's name, recover the real title from body/filename/text. */
export function inferCertificateTitle(input: {
  name?: string | null;
  issuingBody?: string | null;
  excerpt?: string | null;
  fallbackName?: string | null;
}) {
  return printedCertificateTitle([input.excerpt, input.issuingBody, input.fallbackName, input.name].filter(Boolean).join("\n"));
}

function normalizedTitle(value: string | null | undefined) {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizedNumber(value: string | null | undefined) {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isMedicalTitle(value: string) {
  return /\bmedical\b/.test(value) && !/\btechnician\b/.test(value);
}

/**
 * Decide whether a read is the same ticket as a stored row. Strict on purpose: the old
 * token-overlap score (threshold 45) merged different tickets and mixed issuers and names.
 * Same cert number, or the same title (and no conflicting cert number / issuer), counts.
 */
export function certificateReadMatchesStoredTicket(
  stored: { name: string; cert_number?: string | null; issuing_body?: string | null },
  candidate: { names: string[]; cert_number?: string | null; issuing_body?: string | null },
) {
  const storedNumber = normalizedNumber(stored.cert_number);
  const readNumber = normalizedNumber(candidate.cert_number);
  if (storedNumber && readNumber) return storedNumber === readNumber;

  const storedTitle = normalizedTitle(stored.name);
  if (!storedTitle) return false;
  const sameTitle = candidate.names.some((name) => normalizedTitle(name) === storedTitle);
  if (!sameTitle) return false;
  if (isMedicalTitle(storedTitle) !== candidate.names.some((name) => isMedicalTitle(normalizedTitle(name)))) {
    return false;
  }
  const storedBody = normalizedTitle(stored.issuing_body);
  const readBody = normalizedTitle(candidate.issuing_body);
  if (storedBody && readBody && storedBody !== readBody && !storedBody.includes(readBody) && !readBody.includes(storedBody)) {
    return false;
  }
  return true;
}

function cleanIssuingBody(text: string | null | undefined) {
  if (!text?.trim()) return null;
  return text
    .replace(
      /\s*[-–]?\s*\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s*(?:expiry|expires|valid until|valid to|to)\s*\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s*/gi,
      " ",
    )
    .replace(/\s*(?:expiry|expires|valid until|valid to)[:\s\-]*\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s[-–]\s*$/g, "")
    .trim() || null;
}

/** Rename person-name cert rows using issuing body / notes when we can infer the real ticket. */
export async function repairMisnamedCertifications(
  supabase: SupabaseClient,
  diverId: string,
) {
  const profile = await getDiverProfile(supabase, diverId);
  const updates: Array<{ match: { id?: string; name?: string }; patch: { name: string } }> = [];

  const diverFullName = await diverFullNameForTitles(supabase, diverId);

  for (const cert of profile.certifications) {
    if (!isPersonCertificateTitle(cert.name, diverFullName)) continue;
    const resolved = resolveCertificateTitle({
      name: cert.name,
      issuingBody: cert.issuing_body,
      diverFullName,
    });
    if (!resolved.title || resolved.needsReview || isReviewPlaceholder(resolved.title) || resolved.title === cert.name) {
      continue;
    }
    updates.push({
      match: cert.id ? { id: cert.id } : { name: cert.name },
      patch: { name: resolved.title },
    });
  }

  if (updates.length === 0) {
    return { ok: true as const, repaired: 0, profile };
  }

  const result = await applyConversationalCvUpdate(
    supabase,
    diverId,
    { update_certifications: updates },
    { sourceRef: "source: cert-title-repair" },
  );
  return {
    ok: result.ok,
    repaired: result.ok ? updates.length : 0,
    errors: result.errors,
    profile: result.profile,
  };
}

/** Lift issue/expiry dates that were stuck in issuing_body text into proper date fields. */
export async function repairCertificationDatesFromProfileText(
  supabase: SupabaseClient,
  diverId: string,
) {
  const profile = await getDiverProfile(supabase, diverId);
  const updates: Array<{ match: { name: string }; patch: Record<string, string | null | undefined> }> = [];

  for (const cert of profile.certifications) {
    if (cert.expiry_date && cert.issue_date) continue;
    if (cert.no_expiry === true) continue;
    const blob = [cert.issuing_body, cert.cert_number, cert.name].filter(Boolean).join(" ");
    const dates = extractCertificateDates(blob);
    if (!dates.expiry_date && !dates.issue_date) continue;
    if (
      isLifetimeTicketType({ name: cert.name, issuing_body: cert.issuing_body }) &&
      dates.expiry_date &&
      !lifetimeExpiryExplicitlyPrinted(cert.issuing_body, cert.name)
    ) {
      continue;
    }
    const patch: Record<string, string | null | undefined> = {};
    if (!cert.expiry_date && dates.expiry_date) patch.expiry_date = dates.expiry_date;
    if (!cert.issue_date && dates.issue_date) patch.issue_date = dates.issue_date;
    if (cert.issuing_body && (patch.expiry_date || patch.issue_date)) {
      patch.issuing_body = cleanIssuingBody(cert.issuing_body);
    }
    if (Object.keys(patch).length === 0) continue;
    updates.push({ match: { name: cert.name }, patch });
  }

  if (updates.length === 0) {
    return { ok: true as const, repaired: 0, profile };
  }

  const result = await applyConversationalCvUpdate(
    supabase,
    diverId,
    { update_certifications: updates },
    { sourceRef: "source: cert-date-repair" },
  );
  return {
    ok: result.ok,
    repaired: result.ok ? updates.length : 0,
    errors: result.errors,
    profile: result.profile,
  };
}

export type ApplyCertificateReadOptions = {
  /** Also match rows created from these source refs (for example the CV import of the same file). */
  extraSourceRefs?: string[];
  /** Profile name used to reject holder-name titles. Null means unknown. Omit to load it. */
  diverFullName?: string | null;
  /** Appended to a review placeholder when one file contains several untitled tickets. */
  titleDisambiguator?: string;
  /** This file's reads are one ticket, so the only row for the file should be updated. */
  singleTicketInFile?: boolean;
};

const UNREAD_PLACEHOLDER_SOURCE = "source: unread-cert-placeholder";

/**
 * One row tied to the stored file, written before the background read.
 * A later read updates it. A second finalize of the same file finds it and does not add another.
 */
export async function ensureCertificateFilePlaceholder(
  supabase: SupabaseClient,
  diverId: string,
  storagePath: string,
  extraSourceRefs?: string[],
) {
  const refs = certificateMatchSourceRefs(storagePath, extraSourceRefs);
  const profile = await getDiverProfile(supabase, diverId);
  const existing = profile.certifications.some((cert) => cert.source_ref && refs.has(cert.source_ref));
  if (existing) return { created: false as const };
  const added = await insertDiverCertification(supabase, diverId, {
    name: CERTIFICATE_REVIEW_TITLE,
    source: "ai",
    source_ref: certificationDocumentSourceRef(storagePath),
  });
  if (!added.ok) {
    console.error("certificate placeholder was not saved", added.error);
  }
  return { created: added.ok };
}

/**
 * Remove a review row that never received a title or a date.
 * The certificate file stays: the row's source ref is detached before delete, because
 * removing a certification whose source ref is `file:` also deletes that file.
 */
export async function discardPlaceholderCertifications(
  supabase: SupabaseClient,
  diverId: string,
  ids: string[],
) {
  const wanted = new Set(ids.filter(Boolean));
  if (wanted.size === 0) return;
  const profile = await getDiverProfile(supabase, diverId);
  const drop = profile.certifications.filter(
    (cert) => cert.id && wanted.has(cert.id) && isDatelessPlaceholder(cert),
  );
  if (drop.length === 0) return;
  const nowIso = new Date().toISOString();
  for (const cert of drop) {
    // Detach the file ref first. Deleting a row whose source ref is `file:` also deletes that file.
    const { error: detachError } = await supabase
      .from("diver_certifications")
      .update({ source_ref: UNREAD_PLACEHOLDER_SOURCE, updated_at: nowIso })
      .eq("id", cert.id!)
      .eq("diver_id", diverId);
    if (detachError) {
      console.error("could not detach unread certificate placeholder", detachError.message);
      return;
    }
    const { error: deleteError } = await supabase
      .from("diver_certifications")
      .delete()
      .eq("id", cert.id!)
      .eq("diver_id", diverId);
    if (deleteError) {
      console.error("could not remove unread certificate placeholder", deleteError.message);
      return;
    }
  }
  try {
    await syncPolishedCvDocument(supabase, diverId);
  } catch (error) {
    console.error("could not refresh CV after removing a certificate placeholder", error);
  }
}

export async function discardUnreadCertificatePlaceholders(
  supabase: SupabaseClient,
  diverId: string,
  storagePath: string,
) {
  const refs = certificateMatchSourceRefs(storagePath);
  const profile = await getDiverProfile(supabase, diverId);
  const ids = profile.certifications
    .filter((cert) => cert.id && cert.source_ref && refs.has(cert.source_ref) && isDatelessPlaceholder(cert))
    .map((cert) => cert.id!);
  await discardPlaceholderCertifications(supabase, diverId, ids);
}

async function diverFullNameForTitles(supabase: SupabaseClient, diverId: string) {
  const { data: userRow } = await supabase.from("users").select("full_name").eq("id", diverId).maybeSingle();
  if (typeof userRow?.full_name === "string" && userRow.full_name.trim()) return userRow.full_name.trim();
  const profile = await getDiverProfile(supabase, diverId);
  const fromCv = profile.profile.polished_cv_json?.full_name;
  return typeof fromCv === "string" && fromCv.trim() ? fromCv.trim() : null;
}

export async function applyCertificateRead(
  supabase: SupabaseClient,
  diverId: string,
  read: CertificateRead,
  fallbackName: string,
  sourceFilePath?: string,
  options?: ApplyCertificateReadOptions,
) {
  const applied = await applyCertificateReads(supabase, diverId, [read], fallbackName, sourceFilePath, options);
  return (
    applied.results[0] ?? {
      ok: false as const,
      error: applied.errors[0] ?? "No certificate fields to save.",
      read,
    }
  );
}

type PreparedCertificateRead = {
  read: CertificateRead;
  name: string;
  cert_number: string | null;
  issuing_body: string | null;
  issue_date: string | null;
  expiry_date: string | null;
  no_expiry?: boolean;
  warning?: string;
  titleWarning?: string;
  skip?: string;
};

function prepareCertificateRead(
  read: CertificateRead,
  fallbackName: string,
  diverFullName: string | null,
): PreparedCertificateRead {
  const empty = (skip: string, titleWarning?: string): PreparedCertificateRead => ({
    read,
    name: "",
    cert_number: null,
    issuing_body: null,
    issue_date: null,
    expiry_date: null,
    skip,
    titleWarning,
  });
  if (!read.expiry_date && !read.issue_date && !read.name && !read.excerpt?.trim()) {
    return empty("No certificate fields to save.");
  }

  const resolution = resolveCertificateTitle({
    name: read.name,
    issuingBody: read.issuing_body,
    excerpt: read.excerpt,
    fallbackName,
    diverFullName,
    holderName: read.holder_name,
    certNumber: read.cert_number,
    page: read.page,
  });
  const candidateName = resolution.title.trim();
  const titleWarning = resolution.needsReview ? (resolution.reviewNote ?? undefined) : undefined;
  const fromText = read.date_warning
    ? { issue_date: null, expiry_date: null }
    : extractCertificateDates([read.issuing_body, read.excerpt, read.name].filter(Boolean).join(" "));
  const lifetimeAtRead = isLifetimeTicketType({
    name: candidateName,
    issuing_body: read.issuing_body,
  });
  const liftedExpiry = lifetimeAtRead ? null : fromText.expiry_date;
  const checkedDates = checkCertificateDates({
    name: candidateName || read.name,
    issue_date: read.issue_date || fromText.issue_date,
    expiry_date: read.expiry_date || liftedExpiry,
  });
  const issue_date = checkedDates.issue_date;
  const expiry_date = sanitizeLifetimeCertificateExpiry({
    name: candidateName,
    issuing_body: read.issuing_body,
    expiry_date: checkedDates.expiry_date,
    excerpt: read.excerpt,
  });
  const dateWarning = read.date_warning ?? checkedDates.warning;
  const issuing_body = cleanIssuingBody(read.issuing_body) ?? read.issuing_body ?? null;
  const unusable =
    !candidateName ||
    looksLikeFilenameTitle(candidateName) ||
    isPersonCertificateTitle(candidateName, diverFullName, read.holder_name);
  if (unusable) {
    return empty(
      titleWarning ||
        resolution.reviewNote ||
        "I couldn't read a certificate name, so I didn't use the file name as the ticket.",
      titleWarning,
    );
  }
  if (isGenericCertificateTitle(candidateName) && !read.cert_number?.trim() && !issue_date && !expiry_date) {
    return empty(`I skipped "${candidateName}" because it has no certificate number or dates.`, titleWarning);
  }
  const lifetimeTicket = isLifetimeTicketType({ name: candidateName, issuing_body });
  return {
    read,
    name: candidateName,
    cert_number: read.cert_number?.trim() || null,
    issuing_body,
    issue_date,
    expiry_date,
    ...(lifetimeTicket && !expiry_date ? { no_expiry: true } : {}),
    warning: dateWarning ?? undefined,
    titleWarning,
  };
}

export async function applyCertificateReads(
  supabase: SupabaseClient,
  diverId: string,
  reads: CertificateRead[],
  fallbackName: string,
  sourceFilePath?: string,
  options?: ApplyCertificateReadOptions,
) {
  const diverFullName =
    options && "diverFullName" in options
      ? (options.diverFullName ?? null)
      : await diverFullNameForTitles(supabase, diverId);
  const prepared = reads.map((read) => prepareCertificateRead(read, fallbackName, diverFullName));
  const actionable = prepared.filter((item) => !item.skip && item.name);
  const profile = actionable.length > 0 ? await getDiverProfile(supabase, diverId) : null;
  const fileRefs = certificateMatchSourceRefs(sourceFilePath, options?.extraSourceRefs);
  const singleTicketInFile =
    options?.singleTicketInFile ??
    fileReadIsSingleTicket(
      actionable.map((item) => ({
        name: item.name,
        cert_number: item.cert_number,
        issuing_body: item.issuing_body,
        issue_date: item.issue_date,
        expiry_date: item.expiry_date,
      })),
    );
  const plan = profile
    ? planCertificateUploadMerge({
        existing: profile.certifications,
        reads: actionable.map((item) => ({
          name: item.name,
          cert_number: item.cert_number,
          issuing_body: item.issuing_body,
          issue_date: item.issue_date,
          expiry_date: item.expiry_date,
          no_expiry: item.no_expiry,
        })),
        fileSourceRefs: fileRefs,
        singleTicket: singleTicketInFile,
      })
    : { inserts: [], updates: [], skipped: [] as string[] };

  const fileSourceRef = sourceFilePath ? certificationDocumentSourceRef(sourceFilePath) : undefined;
  const warnings = [...plan.skipped];
  if (profile && (plan.inserts.length > 0 || plan.updates.length > 0)) {
    const written = await applyCertificateRowChanges(supabase, diverId, {
      inserts: plan.inserts.map((item) => ({
        name: item.name,
        cert_number: item.cert_number ?? undefined,
        issuing_body: item.issuing_body ?? undefined,
        issue_date: item.issue_date ?? undefined,
        expiry_date: item.expiry_date ?? undefined,
        ...(item.expiry_date ? { expiry_confirmed: false as const, no_expiry: false as const } : {}),
        ...(item.no_expiry === true && !item.expiry_date ? { no_expiry: true as const } : {}),
        ...(fileSourceRef ? { source_ref: fileSourceRef } : {}),
        source: "ai" as const,
      })),
      updates: plan.updates.map((item) => ({
        id: item.id,
        patch: {
          ...item.patch,
          cert_number: item.patch.cert_number ?? undefined,
          issuing_body: item.patch.issuing_body ?? undefined,
          issue_date: item.patch.issue_date ?? undefined,
          expiry_date: item.patch.expiry_date ?? undefined,
        },
      })),
    });
    warnings.push(...written.warnings);
  }

  const touched =
    plan.inserts.length > 0 ||
    plan.updates.length > 0 ||
    plan.skipped.some((note) => /already on your profile/i.test(note));
  if (sourceFilePath && touched) {
    try {
      await discardUnreadCertificatePlaceholders(supabase, diverId, sourceFilePath);
    } catch (error) {
      console.error("spare certificate placeholder cleanup failed", error);
    }
  }

  const results = prepared.map((item) => {
    if (item.skip || !item.name) {
      return {
        ok: false as const,
        error: item.skip || "Skipped scan with no usable ticket name.",
        read: item.read,
        titleWarning: item.titleWarning,
      };
    }
    const identity = {
      name: item.name,
      cert_number: item.cert_number,
      issuing_body: item.issuing_body,
      issue_date: item.issue_date,
      expiry_date: item.expiry_date,
    };
    const added = plan.inserts.some((row) => readsRepresentSameCertificate(row, identity));
    return {
      ok: true as const,
      mode: added ? ("added" as const) : ("updated" as const),
      read: item.read,
      savedName: item.name,
      warning: item.warning,
      titleWarning: item.titleWarning,
    };
  });

  return {
    ok: results.some((item) => item.ok),
    applied: results.filter((item) => item.ok).length,
    errors: results
      .map((item) => ("error" in item ? item.error : null))
      .filter((item): item is string => Boolean(item)),
    warnings: [...new Set(warnings.concat(
      results.flatMap((item) => {
        const notes: string[] = [];
        if ("warning" in item && item.warning) notes.push(item.warning);
        if ("titleWarning" in item && item.titleWarning) notes.push(item.titleWarning);
        return notes;
      }),
    ))],
    results,
  };
}
