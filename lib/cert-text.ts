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
  chooseStoredRowForCertificateRead,
  fileReadIsSingleTicket,
  isDatelessPlaceholder,
  preferredCertificateTitle,
} from "@/lib/certificate-row-plan";
import { applyConversationalCvUpdate, getDiverProfile } from "@/lib/diver-profile-service";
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
      typeof read.page === "number" && read.page > 0 ? String(read.page) : "",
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

export function isReviewPlaceholder(title: string) {
  return title.trim().toLowerCase().startsWith(REVIEW_TITLE.toLowerCase());
}

/**
 * Words that show up in course titles ("Helicopter Landing Officer", "Basic Safety").
 * A Title Case phrase that uses one of these is a certificate, not a holder's name.
 */
const COURSE_WORD =
  /^(officer|officers|landing|helicopter|safety|basic|emergency|response|team|technician|technicians|advanced|refresher|survival|awareness|induction|inspector|supervisor|operator|banksman|slinger|coxswain|rigger|rescue|confined|elementary|proficiency|security|firefighting|fire|fighting|module|course|approved|competence|competency|combined|introduction|resource|management|duties|height|manual|handling|turbine|wind|working|radio|crowd|crisis|designated|further|initial|standard)$/i;

const TITLE_STOP_WORD =
  /^(date|expiry|expires|expired|issue|issued|valid|validity|certificate|cert|number|no|holder|name|this|the|of|and|for|to|from|on|in)$/i;

function tokenIsAcronym(token: string) {
  return /^[A-Z]{2,8}$/.test(token);
}

