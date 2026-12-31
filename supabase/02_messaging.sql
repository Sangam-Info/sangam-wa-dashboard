-- Sangam WhatsApp Desk — migration 02: messaging, outreach & automations
-- Run in the Supabase SQL editor AFTER schema.sql. Safe to re-run (idempotent).

-- Conversation log: every inbound/outbound WhatsApp message (powers the inbox)
create table if not exists messages (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  contact_id  uuid references contacts(id) on delete set null,
  wa_phone    text,                      -- the customer's number
  direction   text not null,             -- 'in' | 'out'
  type        text default 'text',       -- text | image | document | template | ...
  body        text,
  media_id    text,
  wamid       text,                      -- WhatsApp message id (for status updates)
  status      text,                      -- queued|sent|delivered|read|failed (outbound)
  created_at  timestamptz default now()
);

-- A one-to-many broadcast send
create table if not exists broadcasts (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  name          text,
  audience      text,                    -- 'all' | 'overdue' | 'active' | 'custom'
  template      text,
  body          text,
  total         int default 0,
  sent          int default 0,
  delivered     int default 0,
  read_count    int default 0,
  status        text default 'draft',    -- draft|scheduled|sending|sent
  scheduled_at  timestamptz,
  created_at    timestamptz default now()
);

-- A marketing campaign (multi-step/ongoing outreach)
create table if not exists campaigns (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  name        text,
  audience    text,
  status      text default 'draft',      -- draft|scheduled|running|completed
  sent        int default 0,
  read_count  int default 0,
  replied     int default 0,
  starts_at   timestamptz,
  created_at  timestamptz default now()
);

-- Automation rules (auto-reminders & auto-follow-ups) the cron runner executes
create table if not exists automations (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  kind          text not null,           -- due_reminder|overdue_followup|doc_followup|thankyou|noreply_followup
  name          text,
  trigger_desc  text,
  action_desc   text,
  template      text,
  offset_days   int default 0,           -- e.g. 3 = fire 3 days before/after the anchor date
  enabled       boolean default true,
  last_run      timestamptz,
  created_at    timestamptz default now()
);

-- invoices gains a due date so the due/overdue automations have an anchor
alter table invoices add column if not exists due_date date;
-- reminders can point at the invoice that triggered them (dedupe guard for the cron)
alter table reminders add column if not exists invoice_id uuid references invoices(id) on delete cascade;

-- ---------- RLS ----------
alter table messages   enable row level security;
alter table broadcasts enable row level security;
alter table campaigns  enable row level security;
alter table automations enable row level security;

drop policy if exists messages_tenant on messages;
create policy messages_tenant on messages for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists broadcasts_tenant on broadcasts;
create policy broadcasts_tenant on broadcasts for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists campaigns_tenant on campaigns;
create policy campaigns_tenant on campaigns for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists automations_tenant on automations;
create policy automations_tenant on automations for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

-- ---------- Indexes ----------
create index if not exists idx_messages_org     on messages(org_id, created_at desc);
create index if not exists idx_messages_contact on messages(contact_id);
create index if not exists idx_broadcasts_org   on broadcasts(org_id, created_at desc);
create index if not exists idx_campaigns_org    on campaigns(org_id, created_at desc);
create index if not exists idx_automations_org  on automations(org_id);
create index if not exists idx_invoices_due     on invoices(due_date);

-- ---------- Storage: documents bucket read policy for the dashboard ----------
-- The Worker (service key) writes files and makes signed URLs, so the dashboard
-- never needs direct bucket access. Keep the 'documents' bucket PRIVATE (already created).
-- (No public storage policy added on purpose.)
