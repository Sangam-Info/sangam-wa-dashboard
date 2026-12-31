-- Sangam WhatsApp Desk — multi-tenant database schema (Supabase / Postgres)
-- Run this in the Supabase SQL editor once the project exists.
-- Every client business = one row in `orgs`. All data is scoped by org_id,
-- with Row-Level Security so a logged-in client only ever sees their own rows.

-- ---------- Tables ----------

-- A client business Sangam has enrolled (a CA, manufacturer, clinic, ...)
create table if not exists orgs (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  waba_id          text,                 -- WhatsApp Business Account ID
  phone_number_id  text unique,          -- Meta phone-number ID (routes incoming webhooks to this org)
  wa_token         text,                 -- this client's WhatsApp access token
  brand_color      text default '#2B9BF5',
  plan             text default 'trial',
  status           text default 'active',
  created_at       timestamptz default now()
);

-- People who log in: Sangam admins (role='admin') and each client's staff (role='client')
create table if not exists profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  org_id      uuid references orgs(id) on delete cascade,
  full_name   text,
  role        text not null default 'client',   -- 'admin' = Sangam, 'client' = enrolled business
  created_at  timestamptz default now()
);

-- A client's own customers (the people the client sends reminders/invoices to)
create table if not exists contacts (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  name        text not null,
  phone       text not null,
  created_at  timestamptz default now(),
  unique (org_id, phone)
);

-- Documents a customer sent in over WhatsApp
create table if not exists documents (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  from_phone    text,
  type          text,
  media_id      text,
  filename      text,
  mime          text,
  storage_path  text,                    -- path in Supabase Storage once the file is downloaded
  received_at   timestamptz default now()
);

-- Invoices the client sent to a customer
create table if not exists invoices (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  contact_id  uuid references contacts(id) on delete set null,
  invoice_no  text,
  amount      numeric,
  pdf_path    text,
  status      text default 'draft',
  sent_at     timestamptz,
  created_at  timestamptz default now()
);

-- Reminders the client scheduled / sent
create table if not exists reminders (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  contact_id  uuid references contacts(id) on delete set null,
  kind        text,
  due_date    date,
  template    text,
  status      text default 'pending',
  sent_at     timestamptz,
  created_at  timestamptz default now()
);

-- ---------- Row-Level Security helpers ----------

create or replace function current_org_id() returns uuid
  language sql stable security definer set search_path = public as $$
  select org_id from profiles where id = auth.uid()
$$;

create or replace function is_admin() returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin')
$$;

-- ---------- Enable RLS ----------
-- Note: the Cloudflare Worker uses the SERVICE ROLE key, which bypasses RLS (it is the trusted backend).
-- These policies protect the client-facing dashboard, which uses the anon key + each user's login token.

alter table orgs      enable row level security;
alter table profiles  enable row level security;
alter table contacts  enable row level security;
alter table documents enable row level security;
alter table invoices  enable row level security;
alter table reminders enable row level security;

-- orgs: a user sees their own org; Sangam admins see all and can manage all
drop policy if exists orgs_read on orgs;
create policy orgs_read on orgs for select using (id = current_org_id() or is_admin());
drop policy if exists orgs_admin on orgs;
create policy orgs_admin on orgs for all using (is_admin()) with check (is_admin());

-- profiles: see your own profile; admins see all
drop policy if exists profiles_self on profiles;
create policy profiles_self on profiles for select using (id = auth.uid() or is_admin());

-- tenant tables: a user may read/write only their own org's rows (admins: all)
drop policy if exists contacts_tenant on contacts;
create policy contacts_tenant on contacts for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists documents_tenant on documents;
create policy documents_tenant on documents for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists invoices_tenant on invoices;
create policy invoices_tenant on invoices for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

drop policy if exists reminders_tenant on reminders;
create policy reminders_tenant on reminders for all
  using (org_id = current_org_id() or is_admin())
  with check (org_id = current_org_id() or is_admin());

-- Helpful indexes
create index if not exists idx_contacts_org  on contacts(org_id);
create index if not exists idx_documents_org on documents(org_id);
create index if not exists idx_invoices_org  on invoices(org_id);
create index if not exists idx_reminders_org on reminders(org_id);
