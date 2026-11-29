import { stripForbidden, validateOutreachDraft, type DiverSearchFilters, type DraftRecipient } from "@/lib/mcp/shape";

export type McpToolName =
  | "inbox_list"
  | "inbox_get"
  | "outreach_search"
  | "outreach_create_draft"
  | "divers_search"
  | "diver_get"
  | "jobs_search"
  | "applications_search"
  | "companies_search"
  | "stats";

export type McpDeps = {
  listInbox: (input: { since?: string | null; limit?: number }) => Promise<unknown>;
  getInbox: (uid: number) => Promise<unknown>;
  searchOutreach: (input: {
    query?: string;
    campaign?: string;
    toEmail?: string;
    status?: string;
    limit?: number;
  }) => Promise<unknown>;
  createDraft: (input: {
    campaign: string;
    subject: string;
    body: string;
    recipients: DraftRecipient[];
  }) => Promise<unknown>;
  searchDivers: (filters: DiverSearchFilters) => Promise<unknown>;
  getDiver: (id: string) => Promise<unknown>;
  searchJobs: (input: { query?: string; status?: string; scope?: string; cert?: string; limit?: number }) => Promise<unknown>;
  searchApplications: (input: { jobId?: string; status?: string; limit?: number }) => Promise<unknown>;
  searchCompanies: (input: { query?: string; limit?: number }) => Promise<unknown>;
  stats: () => Promise<unknown>;
  audit: (tool: McpToolName, ok: boolean) => Promise<void>;
};

export async function executeMcpTool(
  name: McpToolName,
  args: Record<string, unknown>,
  deps: McpDeps,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  try {
    const data = stripForbidden(await dispatch(name, args, deps));
    await safeAudit(deps, name, true);
    return { ok: true, data };
  } catch (error) {
    await safeAudit(deps, name, false);
    const message = error instanceof Error ? error.message : "tool_failed";
    return { ok: false, error: message.slice(0, 300) };
  }
}

async function safeAudit(deps: McpDeps, name: McpToolName, ok: boolean) {
  try {
    await deps.audit(name, ok);
  } catch {
    console.error("[mcp] audit failed", name);
  }
}

async function dispatch(name: McpToolName, args: Record<string, unknown>, deps: McpDeps): Promise<unknown> {
  switch (name) {
    case "inbox_list":
      return deps.listInbox({
        since: stringArg(args.since),
        limit: numberArg(args.limit),
      });
    case "inbox_get": {
      const uid = numberArg(args.uid);
      if (!uid) throw new Error("uid is required.");
      return deps.getInbox(uid);
    }
    case "outreach_search":
      return deps.searchOutreach({
        query: stringArg(args.query),
        campaign: stringArg(args.campaign),
        toEmail: stringArg(args.to_email),
        status: stringArg(args.status),
        limit: numberArg(args.limit),
      });
    case "outreach_create_draft": {
      const draft = validateOutreachDraft({
        recipients: Array.isArray(args.recipients) ? (args.recipients as { email?: string; name?: string }[]) : [],
        subject: stringArg(args.subject) ?? "",
        body: stringArg(args.body) ?? "",
        campaign: stringArg(args.campaign),
      });
      if (!draft.ok) throw new Error(draft.error);
      return deps.createDraft(draft);
    }
    case "divers_search":
      return deps.searchDivers({
        text: stringArg(args.text),
        competency: stringArg(args.competency),
        certificate: stringArg(args.certificate),
        availability: stringArg(args.availability),
        country: stringArg(args.country),
        publishedOnly: args.published_only === true,
        limit: numberArg(args.limit),
      });
    case "diver_get": {
      const id = stringArg(args.id);
      if (!id) throw new Error("id is required.");
      return deps.getDiver(id);
    }
    case "jobs_search":
      return deps.searchJobs({
        query: stringArg(args.query),
        status: stringArg(args.status),
        scope: stringArg(args.scope),
        cert: stringArg(args.cert),
        limit: numberArg(args.limit),
      });
    case "applications_search":
      return deps.searchApplications({
        jobId: stringArg(args.job_id),
        status: stringArg(args.status),
        limit: numberArg(args.limit),
      });
    case "companies_search":
      return deps.searchCompanies({ query: stringArg(args.query), limit: numberArg(args.limit) });
    case "stats":
      return deps.stats();
    default:
      throw new Error("Unknown tool.");
  }
}

function stringArg(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function numberArg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
