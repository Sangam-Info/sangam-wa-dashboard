// Sangam WhatsApp Desk — multi-tenant Cloudflare Worker (the WhatsApp engine + API + static host).
//
// One deployment does three jobs:
//   1. /webhook        — receives WhatsApp events for EVERY enrolled client (routed by phone_number_id)
//   2. /api/*          — authenticated actions from the dashboard (send, broadcast, file access)
//   3. everything else — serves the dashboard SPA from the bundled assets (same origin as the API)
//   + a cron trigger runs the automations (auto-reminders / auto-follow-ups).
//
// Env (wrangler.toml [vars] + secrets):
//   VERIFY_TOKEN          - webhook verify token set in Meta                      (var)
//   SUPABASE_URL          - https://<project>.supabase.co                         (var)
//   SUPABASE_ANON_KEY     - publishable/anon key (used to validate user tokens)   (var, safe)
//   SUPABASE_SERVICE_KEY  - service-role key, bypasses RLS — trusted backend      (secret)
//   WHATSAPP_TOKEN        - fallback WhatsApp token (Sangam's number) when an org has no own token (secret)

const GRAPH = 'https://graph.facebook.com/v21.0';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // ---- Meta webhook verification ----
      if (path === '/webhook' && request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge');
        if (mode === 'subscribe' && token === env.VERIFY_TOKEN) return new Response(challenge, { status: 200 });
        return new Response('Forbidden', { status: 403 });
      }

      // ---- Incoming WhatsApp events ----
      if (path === '/webhook' && request.method === 'POST') {
        const body = await request.json();
        ctx.waitUntil(handleIncoming(body, env).catch((e) => console.log('incoming err', e)));
        return new Response('OK', { status: 200 }); // ack fast so Meta doesn't retry
      }

      // ---- Authenticated API ----
      if (path.startsWith('/api/')) return withCors(await handleApi(path, request, env));

      if (path === '/health') return new Response('ok', { status: 200 });

      // ---- Static dashboard (same origin as the API, so the app calls /api/* with no CORS) ----
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.log('Worker error:', e);
      if (path === '/webhook') return new Response('OK', { status: 200 });
      return withCors(json({ error: 'server_error' }, 500));
    }
  },

  // ---- Cron: run automations (configure schedule in wrangler.toml) ----
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAutomations(env).catch((e) => console.log('automations err', e)));
  },
};

/* ============================ Incoming ============================ */

