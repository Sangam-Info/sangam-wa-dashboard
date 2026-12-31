# Sangam WhatsApp Desk

A multi-tenant WhatsApp product by **Sangam InfoAnalytics**. Enroll client businesses
(CAs, manufacturers, clinics), each on their own WhatsApp number, each with their own
secure dashboard to:

- Send **bill/payment reminders** to their customers
- Deliver **invoices** (PDF) over WhatsApp
- **Receive documents** customers send in, organized per client

Built to onboard many clients and grow feature-by-feature.

## Stack
- **Cloudflare Worker** — the shared WhatsApp engine (Meta Cloud API webhook + sender), multi-tenant.
- **Supabase** — Postgres database (Row-Level Security per client), Auth (client logins), Storage (documents).
- **Dashboard** — per-client view behind a login, plus a Sangam admin area to enroll clients.

## Status
Foundation / Phase 1 in progress.

## Structure (planned)
```
/worker       Cloudflare Worker: WhatsApp webhook + send API (multi-tenant)
/supabase     Database schema + migrations (multi-tenant, RLS)
/dashboard    Per-client dashboard + Sangam admin (frontend)
```
