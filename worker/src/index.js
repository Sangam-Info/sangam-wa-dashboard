// Sangam WhatsApp Desk — multi-tenant Cloudflare Worker (the WhatsApp engine).
//
// One shared webhook for ALL enrolled clients. Meta tags every incoming event with the
// receiving number's phone_number_id, so the Worker looks up which org (client) that number
// belongs to and stores the message against that org. Sending uses each org's own token.
//
// Env (set as Worker vars/secrets):
//   VERIFY_TOKEN          - webhook verify token you set in Meta
//   SUPABASE_URL          - https://<project>.supabase.co
//   SUPABASE_SERVICE_KEY  - Supabase service-role key (backend only; bypasses RLS)

const GRAPH = 'https://graph.facebook.com/v21.0';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // ---- Meta webhook verification ----
      if (path === '/webhook' && request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge');
        if (mode === 'subscribe' && token === env.VERIFY_TOKEN) {
          return new Response(challenge, { status: 200 });
        }
        return new Response('Forbidden', { status: 403 });
      }

      // ---- Incoming WhatsApp messages (any client's number) ----
      if (path === '/webhook' && request.method === 'POST') {
        const body = await request.json();
        await handleIncoming(body, env);
        return new Response('OK', { status: 200 }); // ack fast
      }

      // ---- Health check ----
      if (path === '/' || path === '/health') {
        return new Response('Sangam WhatsApp Desk engine — OK', { status: 200 });
      }

      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.log('Worker error:', e);
      return new Response('OK', { status: 200 }); // never make Meta retry on our bug
    }
  },
};

async function handleIncoming(body, env) {
  const value = body?.entry?.[0]?.changes?.[0]?.value;
  const msg = value?.messages?.[0];
  if (!msg) return;

  // Which client does this number belong to?
  const phoneNumberId = value?.metadata?.phone_number_id;
  const org = await findOrgByPhoneNumberId(phoneNumberId, env);
  if (!org) {
    console.log('No org for phone_number_id', phoneNumberId);
    return;
  }

  const from = msg.from;

  if (['image', 'document', 'audio', 'video'].includes(msg.type)) {
    const media = msg[msg.type];
    await insertDocument(env, {
      org_id: org.id,
      from_phone: from,
      type: msg.type,
      media_id: media.id,
      filename: media.filename || null,
      mime: media.mime_type || null,
    });
    console.log(`Document stored for org ${org.id} from ${from} (${msg.type})`);
  } else if (msg.type === 'text') {
    console.log(`Text for org ${org.id} from ${from}: ${msg.text.body}`);
  }
}

// ---------- Supabase REST helpers (service role) ----------

function sb(env, pathAndQuery, init = {}) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

async function findOrgByPhoneNumberId(phoneNumberId, env) {
  if (!phoneNumberId) return null;
  const res = await sb(
    env,
    `orgs?phone_number_id=eq.${encodeURIComponent(phoneNumberId)}&select=id,name,wa_token&limit=1`
  );
  const rows = await res.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function insertDocument(env, doc) {
  await sb(env, 'documents', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify(doc),
  });
}

// ---------- Outbound send (used by the dashboard API, added in the next phase) ----------
// Exposed as a helper now; dashboard-triggered, auth-checked endpoints come with the UI phase.
export async function sendWhatsApp(org, payload) {
  const body = { messaging_product: 'whatsapp', ...payload };
  const res = await fetch(`${GRAPH}/${org.phone_number_id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${org.wa_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}
