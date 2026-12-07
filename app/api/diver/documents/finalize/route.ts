import { after, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createServiceSupabaseClient } from "@/lib/supabase/admin";
import { getAuthenticatedDiverContext } from "@/lib/diver-auth";
import { buildDeferredFinalizeUploadItem } from "@/lib/browser-upload";
import {
  applyCertificateReads,
  discardUnreadCertificatePlaceholders,
  ensureCertificateFilePlaceholder,
  readCertificatePack,
} from "@/lib/cert-text";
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
import { DEFAULT_PACK_DEADLINE_MS } from "@/lib/cert-pack-read";
import { logDiverUploadFailure } from "@/lib/upload-failure-log";
import { notifyDeferredCertReadNotes, notifyDeferredCertZeroRead } from "@/lib/deferred-cert-read-followup";
import { logAgentInteraction } from "@/lib/audit";
import {
  certificatePanelCvMisrouteLooksLike,
  promoteCertificateStagingToMainCv,
} from "@/lib/certificate-panel-cv-routing";
import { diverHasStoredCv } from "@/lib/diver-stored-cv";
import { looksLikeMainCvFilename } from "@/lib/document-names";

export const runtime = "nodejs";
/** Store + background pack read; keep under Vercel Pro serverless max (300 s). */
export const maxDuration = 300;

/** Leave room for auth, download, and storage upload before the HTTP response is sent. */
const STORE_RESERVE_MS = 30_000;
/** Background read budget after the client gets a response (same invocation via after()). */
const BACKGROUND_READ_DEADLINE_MS = Math.min(
  240_000,
  Math.max(DEFAULT_PACK_DEADLINE_MS, 120_000),
);

async function storeCertificateFromStaging(
  supabase: SupabaseClient,
  diverId: string,
  input: { storagePath: string; name: string; contentType?: string },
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
  const existing = listCertificateDocumentFiles(await listDiverDocumentFiles(supabase, diverId));
  const stored = await upsertDiverCertificateFile(
    supabase,
    diverId,
    {
      name: byteCheck.fileName,
      bytes,
      contentType: byteCheck.contentType,
    },
    existing,
  );
  await removeDiverDocumentPaths(supabase, [path]);
  return { bytes, stored, fileName: byteCheck.fileName, contentType: byteCheck.contentType };
}

async function readCertificatePackInBackground(
  supabase: SupabaseClient,
  diverId: string,
  input: {
    bytes: Buffer;
    fileName: string;
    contentType: string;
    storagePath: string;
  },
) {
  const { reads } = await readCertificatePack(
    input.bytes,
    input.fileName,
    input.contentType,
    { actorId: diverId, filename: input.fileName },
    { deadlineMs: BACKGROUND_READ_DEADLINE_MS },
  );
  if (reads.length > 0) {
    const applied = await applyCertificateReads(supabase, diverId, reads, input.fileName, input.storagePath);
    const notes = [...applied.warnings, ...applied.errors];
    if (notes.length > 0) {
      try {
        await notifyDeferredCertReadNotes(supabase, diverId, input.fileName, notes);
      } catch (noteError) {
        console.error("deferred cert read note failed", { diverId, fileName: input.fileName, noteError });
      }
    }
  } else {
    try {
      await discardUnreadCertificatePlaceholders(supabase, diverId, input.storagePath);
    } catch (discardError) {
      console.error("unread certificate placeholder cleanup failed", {
        diverId,
        fileName: input.fileName,
        discardError,
      });
    }
    await logAgentInteraction({
      actorId: diverId,
      feature: "cert_vision_zero_read",
      input: { filename: input.fileName, bytes: input.bytes.length, source: "deferred_pdf_pack" },
      output: { ticketCount: 0, source: "deferred_finalize" },
    });
    try {
      await notifyDeferredCertZeroRead(supabase, diverId, input.fileName);
    } catch (notifyError) {
      console.error("deferred cert zero-read follow-up failed", {
        diverId,
        fileName: input.fileName,
        notifyError,
      });
    }
  }
}

