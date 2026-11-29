# DoneUnder MCP connector

Remote MCP server for Mikael's assistant bots, including Hermes. It is stateless Streamable HTTP on the Next.js app. It does not use the old SSE transport.

## Endpoint

`https://doneunder.ai/api/mcp`

Locally: `http://localhost:3000/api/mcp`

Send `Authorization: Bearer <MCP_ACCESS_TOKEN>` on every request. This token is **not** `INBOX_READ_TOKEN`. If `MCP_ACCESS_TOKEN` is unset, every request is 401.

Apply `supabase/migrations/029_mcp_audit_and_outreach_drafts.sql` before relying on the audit log or drafts.

## Example client config

```json
{
  "mcpServers": {
    "doneunder": {
      "url": "https://doneunder.ai/api/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_ACCESS_TOKEN}"
      }
    }
  }
}
```

## Tools

| Tool | Effect |
| --- | --- |
| `inbox_list` | Read recent hello@ mail. Does not mark seen. |
| `inbox_get` | Plain text of one inbox message. Does not mark seen. |
| `outreach_search` | Read the outreach send log. |
| `outreach_create_draft` | Save a draft only. A human sends it from `/admin/outreach`. |
| `divers_search` | Search diver profiles without contact details or identity documents. |
| `diver_get` | One diver by id, same privacy rules. |
| `jobs_search` | Job ads. |
| `applications_search` | Application ids and status. No cover notes. |
| `companies_search` | Company name, plan, subscription. No email. |
| `stats` | Counts only. |

Read tools never return passport numbers, date of birth, home address, phone, diver email, certificate numbers, or document file URLs. Diver results include the profile id and the public URL `https://doneunder.ai/{username}` when the username is public.

Tool calls are limited to 60 per minute and logged in `mcp_audit` as tool name and time only.