async function handleIncoming(body, env) {
  const value = body?.entry?.[0]?.changes?.[0]?.value;
  if (!value) return;
  const phoneNumberId = value?.metadata?.phone_number_id;
  const org = await orgByPhoneNumberId(phoneNumberId, env);
  if (!org) return console.log('No org for phone_number_id', phoneNumberId);

  // delivery/read receipts for messages we sent
  for (const st of value.statuses || []) {
    if (st.id) await sb(env, `messages?wamid=eq.${st.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: st.status }) });
  }

  for (const msg of value.messages || []) {
    const from = msg.from;
    const contact = await findContact(env, org.id, from);
    const base = { org_id: org.id, contact_id: contact?.id || null, wa_phone: from, direction: 'in', wamid: msg.id };

    if (['image', 'document', 'audio', 'video'].includes(msg.type)) {
      const media = msg[msg.type] || {};
      const stored = await storeMedia(env, org, media.id, media.filename, media.mime_type).catch((e) => (console.log('media err', e), null));
      await insert(env, 'documents', {
        org_id: org.id, from_phone: from, type: msg.type, media_id: media.id,
        filename: media.filename || null, mime: media.mime_type || null, storage_path: stored,
      });
      await insert(env, 'messages', { ...base, type: msg.type, media_id: media.id, body: media.filename || msg.type });
    } else if (msg.type === 'text') {
      await insert(env, 'messages', { ...base, type: 'text', body: msg.text?.body || '' });
    }
  }
}

// Download a media file from WhatsApp and put it in the private Supabase Storage bucket.
async function storeMedia(env, org, mediaId, filename, mime) {
  if (!mediaId) return null;
  const token = org.wa_token || env.WHATSAPP_TOKEN;
  const metaRes = await fetch(`${GRAPH}/${mediaId}`, { headers: { Authorization: `Bearer ${token}` } });
  const meta = await metaRes.json();
  if (!meta.url) return null;
  const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` } });
  const bytes = await fileRes.arrayBuffer();
  const ext = (filename && filename.includes('.') ? filename.split('.').pop() : (mime || '').split('/')[1] || 'bin').slice(0, 8);
  const objectPath = `${org.id}/${mediaId}.${ext}`;
  await fetch(`${env.SUPABASE_URL}/storage/v1/object/documents/${objectPath}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': mime || 'application/octet-stream', 'x-upsert': 'true' },
    body: bytes,
  });
  return objectPath;
}

/* ============================ API ============================ */

async function handleApi(path, request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

  const auth = await authContext(request, env);
  if (!auth) return json({ error: 'unauthorized' }, 401);
  const org = await orgById(env, auth.org_id);
  if (!org && !auth.is_admin) return json({ error: 'no_org' }, 403);

  // GET /api/file/:documentId  -> redirect to a short-lived signed URL
  if (path.startsWith('/api/file/') && request.method === 'GET') {
    const id = path.split('/').pop();
    const [doc] = await get(env, `documents?id=eq.${id}&select=org_id,storage_path&limit=1`);
    if (!doc || !doc.storage_path) return json({ error: 'not_found' }, 404);
    if (doc.org_id !== auth.org_id && !auth.is_admin) return json({ error: 'forbidden' }, 403);
    const signed = await signUrl(env, doc.storage_path);
    return signed ? Response.redirect(signed, 302) : json({ error: 'sign_failed' }, 500);
  }

  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const payload = await request.json().catch(() => ({}));

  if (path === '/api/send-reminder' || path === '/api/send-invoice') {
    const to = await resolvePhone(env, auth.org_id, payload);
    if (!to) return json({ error: 'no_recipient' }, 400);
    const text = payload.text || (path.endsWith('invoice')
      ? `Hello, please find your invoice${payload.amount ? ` for ₹${payload.amount}` : ''}.`
      : `Gentle reminder about your pending payment${payload.amount ? ` of ₹${payload.amount}` : ''}.`);
    const waPayload = payload.link
      ? { type: 'document', document: { link: payload.link, filename: payload.filename || 'invoice.pdf', caption: text } }
      : { type: 'text', text: { body: text } };
    const r = await sendAndLog(env, org, to, waPayload, text);
    return json(r);
  }

  if (path === '/api/broadcast') {
    const contacts = await audienceContacts(env, auth.org_id, payload.audience, payload.phones);
    const [bc] = await insert(env, 'broadcasts', { org_id: auth.org_id, name: payload.name || 'Broadcast', audience: payload.audience || 'all', body: payload.body || '', total: contacts.length, status: 'sending' }, true);
    let sent = 0;
    for (const c of contacts) {
      const text = (payload.body || '').replace(/\{name\}/g, c.name || '');
      const res = await sendAndLog(env, org, c.phone, { type: 'text', text: { body: text } }, text, c.id);
      if (!res.error) sent++;
    }
    if (bc) await sb(env, `broadcasts?id=eq.${bc.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ sent, status: 'sent' }) });
    return json({ ok: true, sent, total: contacts.length });
  }

  if (path === '/api/enroll' && auth.is_admin) {
    const [row] = await insert(env, 'orgs', { name: payload.name, phone_number_id: payload.phone_number_id || null, plan: payload.plan || 'trial' }, true);
    return json({ ok: true, org: row });
  }

  return json({ error: 'unknown_endpoint' }, 404);
}

// Validate the caller's Supabase access token and resolve their org + role.
async function authContext(request, env) {
  const h = request.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const user = await res.json();
  if (!user?.id) return null;
  const [profile] = await get(env, `profiles?id=eq.${user.id}&select=org_id,role&limit=1`);
  return { user_id: user.id, org_id: profile?.org_id || null, is_admin: profile?.role === 'admin' };
}

async function resolvePhone(env, orgId, payload) {
  if (payload.phone) return String(payload.phone).replace(/\D/g, '');
  if (payload.contact_id) {
    const [c] = await get(env, `contacts?id=eq.${payload.contact_id}&org_id=eq.${orgId}&select=phone&limit=1`);
    return c ? c.phone.replace(/\D/g, '') : null;
  }
  return null;
}

async function audienceContacts(env, orgId, audience, phones) {
  if (audience === 'custom' && Array.isArray(phones)) return phones.map((p) => ({ phone: String(p).replace(/\D/g, ''), name: '' }));
  return await get(env, `contacts?org_id=eq.${orgId}&select=id,name,phone`);
}

