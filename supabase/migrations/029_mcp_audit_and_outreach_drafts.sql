-- MCP connector audit log and unsent outreach drafts.
-- Apply in the Supabase SQL editor. This file is not applied to production by the app deploy.

create table if not exists public.mcp_audit (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  tool_name text not null,
  ok boolean not null
);

create index if not exists mcp_audit_created_idx
  on public.mcp_audit (created_at desc);

create table if not exists public.outreach_drafts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  campaign text not null,
  subject text not null,
  body text not null,
  recipients jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'discarded')),
  source text not null default 'mcp'
);

create index if not exists outreach_drafts_status_idx
  on public.outreach_drafts (status, created_at desc);

alter table public.mcp_audit enable row level security;
alter table public.outreach_drafts enable row level security;

revoke all on table public.mcp_audit from anon, authenticated;
revoke all on table public.outreach_drafts from anon, authenticated;
grant select on table public.mcp_audit to authenticated;
grant select on table public.outreach_drafts to authenticated;

-- Reads: signed-in admins. Writes: service role only, after MCP_ACCESS_TOKEN
-- or an admin session. No insert/update/delete policy for the public API.
drop policy if exists "admins read mcp audit" on public.mcp_audit;
create policy "admins read mcp audit"
  on public.mcp_audit
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'admin'
    )
  );

drop policy if exists "admins read outreach drafts" on public.outreach_drafts;
create policy "admins read outreach drafts"
  on public.outreach_drafts
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'admin'
    )
  );

comment on table public.mcp_audit is
  'One row per MCP tool call: tool name and time only. No arguments and no tokens.';
comment on table public.outreach_drafts is
  'Unsent outreach drafts created by the MCP connector. Sending still happens from /admin/outreach after a human confirms.';
