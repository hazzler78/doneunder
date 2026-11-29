import { createMcpHandler } from "mcp-handler";
import { NextResponse } from "next/server";
import { z } from "zod";
import { decideMcpAccess, mcpRateAllows } from "@/lib/mcp/auth";
import { executeMcpTool, type McpDeps, type McpToolName } from "@/lib/mcp/execute";
import {
  mcpAudit,
  mcpCountRecentAudit,
  mcpCreateDraft,
  mcpGetDiver,
  mcpGetInbox,
  mcpListInbox,
  mcpSearchApplications,
  mcpSearchCompanies,
  mcpSearchDivers,
  mcpSearchJobs,
  mcpSearchOutreach,
  mcpStats,
} from "@/lib/mcp/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

function liveDeps(): McpDeps {
  return {
    listInbox: mcpListInbox,
    getInbox: mcpGetInbox,
    searchOutreach: mcpSearchOutreach,
    createDraft: mcpCreateDraft,
    searchDivers: mcpSearchDivers,
    getDiver: mcpGetDiver,
    searchJobs: mcpSearchJobs,
    searchApplications: mcpSearchApplications,
    searchCompanies: mcpSearchCompanies,
    stats: mcpStats,
    audit: mcpAudit,
  };
}

function toolText(result: { ok: true; data: unknown } | { ok: false; error: string }) {
  if (!result.ok) {
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: JSON.stringify({ error: result.error }) }],
    };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }] };
}

const handler = createMcpHandler(
  (server) => {
    const register = (
      name: McpToolName,
      description: string,
      inputSchema: z.ZodType,
      annotations: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean } = readOnly,
    ) => {
      server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
        const recent = await mcpCountRecentAudit();
        if (!mcpRateAllows(recent)) {
          await mcpAudit(name, false).catch(() => undefined);
          return {
            isError: true as const,
            content: [{ type: "text" as const, text: JSON.stringify({ error: "rate_limited" }) }],
          };
        }
        return toolText(await executeMcpTool(name, (args ?? {}) as Record<string, unknown>, liveDeps()));
      });
    };

    register(
      "inbox_list",
      "List recent messages in the hello@doneunder.ai inbox. Read-only: does not mark mail seen, delete it, or send anything. Returns from, subject, date, snippet, and unread. since is an exclusive ISO timestamp.",
      z.object({
        since: z.string().optional().describe("Only messages received after this ISO time."),
        limit: z.number().int().min(1).max(20).optional().describe("How many messages to return. Default 20."),
      }),
    );
    register(
      "inbox_get",
      "Read one hello@ inbox message by IMAP uid from the latest fetch. Returns plain text only. Does not mark the message seen and does not send a reply.",
      z.object({ uid: z.number().int().positive().describe("IMAP uid from inbox_list.") }),
    );
    register(
      "outreach_search",
      "Search the admin outreach send log. Returns recipient, subject, status, campaign, and a shortened body. Does not send email.",
      z.object({
        query: z.string().max(200).optional().describe("Match subject, body, or recipient name."),
        campaign: z.string().max(80).optional(),
        to_email: z.string().max(320).optional(),
        status: z.enum(["sending", "sent", "dry_run", "skipped", "blocked", "failed"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    );
    register(
      "outreach_create_draft",
      "Save a personal outreach draft for a human to review. This does NOT send email. The admin opens /admin/outreach, checks the preview, and confirms the existing send path.",
      z.object({
        recipients: z
          .array(z.object({ email: z.string().max(320), name: z.string().max(120).optional() }))
          .min(1)
          .max(30)
          .describe("One person per entry. They are not emailed now."),
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(8000).describe("Plain text. {{name}} is replaced when a human sends it."),
        campaign: z.string().max(80).optional().describe("Tag such as diver-heads-up. Defaults to mcp-draft."),
      }),
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    );
    register(
      "divers_search",
      "Search commercial diver profiles. Returns id, name, public profile URL, headline, location, availability, certificates, and tickets. Never returns phone, email, passport, date of birth, home address, certificate numbers, or document URLs.",
      z.object({
        text: z.string().max(200).optional().describe("Match name, headline, bio, location, or tickets."),
        competency: z.string().max(80).optional().describe("Welding ticket, headline, or certificate name."),
        certificate: z.string().max(80).optional().describe("Certificate name, for example IMCA or HSE."),
        availability: z.string().max(40).optional().describe("Profile availability_status, for example available."),
        country: z.string().max(80).optional().describe("Matches the profile location text."),
        published_only: z.boolean().optional().describe("When true, only published public profiles."),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    );
    register(
      "diver_get",
      "Fetch one diver by profile id. Same privacy rules as divers_search, plus a short work history. Does not return contact details or identity documents.",
      z.object({ id: z.string().uuid().describe("users.id of a diver.") }),
    );
    register(
      "jobs_search",
      "Search job ads. Returns title, location, certs, status, scope, and company name. No payment-provider ids.",
      z.object({
        query: z.string().max(200).optional(),
        status: z.string().max(40).optional().describe("For example open or filled."),
        scope: z.string().max(40).optional().describe("For example offshore or inshore."),
        cert: z.string().max(80).optional().describe("Match required_certs."),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    );
    register(
      "applications_search",
      "List job applications by id, job, diver id, and status. Does not return cover notes or contact details.",
      z.object({
        job_id: z.string().uuid().optional(),
        status: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    );
    register(
      "companies_search",
      "Search hiring companies by name. Returns company name, plan, and subscription status. No email and no payment ids.",
      z.object({
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    );
    register(
      "stats",
      "Counts only: divers, published profiles, open jobs, companies, and pending outreach drafts. No personal data.",
      z.object({}),
    );
  },
  {
    serverInfo: { name: "doneunder", version: "1.0.0" },
    instructions:
      "DoneUnder connector for support agents. Read tools omit diver phone, email, passport, date of birth, home address, and document URLs. outreach_create_draft only stores a draft; a human sends it from /admin/outreach after confirming.",
  },
);

async function authorized(req: Request): Promise<Response | null> {
  const decision = decideMcpAccess(req.headers.get("authorization"), process.env.MCP_ACCESS_TOKEN);
  if (!decision.ok) return NextResponse.json({ error: decision.error }, { status: decision.status });
  return null;
}

export async function GET(req: Request) {
  const denied = await authorized(req);
  if (denied) return denied;
  return handler(req);
}

export async function POST(req: Request) {
  const denied = await authorized(req);
  if (denied) return denied;
  return handler(req);
}

export function DELETE() {
  return NextResponse.json({ error: "Method not allowed." }, { status: 405 });
}