/* ============================ Outbound send ============================ */

async function sendMessage(org, to, payload, env) {
  const token = org?.wa_token || env.WHATSAPP_TOKEN;
  const res = await fetch(`${GRAPH}/${org.phone_number_id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: String(to).replace(/\D/g, ''), ...payload }),
  });
  return res.json();
}

async function sendAndLog(env, org, to, payload, bodyText, contactId) {
  const res = await sendMessage(org, to, payload, env);
  const wamid = res?.messages?.[0]?.id || null;
  const error = res?.error ? res.error.message || 'send_failed' : null;
  await insert(env, 'messages', {
    org_id: org.id, contact_id: contactId || null, wa_phone: String(to).replace(/\D/g, ''),
    direction: 'out', type: payload.type, body: bodyText, wamid, status: error ? 'failed' : 'sent',
  });
  return error ? { error } : { ok: true, wamid };
}

/* ============================ Automations (cron) ============================ */

async function runAutomations(env) {
  const autos = await get(env, `automations?enabled=eq.true&select=*,orgs(id,name,phone_number_id,wa_token)`);
  const today = new Date();
  for (const a of autos) {
    const org = a.orgs;
    if (!org?.phone_number_id) continue;
    const anchor = new Date(today);

    if (a.kind === 'due_reminder' || a.kind === 'overdue_followup') {
      const days = a.offset_days || 0;
      anchor.setDate(today.getDate() + (a.kind === 'due_reminder' ? days : -days));
      const d = anchor.toISOString().slice(0, 10);
      const op = a.kind === 'due_reminder' ? `due_date=eq.${d}&status=in.(sent,overdue)` : `due_date=eq.${d}&status=neq.paid`;
      const invoices = await get(env, `invoices?org_id=eq.${org.id}&${op}&select=id,amount,contacts(id,name,phone)`);
      for (const inv of invoices) {
        const c = inv.contacts;
        if (!c?.phone) continue;
        const dupe = await get(env, `reminders?invoice_id=eq.${inv.id}&kind=eq.${a.kind}&select=id&limit=1`);
        if (dupe.length) continue;
        const text = (a.template || `Reminder: your payment${inv.amount ? ` of ₹${inv.amount}` : ''} is due.`).replace(/\{name\}/g, c.name || '');
        await sendAndLog(env, org, c.phone, { type: 'text', text: { body: text } }, text, c.id);
        await insert(env, 'reminders', { org_id: org.id, contact_id: c.id, invoice_id: inv.id, kind: a.kind, status: 'sent', sent_at: new Date().toISOString() });
      }
    }
    await sb(env, `automations?id=eq.${a.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_run: new Date().toISOString() }) });
  }
}

/* ============================ Supabase helpers (service role) ============================ */

function sb(env, pathAndQuery, init = {}) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    ...init,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}
async function get(env, pathAndQuery) {
  const r = await sb(env, pathAndQuery);
  const j = await r.json().catch(() => []);
  return Array.isArray(j) ? j : [];
}
async function insert(env, table, row, returning = false) {
  const r = await sb(env, table, { method: 'POST', headers: { Prefer: returning ? 'return=representation' : 'return=minimal' }, body: JSON.stringify(row) });
  if (!returning) return [];
  return await r.json().catch(() => []);
}
async function orgById(env, id) {
  if (!id) return null;
  const [o] = await get(env, `orgs?id=eq.${id}&select=id,name,phone_number_id,wa_token&limit=1`);
  return o || null;
}
async function orgByPhoneNumberId(pid, env) {
  if (!pid) return null;
  const [o] = await get(env, `orgs?phone_number_id=eq.${encodeURIComponent(pid)}&select=id,name,phone_number_id,wa_token&limit=1`);
  return o || null;
}
async function findContact(env, orgId, phone) {
  const [c] = await get(env, `contacts?org_id=eq.${orgId}&phone=eq.${encodeURIComponent(phone)}&select=id&limit=1`);
  return c || null;
}
async function signUrl(env, storagePath) {
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/sign/documents/${storagePath}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: 300 }),
  });
  const j = await r.json().catch(() => ({}));
  return j.signedURL ? `${env.SUPABASE_URL}/storage/v1${j.signedURL}` : null;
}

/* ============================ misc ============================ */

function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }); }
function withCors(res) {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Headers', 'authorization, content-type');
  h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  return new Response(res.body, { status: res.status, headers: h });
}