export async function POST(req: Request) {
  try {
    const authResult = await getAuthenticatedDiverContext();
    if ("error" in authResult) return authResult.error;

    const body = (await req.json()) as {
      path?: string;
      fileName?: string;
      contentType?: string;
      fileSize?: number;
    };
    const storagePath = typeof body.path === "string" ? body.path : "";
    const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
    const contentType = typeof body.contentType === "string" ? body.contentType : "";
    const fileSize = typeof body.fileSize === "number" ? body.fileSize : 0;

    if (!storagePath || !fileName) {
      return NextResponse.json({ error: "Missing storage path or file name." }, { status: 400 });
    }

    const supabase = createServiceSupabaseClient();
    const diverId = authResult.diverId;

    try {
      assertCertificateStagingPath(diverId, storagePath);
    } catch {
      return NextResponse.json({ error: "Invalid certificate upload path." }, { status: 400 });
    }

    const routeStartedAt = Date.now();
    try {
      const hasStoredCv = await diverHasStoredCv(supabase, diverId);
      const looksLikeCv = looksLikeMainCvFilename(fileName);

      if (looksLikeCv && !hasStoredCv) {
        const mainCv = await promoteCertificateStagingToMainCv(supabase, diverId, {
          stagingPath: storagePath,
          fileName,
          contentType,
        });
        return NextResponse.json({
          ok: true,
          reroutedToCv: true,
          mainCv: {
            path: mainCv.path,
            name: mainCv.name,
            fileSize: mainCv.fileSize,
          },
        });
      }

      const {
        bytes,
        stored,
        fileName: storedName,
        contentType: storedType,
      } = await storeCertificateFromStaging(supabase, diverId, {
        storagePath,
        name: fileName,
        contentType,
      });

      const cvMisroute = certificatePanelCvMisrouteLooksLike(fileName, hasStoredCv);

      if (!cvMisroute) {
        try {
          await ensureCertificateFilePlaceholder(supabase, diverId, stored.path);
        } catch (placeholderError) {
          console.error("certificate placeholder failed", {
            diverId,
            fileName,
            placeholderError,
          });
        }
      }

      const elapsed = Date.now() - routeStartedAt;
      if (elapsed > STORE_RESERVE_MS) {
        console.warn("certificate finalize store phase slow", {
          diverId,
          fileName,
          elapsedMs: elapsed,
        });
      }

      const uploaded = cvMisroute
        ? {
            name: storedName,
            action: stored.action,
            ticketCount: 0,
            tickets: [] as Array<{ name?: string | null; expiry_date?: string | null }>,
            cvMisroute: true,
            readReport: {
              totalPages: null,
              pagesRead: [] as number[],
              pagesSkipped: [] as number[],
              pagesFailed: [] as number[],
              errors: [] as string[],
              complete: true,
            },
          }
        : buildDeferredFinalizeUploadItem({ fileName: storedName, stored });

      after(async () => {
        if (cvMisroute) return;
        try {
          await readCertificatePackInBackground(supabase, diverId, {
            bytes,
            fileName: storedName,
            contentType: storedType,
            storagePath: stored.path,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error("deferred certificate pack read failed", {
            diverId,
            fileName,
            message,
          });
          try {
            await discardUnreadCertificatePlaceholders(supabase, diverId, stored.path);
          } catch (discardError) {
            console.error("unread certificate placeholder cleanup failed", {
              diverId,
              fileName,
              discardError,
            });
          }
          await logDiverUploadFailure(supabase, diverId, {
            fileName,
            fileSize,
            error: message,
            source: "documents-finalize-deferred-read",
          });
        }
      });

      return NextResponse.json({
        ok: true,
        deferredRead: !cvMisroute,
        uploaded: [uploaded],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await logDiverUploadFailure(supabase, diverId, {
        fileName,
        fileSize,
        error: message,
        source: "documents-finalize",
      });
      return NextResponse.json({ error: message }, { status: 500 });
    }
  } catch (error) {
    return NextResponse.json(
      { error: "Unable to finalize upload.", detail: String(error) },
      { status: 500 },
    );
  }
}
