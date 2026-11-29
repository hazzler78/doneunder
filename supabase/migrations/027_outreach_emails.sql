-- Admin personal outreach log. Apply in the Supabase SQL editor (or `supabase db push`)
-- before using /admin/outreach against this database. Do not assume this file
-- has already been applied to production.

create table if not exists public.outreach_emails (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  sent_by uuid references public.users(id) on delete set null,
  to_email text not null,
  to_name text,
  subject text not null,
  body text not null,
  from_header text not null,
  reply_to text not null,
  resend_id text,
  status text not null check (
    status in ('sending', 'sent', 'dry_run', 'skipped', 'blocked', 'failed')
  ),
  error text,
  campaign text not null,
  forced boolean not null default false
);

create index if not exists outreach_emails_created_idx
  on public.outreach_emails (created_at desc);

-- One in-flight or successful unforced send per campaign + recipient + subject.
-- Forced rows are excluded so an explicit resend can be stored beside the first.
create unique index if not exists outreach_emails_campaign_dedupe
  on public.outreach_emails (campaign, to_email, subject)
  where status in ('sending', 'sent') and forced = false;

alter table public.outreach_emails enable row level security;

revoke all on table public.outreach_emails from anon, authenticated;
grant select on table public.outreach_emails to authenticated;

-- Reads: signed-in admins. Writes: service role only (it bypasses RLS) after
-- the app has confirmed users.role = 'admin'. No insert/update/delete policy,
-- so the public API cannot forge a sent row.
drop policy if exists "admins read outreach emails" on public.outreach_emails;
create policy "admins read outreach emails"
  on public.outreach_emails
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = auth.uid() and u.role = 'admin'
    )
  );

comment on table public.outreach_emails is
  'One row per admin outreach attempt from hello@doneunder.ai. Each recipient is a separate Resend send.';
