import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applyCertificateReads,
  discardUnreadCertificatePlaceholders,
  ensureCertificateFilePlaceholder,
  isPersonCertificateTitle,
  readCertificatePack,
  type ApplyCertificateReadOptions,
  type CertificatePackReport,
} from "@/lib/cert-text";
import type { PackReadOptions } from "@/lib/cert-pack-read";
import {
  listCertificateDocumentFiles,
  listDiverDocumentFiles,
  upsertDiverCertificateFile,
} from "@/lib/diver-documents";
import {
  downloadDiverDocumentBytes,
  removeDiverDocumentPaths,
  assertCertificateStagingPath,
  validateCertificateBytes,
} from "@/lib/diver-storage-upload";

export type ProcessedCertificateUpload = {
  name: string;
  action: "added" | "renewed" | "duplicate";
  path: string;
  issue_date: string | null;
  expiry_date: string | null;
  ticket: string | null;
  tickets: Array<{
    name?: string | null;
    issue_date?: string | null;
    expiry_date?: string | null;
    source?: string | null;
  }>;
  ticketCount: number;
  source: string;
  /** How much of the file was read. Incomplete reads are told to the diver. */
  readReport: CertificatePackReport;
  /** Dates that were rejected (for example expiry before issue) and apply errors. */
  readWarnings: string[];
};

export async function processCertificateFromBytes(
  supabase: SupabaseClient,
  diverId: string,
  input: { name: string; bytes: Buffer; contentType: string },
  existing?: Awaited<ReturnType<typeof listDiverDocumentFiles>>,
  options?: {
    read?: PackReadOptions;
    apply?: ApplyCertificateReadOptions;
    /** Store only — used when a CV-shaped file lands on the certificate upload path. */
    skipRead?: boolean;
  },
): Promise<ProcessedCertificateUpload> {
  const fileList = existing ?? listCertificateDocumentFiles(await listDiverDocumentFiles(supabase, diverId));
  const result = await upsertDiverCertificateFile(
    supabase,
    diverId,
    { name: input.name, bytes: input.bytes, contentType: input.contentType || "" },
    fileList,
  );
  fileList.push({
    name: result.name,
    path: result.path,
    created_at: new Date().toISOString(),
    size: input.bytes.length,
  });
  if (options?.skipRead) {
    return {
      name: input.name,
      action: result.action,
      path: result.path,
      issue_date: null,
      expiry_date: null,
      ticket: null,
      tickets: [],
      ticketCount: 0,
      source: "none",
      readReport: {
        totalPages: null,
        pagesRead: [],
        pagesSkipped: [],
        pagesFailed: [],
        errors: [],
        complete: true,
      },
      readWarnings: [],
    };
  }
  try {
    await ensureCertificateFilePlaceholder(
      supabase,
      diverId,
      result.path,
      options?.apply?.extraSourceRefs,
    );
  } catch (placeholderError) {
    console.error("certificate placeholder failed", placeholderError);
  }
  const { reads, report } = await readCertificatePack(
    input.bytes,
    input.name,
    input.contentType,
    { actorId: diverId, filename: input.name },
    options?.read,
  );
  const readWarnings: string[] = [];
  const savedNames: string[] = [];
  if (reads.length > 0) {
    const applied = await applyCertificateReads(supabase, diverId, reads, input.name, result.path, options?.apply);
    reads.forEach((_, index) => {
      const item = applied.results[index];
      savedNames.push(item && "savedName" in item && item.savedName ? item.savedName : "");
    });
    readWarnings.push(...applied.warnings, ...applied.errors);
  } else {
    try {
      await discardUnreadCertificatePlaceholders(supabase, diverId, result.path);
    } catch (discardError) {
      console.error("unread certificate placeholder cleanup failed", discardError);
    }
  }
  const primary = reads[0];
  return {
    name: input.name,
    action: result.action,
    path: result.path,
    issue_date: primary?.issue_date ?? null,
    expiry_date: primary?.expiry_date ?? null,
    ticket: savedNames[0] || (primary?.name && !isPersonCertificateTitle(primary.name, null) ? primary.name : null),
    tickets: reads.map((read, index) => ({
      name: savedNames[index] || (read.name && !isPersonCertificateTitle(read.name, null) ? read.name : null),
      issue_date: read.issue_date,
      expiry_date: read.expiry_date,
      source: read.source,
    })),
    ticketCount: reads.length,
    source: primary?.source ?? "none",
    readReport: report,
    readWarnings: [...new Set(readWarnings)].slice(0, 10),
  };
}

export async function processCertificateFromStagingPath(
  supabase: SupabaseClient,
  diverId: string,
  input: { storagePath: string; name: string; contentType?: string },
  options?: { read?: PackReadOptions; apply?: ApplyCertificateReadOptions },
) {
  const path = assertCertificateStagingPath(diverId, input.storagePath);
  const bytes = await downloadDiverDocumentBytes(supabase, path);
  const byteCheck = validateCertificateBytes(bytes, {
    name: input.name,
    contentType: input.contentType,
  });
  if (!byteCheck.ok) {
    throw new Error(byteCheck.error);
  }
  const processed = await processCertificateFromBytes(supabase, diverId, {
    name: byteCheck.fileName,
    bytes,
    contentType: byteCheck.contentType,
  }, undefined, options);
  await removeDiverDocumentPaths(supabase, [path]);
  return processed;
}
