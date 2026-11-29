-- Cache of the hello@ INBOX read over IMAP, plus the Message-IDs of outreach sends
-- so a reply can be tied back to the message it answers.
-- Apply in the Supabase SQL editor before using /admin/inbox. This file is not
-- applied to production by the app deploy.

create table if not exists public.inbox_messages (
  id uuid primary key default gen_random_uuid(),
  uid_validity bigint not null,
  imap_uid bigint not null,
  message_id text,
  in_reply_to text,
  references_header text,
  from_email text not null,
  from_name text,
  subject text not null default '',
  snippet text not null default '',
  body_text text not null default '',
  received_at timestamptz,
  unread boolean not null default true,
  fetched_at timestamptz not null default now(),
  unique (uid_validity, imap_uid)
);

create index if not exists inbox_messages_received_idx
  on public.inbox_messages (received_at desc nulls last);

create index if not exists inbox_messages_from_idx
  on public.inbox_messages (from_email);

create table if not exists public.outreach_message_ids (
  outreach_email_id uuid primary key references public.outreach_emails(id) on delete cascade,
  rfc_message_id text not null,
  in_reply_to text,
  references_header text,
  created_at timestamptz not null default now()
);

create index if not exists outreach_message_ids_rfc_idx
  on public.outreach_message_ids (rfc_message_id);

create index if not exists outreach_emails_to_email_idx
  on public.outreach_emails (to_email);

alter table public.inbox_messages enable row level security;
alter table public.outreach_message_ids enable row level security;

revoke all on table public.inbox_messages from anon, authenticated;
revoke all on table public.outreach_message_ids from anon, authenticated;
grant select on table public.inbox_messages to authenticated;
grant select on table public.outreach_message_ids to authenticated;

-- Reads: signed-in admins. Writes: service role only (bypasses RLS) after the
-- app has confirmed an admin session or the inbox read token.
drop policy if exists "admins read inbox messages" on public.inbox_messages;
create policy "admins read inbox messages"
  on public.inbox_messages
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'admin'
    )
  );

drop policy if exists "admins read outreach message ids" on public.outreach_message_ids;
create policy "admins read outreach message ids"
  on public.outreach_message_ids
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = (select auth.uid()) and u.role = 'admin'
    )
  );

comment on table public.inbox_messages is
  'Last INBOX messages read from hello@doneunder.ai over IMAP. Not a second mailbox; nothing here deletes mail at one.com.';
comment on table public.outreach_message_ids is
  'RFC Message-ID of an admin outreach send, used to match In-Reply-To and References on hello@ replies.';