function looksLikePersonName(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (hasCertificateSignal(trimmed) || ORGANISATION_WORD.test(trimmed)) return false;
  if (/\d/.test(trimmed)) return false;
  const tokens = foldPersonText(trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return false;
  if (tokens.some((token) => /^(with|and|of|for|the|to|in|on|from)$/i.test(token))) return false;
  if (!tokens.every((token) => /^[A-Za-z][A-Za-z']*$/.test(token))) return false;
  // "HLO Helicopter Landing Officer" and "Basic Safety" are course titles.
  if (tokens.some((token) => tokenIsAcronym(token) || COURSE_WORD.test(token))) return false;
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
  if (hasCertificateSignal(name) || ORGANISATION_WORD.test(name)) return false;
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

/** True when a stored or read title is a person's name rather than a certificate. */
export function isPersonCertificateTitle(name: string, diverFullName?: string | null) {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (hasCertificateSignal(trimmed) || ORGANISATION_WORD.test(trimmed)) return false;
  return looksLikePersonName(trimmed) || certificationNameMatchesDiver(trimmed, diverFullName);
}

function stripHolderFromTitle(title: string, diverFullName?: string | null) {
  const words = title.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const diver = nameTokens(diverFullName ?? "");
  const surname = diver[diver.length - 1];
  const drop = new Set<number>();
  const folded = words.map((word) => nameTokens(word)[0] ?? "");
  for (let index = 0; index < words.length; index += 1) {
    const token = folded[index] ?? "";
    if (!token) continue;
    if (surname && token.length >= 4 && (token === surname || tokensClose(token, surname))) drop.add(index);
    if (diver.includes(token) && token.length >= 4) drop.add(index);
  }
  for (let index = 0; index < words.length; index += 1) {
    for (let length = 2; length <= 4 && index + length <= words.length; length += 1) {
      const slice = words.slice(index, index + length).join(" ");
      if (looksLikePersonName(slice) || certificationNameMatchesDiver(slice, diverFullName)) {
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
    label: (raw) => {
      const text = raw.replace(/\s+/g, " ").trim();
      if (/\bbasic\s+safety\s+training\b/i.test(text)) return "GWO Basic Safety Training";
      if (/\bbasic\s+safety\b/i.test(text)) return "GWO Basic Safety";
      return text.length > 3 ? text : "GWO";
    },
  },
  {
    pattern: /\bSTCW\b(?:\s+basic\s+safety)?/gi,
    label: (raw) => (/\bbasic\b/i.test(raw) ? "STCW Basic Safety" : "STCW"),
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

function takePrintedTitlePhrase(words: string[], start: number) {
  const phrase: string[] = [];
  for (let index = start; index < words.length && phrase.length < 7; index += 1) {
    const word = words[index]?.replace(/^[("']+|[)"',.;:]+$/g, "") ?? "";
    if (!word || TITLE_STOP_WORD.test(word)) break;
    if (!/^(?:[A-Z]{2,8}|[A-Z][a-z]+)$/.test(word)) break;
    phrase.push(word);
  }
  return phrase.length >= 2 ? phrase.join(" ") : null;
}

/**
 * A course line such as "HLO Helicopter Landing Officer" when it is not one of the
 * known ticket patterns. Skips the issuer and the holder's name.
 */
function coursePhraseFromCertificateText(
  text: string | null | undefined,
  options?: { diverFullName?: string | null; issuingBody?: string | null },
) {
  const source = text?.replace(/\s+/g, " ").trim() ?? "";
  if (!source) return null;
  const words = source.split(/\s+/).filter(Boolean);
  const issuer = (options?.issuingBody ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const candidates: Array<{ phrase: string; score: number }> = [];
  const consider = (phrase: string | null, bonus: number) => {
    if (!phrase) return;
    const cleaned = phrase.replace(/\s+/g, " ").trim();
    if (cleaned.length < 3) return;
    if (issuer && (cleaned.toLowerCase() === issuer || issuer.includes(cleaned.toLowerCase()))) return;
    if (isPersonCertificateTitle(cleaned, options?.diverFullName)) return;
    const tokens = foldPersonText(cleaned).split(/\s+/).filter(Boolean);
    const acronym = tokens.some((token) => tokenIsAcronym(token));
    const course = tokens.some((token) => COURSE_WORD.test(token)) || hasCertificateSignal(cleaned);
    if (!acronym && !course) return;
    const score = bonus + cleaned.length + (acronym ? 12 : 0) + (course ? 4 : 0);
    candidates.push({ phrase: cleaned, score });
  };
  for (let index = 0; index < words.length; index += 1) {
    const previous = words[index - 1]?.replace(/[)"',.;:]+$/g, "") ?? "";
    const word = words[index]?.replace(/^[("']+|[)"',.;:]+$/g, "") ?? "";
    if (/^(completed|completion)$/i.test(previous)) {
      consider(takePrintedTitlePhrase(words, index), 30);
    }
    if (tokenIsAcronym(word)) consider(takePrintedTitlePhrase(words, index), 10);
  }
  candidates.sort((left, right) => right.score - left.score);
  return candidates[0]?.phrase ?? null;
}

/** Use "GWO Basic Safety Training" when the page prints it and the read only kept "GWO". */
function moreSpecificCertificateTitle(
  raw: string,
  sources: Array<string | null | undefined>,
  diverFullName?: string | null,
  issuingBody?: string | null,
) {
  const rawNorm = raw.trim().toLowerCase();
  if (!rawNorm) return null;
  let best: string | null = null;
  for (const source of sources) {
    const pageText = source?.trim() ?? "";
    if (!pageText) continue;
    const known = printedCertificateTitle(pageText);
    const phrase = coursePhraseFromCertificateText(pageText, { diverFullName, issuingBody });
    for (const candidate of [known, phrase]) {
      if (!candidate) continue;
      const norm = candidate.trim().toLowerCase();
      if (norm.length <= rawNorm.length || !norm.startsWith(rawNorm)) continue;
      if (isPersonCertificateTitle(candidate, diverFullName)) continue;
      if (!best || candidate.length > best.length) best = candidate.trim();
    }
  }
  return best;
}

function filenameStem(fallbackName?: string | null) {
  return (fallbackName ?? "")
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function filenameAsCertificateTitle(fallbackName?: string | null, diverFullName?: string | null) {
  const stem = filenameStem(fallbackName);
  if (!stem || GENERIC_FILE_STEM.test(stem)) return null;
  const stripped = stripHolderFromTitle(stem, diverFullName);
  const candidate = stripped || stem;
  if (!candidate || GENERIC_FILE_STEM.test(candidate) || isPersonCertificateTitle(candidate, diverFullName)) {
    return null;
  }
  return printedCertificateTitle(candidate) ?? candidate;
}

export type CertificateTitleResolution = {
  /** Title safe to store. Empty when the read had no name and no fallback. */
  title: string;
  /** The read title was a person's name and was not kept. */
  rejectedPersonName: boolean;
  /** Fallback is weak (issuer only, plain filename, or a review label) and should be confirmed. */
  needsReview: boolean;
  reviewNote: string | null;
};

function personTitleNote(original: string, saved: string | null) {
  const shown = original.trim() || "the holder's name";
  if (saved) {
    return `The read title "${shown}" is a person's name, so this ticket was saved as "${saved}". Please confirm the certificate name.`;
  }
  return `The read title "${shown}" is a person's name, so it was not used as the certificate title. Please tell me the certificate name (for example BOSIET with CA-EBS, CSWIP 3.1U, or Offshore Medical).`;
}

/**
 * Choose a certificate title. A holder's name, including accented names such as
 * "Håkan Gustafsson", is never returned.
 */
export function resolveCertificateTitle(input: {
  name?: string | null;
  issuingBody?: string | null;
  excerpt?: string | null;
  fallbackName?: string | null;
  diverFullName?: string | null;
  certNumber?: string | null;
  page?: number | null;
}): CertificateTitleResolution {
  const raw = (input.name ?? "").trim();
  const rejected = Boolean(raw) && isPersonCertificateTitle(raw, input.diverFullName);
  const stripped = raw ? stripHolderFromTitle(raw, input.diverFullName) : "";
  const strippedUseful =
    Boolean(stripped) &&
    !isPersonCertificateTitle(stripped, input.diverFullName) &&
    hasCertificateSignal(stripped);

  if (raw && !rejected) {
    const cleaned = stripHolderFromTitle(raw, input.diverFullName);
    if (
      cleaned &&
      cleaned !== raw &&
      hasCertificateSignal(cleaned) &&
      !isPersonCertificateTitle(cleaned, input.diverFullName)
    ) {
      return {
        title: printedCertificateTitle(cleaned) ?? cleaned,
        rejectedPersonName: true,
        needsReview: false,
        reviewNote: null,
      };
    }
    const expanded = moreSpecificCertificateTitle(
      raw,
      [input.excerpt, input.issuingBody],
      input.diverFullName,
      input.issuingBody,
    );
    if (expanded) {
      return { title: expanded, rejectedPersonName: false, needsReview: false, reviewNote: null };
    }
    return { title: raw, rejectedPersonName: false, needsReview: false, reviewNote: null };
  }

  if (strippedUseful) {
    return {
      title: printedCertificateTitle(stripped) ?? stripped,
      rejectedPersonName: true,
      needsReview: false,
      reviewNote: null,
    };
  }

  const pageText = [input.excerpt, input.name, input.fallbackName].filter(Boolean).join("\n");
  const recovered =
    printedCertificateTitle([input.excerpt, input.issuingBody, input.fallbackName].filter(Boolean).join("\n")) ??
    coursePhraseFromCertificateText(pageText, {
      diverFullName: input.diverFullName,
      issuingBody: input.issuingBody,
    });
  if (recovered) {
    return { title: recovered, rejectedPersonName: rejected, needsReview: false, reviewNote: null };
  }

  const fromFile = filenameAsCertificateTitle(input.fallbackName, input.diverFullName);
  if (fromFile) {
    const confident = Boolean(printedCertificateTitle(fromFile));
    return {
      title: fromFile,
      rejectedPersonName: rejected,
      needsReview: rejected && !confident,
      reviewNote: rejected && !confident ? personTitleNote(raw, fromFile) : null,
    };
  }

  const body = (input.issuingBody ?? "").trim();
  if (body && !isPersonCertificateTitle(body, input.diverFullName) && !isReviewPlaceholder(body)) {
    return {
      title: body,
      rejectedPersonName: rejected,
      needsReview: rejected,
      reviewNote: rejected ? personTitleNote(raw, body) : null,
    };
  }

  if (!rejected) {
    const stem = filenameStem(input.fallbackName);
    if (stem && !isPersonCertificateTitle(stem, input.diverFullName)) {
      return { title: stem, rejectedPersonName: false, needsReview: false, reviewNote: null };
    }
    return { title: "", rejectedPersonName: false, needsReview: false, reviewNote: null };
  }

  const extra = [input.certNumber?.trim(), input.page ? `page ${input.page}` : ""].filter(Boolean).join(", ");
  const title = extra ? `${REVIEW_TITLE} (${extra})` : REVIEW_TITLE;
  return {
    title,
    rejectedPersonName: true,
    needsReview: true,
    reviewNote: personTitleNote(raw, title),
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
  const added = await applyConversationalCvUpdate(
    supabase,
    diverId,
    {
      add_certifications: [
        {
          name: CERTIFICATE_REVIEW_TITLE,
          source_ref: certificationDocumentSourceRef(storagePath),
        },
      ],
    },
    { sourceRef: "source: cert-read" },
  );
  if (!added.ok) {
    console.error("certificate placeholder was not saved", added.errors.join("; "));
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
  const detached = await applyConversationalCvUpdate(
    supabase,
    diverId,
    {
      update_certifications: drop.map((cert) => ({
        match: { id: cert.id! },
        patch: { source_ref: UNREAD_PLACEHOLDER_SOURCE },
      })),
    },
    { sourceRef: "source: cert-read" },
  );
  if (!detached.ok) {
    console.error("could not detach unread certificate placeholder", detached.errors.join("; "));
    return;
  }
  // Saving certifications replaces every row, so the ids from `drop` are no longer valid.
  const afterDetach = await getDiverProfile(supabase, diverId);
  const detachedIds = afterDetach.certifications
    .filter((cert) => cert.id && cert.source_ref === UNREAD_PLACEHOLDER_SOURCE && isDatelessPlaceholder(cert))
    .map((cert) => cert.id!);
  if (detachedIds.length === 0) return;
  const removed = await applyConversationalCvUpdate(
    supabase,
    diverId,
    { remove_certifications: detachedIds.map((id) => ({ id })) },
    { sourceRef: "source: cert-read" },
  );
  if (!removed.ok) {
    console.error("could not remove unread certificate placeholder", removed.errors.join("; "));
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

async function dropSpareCertificatePlaceholders(
  supabase: SupabaseClient,
  diverId: string,
  storagePath: string,
  extraSourceRefs?: string[],
) {
  const refs = certificateMatchSourceRefs(storagePath, extraSourceRefs);
  const profile = await getDiverProfile(supabase, diverId);
  const fileRows = profile.certifications.filter((cert) => cert.source_ref && refs.has(cert.source_ref));
  const hasRealTicket = fileRows.some((row) => !isDatelessPlaceholder(row));
  if (!hasRealTicket) return;
  const ids = fileRows.filter((row) => row.id && isDatelessPlaceholder(row)).map((row) => row.id!);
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
  if (!read.expiry_date && !read.issue_date && !read.name) {
    return { ok: false as const, error: "No certificate fields to save." };
  }

  const diverFullName =
    options && "diverFullName" in options
      ? (options.diverFullName ?? null)
      : await diverFullNameForTitles(supabase, diverId);
  const resolution = resolveCertificateTitle({
    name: read.name,
    issuingBody: read.issuing_body,
    excerpt: read.excerpt,
    fallbackName,
    diverFullName,
    certNumber: read.cert_number,
    page: read.page,
  });
  let candidateName = resolution.title;
  if (
    candidateName &&
    isReviewPlaceholder(candidateName) &&
    options?.titleDisambiguator &&
    !candidateName.includes(options.titleDisambiguator)
  ) {
    candidateName = `${candidateName} (${options.titleDisambiguator})`;
  }
  const titleWarning = resolution.needsReview ? (resolution.reviewNote ?? undefined) : undefined;

  // Dates often arrive only inside issuing_body / OCR excerpt (page-scoped for packs).
  // A date the reader already rejected (expiry before issue) is not re-lifted from the text.
  const fromText = read.date_warning
    ? { issue_date: null, expiry_date: null }
    : extractCertificateDates([read.issuing_body, read.excerpt, read.name].filter(Boolean).join(" "));
  const prelimName = candidateName || filenameStem(fallbackName);
  const lifetimeAtRead = isLifetimeTicketType({
    name: prelimName,
    issuing_body: read.issuing_body,
  });
  const liftedExpiry = lifetimeAtRead
    ? null
    : fromText.expiry_date;
  const checkedDates = checkCertificateDates({
    name: read.name,
    issue_date: read.issue_date || fromText.issue_date,
    expiry_date: read.expiry_date || liftedExpiry,
  });
  const issue_date = checkedDates.issue_date;
  const expiry_date = sanitizeLifetimeCertificateExpiry({
    name: prelimName,
    issuing_body: read.issuing_body,
    expiry_date: checkedDates.expiry_date,
    excerpt: read.excerpt,
  });
  const dateWarning = read.date_warning ?? checkedDates.warning;
  const issuing_body = cleanIssuingBody(read.issuing_body) ?? read.issuing_body ?? undefined;

  if (!candidateName || isPersonCertificateTitle(candidateName, diverFullName)) {
    return {
      ok: false as const,
      error: titleWarning || resolution.reviewNote || "Skipped scan with no usable ticket name.",
      read,
      titleWarning,
    };
  }

  const profile = await getDiverProfile(supabase, diverId);
  const fileSourceRef = sourceFilePath ? certificationDocumentSourceRef(sourceFilePath) : undefined;
  const allowedRefs = certificateMatchSourceRefs(sourceFilePath, options?.extraSourceRefs);
  const candidates = fileSourceRef
    ? profile.certifications.filter((cert) => cert.source_ref && allowedRefs.has(cert.source_ref))
    : profile.certifications;

  // Two stored rows with the same title (e.g. an old and a renewed medical): only update when
  // the dates point at one of them, otherwise add a new row rather than overwrite the wrong one.
  // A file read is narrower: it updates the placeholder or the row for that file, and does not
  // touch a chat row that merely shares the title.
  let bestCert: (typeof profile.certifications)[number] | null = null;
  if (fileSourceRef) {
    bestCert = chooseStoredRowForCertificateRead({
      fileRows: candidates,
      read: {
        name: candidateName,
        cert_number: read.cert_number,
        issuing_body: issuing_body ?? null,
        issue_date,
        expiry_date,
      },
      singleTicket: options?.singleTicketInFile === true,
    });
  } else {
    const names = [candidateName];
    const matches = candidates.filter((cert) =>
      certificateReadMatchesStoredTicket(cert, {
        names,
        cert_number: read.cert_number,
        issuing_body: issuing_body ?? null,
      }),
    );
    if (matches.length === 1) {
      bestCert = matches[0];
    } else if (matches.length > 1) {
      bestCert =
        matches.find((cert) => (expiry_date && cert.expiry_date === expiry_date) || (issue_date && cert.issue_date === issue_date)) ??
        null;
    }
  }

  const patchFields: Partial<{
    name: string;
    issuing_body: string;
    cert_number: string;
    issue_date: string;
    expiry_date: string;
    expiry_confirmed: boolean;
    no_expiry: boolean;
    source_ref: string;
  }> = {};

  if (issuing_body) patchFields.issuing_body = issuing_body;
  if (read.cert_number?.trim()) patchFields.cert_number = read.cert_number.trim();
  if (issue_date) patchFields.issue_date = issue_date;
  const lifetimeTicket = isLifetimeTicketType({ name: candidateName, issuing_body: issuing_body ?? null });
  if (expiry_date) {
    patchFields.expiry_date = expiry_date;
    patchFields.expiry_confirmed = false;
    patchFields.no_expiry = false;
  } else if (lifetimeTicket) {
    patchFields.no_expiry = true;
  }
  if (bestCert && fileSourceRef) {
    const ownFile = new Set(
      certificateMatchSourceRefs(sourceFilePath).values(),
    );
    if (!bestCert.source_ref || ownFile.has(bestCert.source_ref) || isDatelessPlaceholder(bestCert)) {
      patchFields.source_ref = fileSourceRef;
    }
  } else if (fileSourceRef) {
    patchFields.source_ref = fileSourceRef;
  }
  if (bestCert) {
    const nextName = preferredCertificateTitle(bestCert.name, candidateName);
    if (nextName && nextName !== bestCert.name) patchFields.name = nextName;
  }

  if (bestCert?.id) {
    const updated = await applyConversationalCvUpdate(
      supabase,
      diverId,
      { update_certifications: [{ match: { id: bestCert.id! }, patch: patchFields }] },
      { sourceRef: "source: cert-read" },
    );
    if (updated.ok) {
      return {
        ok: true as const,
        mode: "updated" as const,
        read,
        matched: bestCert.name,
        savedName: patchFields.name ?? bestCert.name,
        warning: dateWarning ?? undefined,
        titleWarning,
      };
    }
    return {
      ok: false as const,
      error: updated.errors.join("; ") || `Could not update "${bestCert.name}".`,
      read,
    };
  }

  if (!read.name && !expiry_date && !resolution.rejectedPersonName) {
    return { ok: false as const, error: "Nothing to add — missing ticket name and expiry." };
  }

  const added = await applyConversationalCvUpdate(
    supabase,
    diverId,
    {
      add_certifications: [
        {
          name: candidateName,
          issuing_body,
          cert_number: read.cert_number?.trim() || undefined,
          issue_date: issue_date ?? undefined,
          expiry_date: expiry_date ?? undefined,
          ...(expiry_date ? { expiry_confirmed: false as const, no_expiry: false as const } : {}),
          ...(lifetimeTicket && !expiry_date ? { no_expiry: true as const } : {}),
          ...(fileSourceRef ? { source_ref: fileSourceRef } : {}),
        },
      ],
    },
    { sourceRef: "source: cert-read" },
  );
  return {
    ok: added.ok,
    mode: "added" as const,
    read,
    savedName: added.ok ? candidateName : undefined,
    warning: dateWarning ?? undefined,
    titleWarning,
    error: added.ok ? undefined : added.errors.join("; ") || "Could not add certification.",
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
  const identities = reads.map((read) => {
    const resolution = resolveCertificateTitle({
      name: read.name,
      issuingBody: read.issuing_body,
      excerpt: read.excerpt,
      fallbackName,
      diverFullName,
      certNumber: read.cert_number,
      page: read.page,
    });
    return {
      name: resolution.title,
      cert_number: read.cert_number,
      issue_date: read.issue_date,
      expiry_date: read.expiry_date,
    };
  });
  const singleTicketInFile = options?.singleTicketInFile ?? fileReadIsSingleTicket(identities);
  const results = [];
  for (let index = 0; index < reads.length; index += 1) {
    const read = reads[index];
    const titleDisambiguator =
      !singleTicketInFile && reads.length > 1 ? (read.page ? `page ${read.page}` : `#${index + 1}`) : undefined;
    results.push(
      await applyCertificateRead(supabase, diverId, read, fallbackName, sourceFilePath, {
        ...options,
        diverFullName,
        titleDisambiguator,
        singleTicketInFile,
      }),
    );
  }
  if (sourceFilePath && results.some((item) => item.ok)) {
    try {
      await dropSpareCertificatePlaceholders(supabase, diverId, sourceFilePath, options?.extraSourceRefs);
    } catch (error) {
      console.error("spare certificate placeholder cleanup failed", error);
    }
  }
  return {
    ok: results.some((item) => item.ok),
    applied: results.filter((item) => item.ok).length,
    errors: results
      .map((item) => ("error" in item ? item.error : null))
      .filter((item): item is string => Boolean(item)),
    warnings: results.flatMap((item) => {
      const notes: string[] = [];
      if ("warning" in item && item.warning) notes.push(item.warning);
      if ("titleWarning" in item && item.titleWarning) notes.push(item.titleWarning);
      return notes;
    }),
    results,
  };
}
