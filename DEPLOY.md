# Sangam WhatsApp Desk — Go-live steps

The Worker serves **both** the API and the dashboard, so one deploy ships the whole app.
You only need to do steps 2–3 in your **own browser/terminal** (where your Google login works).

---

## 1. Apply the database migration  (Supabase SQL editor)
Open the project → SQL editor → run, in order:
- `supabase/schema.sql`  *(already applied)*
- `supabase/02_messaging.sql`  *(new: messages, broadcasts, campaigns, automations)*

## 2. Deploy the Worker  (your Mac terminal)
```bash
git clone https://github.com/Sangam-Info/sangam-wa-dashboard
cd sangam-wa-dashboard/worker
npm install
npx wrangler login                              # opens your browser — sign in
npx wrangler secret put SUPABASE_SERVICE_KEY    # paste the Supabase "secret" key
npx wrangler secret put WHATSAPP_TOKEN          # paste the WhatsApp access token
npx wrangler deploy
```
Wrangler prints your live URL, e.g. `https://sangam-wa-desk.<account>.workers.dev`
- Open that URL → the dashboard login loads.
- `.../webhook` is the webhook endpoint.
- The daily automations cron is already scheduled (09:00 IST).

Where to get the keys:
- **SUPABASE_SERVICE_KEY** — Supabase → Project Settings → API Keys → *Secret keys* → reveal/copy.
- **WHATSAPP_TOKEN** — Meta → your WhatsApp app → API setup → temporary/permanent token.

## 3. Point Meta at the Worker  (Meta dashboard)
WhatsApp → Configuration → Edit webhook:
- **Callback URL:** `https://<your-worker-url>/webhook`
- **Verify token:** `sangam_verify_123`
- Subscribe to the **messages** field.

## 4. First login + first client
1. Open the dashboard URL → **Request access** (sign up) with your email.
2. In Supabase (SQL editor), make yourself admin:
   ```sql
   update profiles set role='admin' where id = (select id from auth.users where email='you@email.com');
   ```
3. Sign in → **Enrolled clients** → enroll a client business (name + its `phone_number_id`).
4. Add that client's login: have them sign up, then
   ```sql
   update profiles set org_id='<org-uuid>' where id=(select id from auth.users where email='client@email.com');
   ```

## 5. Client-owned WhatsApp numbers (later, in parallel)
To let each client connect **their own** WhatsApp number (not Sangam's), submit the Meta app for
**App Review** (whatsapp_business_messaging + management). This is the long pole — start early.
Until approved, run clients on Sangam's number (leave `orgs.wa_token` empty → the Worker uses `WHATSAPP_TOKEN`).

---

### How it fits together
- **Dashboard (`/dashboard`)** → static app served by the Worker; talks to `/api/*` same-origin.
- **Worker (`/worker`)** → `/webhook` (receive), `/api/send-reminder|send-invoice|broadcast|file`, cron automations.
- **Supabase** → Postgres (RLS per client) + Auth + private `documents` storage bucket.
- Secrets live **only** as Worker secrets — never in the repo.
