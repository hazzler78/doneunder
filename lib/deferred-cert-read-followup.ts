import type { SupabaseClient } from "@supabase/supabase-js";
import { appendAgentMessage } from "@/lib/agent-messages";
import { getAgentThread, upsertWorkspaceThread } from "@/lib/agent-threads";
import { buildCertificatePanelCvMisrouteMessage } from "@/lib/certificate-panel-cv-routing";
import { diverHasStoredCv } from "@/lib/diver-stored-cv";
import { looksLikeMainCvFilename } from "@/lib/document-names";

export const DEFERRED_CERT_ZERO_READ_SOURCE = "deferred_cert_zero_read";
export const DEFERRED_CERT_READ_NOTE_SOURCE = "deferred_cert_read_note";

/** One short note after a deferred read, instead of an upload-failure line. */
export function buildDeferredCertReadNote(fileName: string, notes: string[]) {
  const unique = [...new Set(notes.map((note) => note.trim()).filter(Boolean))].slice(0, 4);
  if (unique.length === 0) return null;
  return `I finished reading ${fileName}. ${unique.join(" ")}`.replace(/\s+/g, " ").trim();
}

export function buildDeferredCertZeroReadMessage(
  fileName: string,
  options?: { cvMisroute?: boolean },
) {
  if (options?.cvMisroute) {
    return buildCertificatePanelCvMisrouteMessage(fileName);
  }
  return (
    `I saved **${fileName}**, but I could not read any ticket from it — nothing was added to your certifications.\n\n` +
    `Please either:\n` +
    `• Type the **certificate name**, **issuer**, **issue date**, and **expiry date** (if it expires), or\n` +
    `• Upload a **clearer scan** (straight-on photo or a text-based PDF).\n\n` +
    `I will not count this file toward job matching until a ticket is on your profile. ` +
    `When the details are saved, say which campaign to match.`
  );
}

async function zeroReadAlreadyPosted(
  supabase: SupabaseClient,
  threadId: string,
  fileName: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("agent_messages")
    .select("metadata, role")
    .eq("thread_id", threadId)
    .eq("role", "assistant")
    .order("created_at", { ascending: false })
    .limit(40);

  if (error) throw new Error(error.message);
  return (data ?? []).some((row) => {
    const meta = row.metadata as Record<string, unknown> | null | undefined;
    return (
      meta?.source === DEFERRED_CERT_ZERO_READ_SOURCE &&
      typeof meta.fileName === "string" &&
      meta.fileName === fileName
    );
  });
}

/** Follow up in Hermes when a deferred pack read finishes with zero tickets. */
export async function notifyDeferredCertZeroRead(
  supabase: SupabaseClient,
  diverId: string,
  fileName: string,
): Promise<{ notified: boolean }> {
  const thread =
    (await getAgentThread(supabase, "web", diverId)) ??
    (await upsertWorkspaceThread(supabase, {
      userId: diverId,
      role: "diver",
      channel: "web",
      externalChatId: diverId,
    }));

  if (await zeroReadAlreadyPosted(supabase, thread.id, fileName)) {
    return { notified: false };
  }

  const hasStoredCv = await diverHasStoredCv(supabase, diverId);
  const cvMisroute = hasStoredCv && looksLikeMainCvFilename(fileName);

  await appendAgentMessage(supabase, {
    threadId: thread.id,
    role: "assistant",
    content: buildDeferredCertZeroReadMessage(fileName, { cvMisroute }),
    metadata: { source: DEFERRED_CERT_ZERO_READ_SOURCE, fileName, cvMisroute },
  });

  return { notified: true };
}

/** Tell the diver what a finished read skipped, without calling it an upload failure. */
export async function notifyDeferredCertReadNotes(
  supabase: SupabaseClient,
  diverId: string,
  fileName: string,
  notes: string[],
): Promise<{ notified: boolean }> {
  const content = buildDeferredCertReadNote(fileName, notes);
  if (!content) return { notified: false };
  const thread =
    (await getAgentThread(supabase, "web", diverId)) ??
    (await upsertWorkspaceThread(supabase, {
      userId: diverId,
      role: "diver",
      channel: "web",
      externalChatId: diverId,
    }));
  await appendAgentMessage(supabase, {
    threadId: thread.id,
    role: "assistant",
    content,
    metadata: { source: DEFERRED_CERT_READ_NOTE_SOURCE, fileName },
  });
  return { notified: true };
}