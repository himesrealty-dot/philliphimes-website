/**
 * lead.js — Netlify Serverless Function
 * philliphimes.com — lead capture
 *
 * The single capture point for every website lead form. Forms post here
 * (same-origin /lead → this function via netlify.toml rewrite); the function
 * verifies spam protection and forwards the clean lead to a GoHighLevel
 * Inbound Webhook. GHL creates/updates the contact and runs Phil's existing
 * speed-to-lead workflow (instant text + call reminders).
 *
 * This replaces the website's dependency on the Agentic OS /lead backend.
 * It does NO outbound messaging — that is GHL's job now. Standard fields are
 * forwarded as top-level keys (full_name/first_name/last_name/email/phone/
 * consent/source/tags/message), per Lead Intake Contract v1.3.1. The function
 * also derives `side` (buyer/seller/both), `intent` (= source) and `tags_csv`
 * (the tags as a comma-separated string) as plain top-level values GHL can map
 * directly — it can't address the `tags` array. Custom-field inputs named
 * `contact.<key>` are nested under a real `contact` object so GHL can address
 * them as {{inboundWebhookRequest.contact.<key>}} (see cleanPayload).
 *
 * ── REQUIRED ENV VARS (Netlify → Site settings → Environment variables) ──
 *
 *   GHL_LEAD_WEBHOOK_URL   The GoHighLevel workflow "Inbound Webhook" trigger
 *                          URL. Clean leads are POSTed here as JSON. If unset,
 *                          the function fails safe (503) and logs — it never
 *                          crashes, and the browser falls back to its mailto
 *                          path so a lead is never lost.
 *
 * ── OPTIONAL ──
 *
 *   TURNSTILE_SECRET       Cloudflare Turnstile secret key. When set AND a form
 *                          sends a Turnstile token, the token is verified
 *                          server-side and failing tokens are dropped silently.
 *                          NOTE: as of this writing no form yet renders a
 *                          Turnstile widget, so no token is sent — the function
 *                          fails OPEN (honeypot only) so real leads are never
 *                          lost while the widget is being wired. Wiring the
 *                          client widget is a follow-up (see the PR).
 *
 * Spam protection active today: the hidden `company` / `bot-field` honeypot
 * (same convention the forms already use), enforced both client-side and here.
 */

'use strict';

const GHL_WEBHOOK_URL = process.env.GHL_LEAD_WEBHOOK_URL || '';
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// Honeypot decoy field names (a human never fills these; a bot fills everything).
const HONEYPOT_FIELDS = ['company', 'bot-field'];
// Turnstile token field names a form might use (Cloudflare's widget default
// is `cf-turnstile-response`).
const TURNSTILE_FIELDS = ['cf-turnstile-response', 'turnstile_token', 'turnstileToken'];

const ALLOWED_ORIGINS = [
  'https://philliphimes.com',
  'https://www.philliphimes.com',
  'http://localhost:8888', // Netlify dev
  'http://localhost:3000'
];

// ── HELPERS ──────────────────────────────────────────────────────────────────

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function respond(statusCode, body, origin) {
  return { statusCode, headers: corsHeaders(origin), body: JSON.stringify(body) };
}

// Accept JSON or form-encoded bodies (mirrors how the old /lead accepted both).
function parseBody(event) {
  const raw = event.body || '';
  const ctype = (event.headers['content-type'] || event.headers['Content-Type'] || '').toLowerCase();
  if (ctype.indexOf('application/x-www-form-urlencoded') === 0) {
    const out = {};
    new URLSearchParams(raw).forEach((v, k) => { out[k] = v; });
    return out;
  }
  // default: JSON
  return JSON.parse(raw || '{}');
}

function isHoneypotTripped(data) {
  return HONEYPOT_FIELDS.some(f => String(data[f] == null ? '' : data[f]).trim() !== '');
}

function extractTurnstileToken(data) {
  for (const f of TURNSTILE_FIELDS) {
    const v = String(data[f] == null ? '' : data[f]).trim();
    if (v) return v;
  }
  return '';
}

// Verify a Turnstile token with Cloudflare. Returns true/false. On a network
// error we fail OPEN (return true) so an outage at Cloudflare can't black-hole
// every lead — the honeypot is still the baseline guard.
async function verifyTurnstile(token, remoteip) {
  try {
    const form = new URLSearchParams();
    form.set('secret', TURNSTILE_SECRET);
    form.set('response', token);
    if (remoteip) form.set('remoteip', remoteip);
    const r = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const out = await r.json();
    return !!out.success;
  } catch (err) {
    console.error('[lead] Turnstile verify error (failing open):', err.message);
    return true;
  }
}

// Build the forwarded payload: everything the form sent, minus the spam-guard
// fields (honeypot + Turnstile token), which GHL has no use for.
//
// Custom fields arrive as flat inputs named `contact.<key>` (Lead Intake
// Contract convention). A flat key with a literal dot in its name is NOT
// addressable from a GHL Inbound Webhook action — GHL resolves references by
// dot-path (`{{inboundWebhookRequest.contact.lead_property_city}}`), so it
// treats `contact` as a nested object and never finds a flat dotted key. So we
// nest every `contact.<key>` under a real `contact` object (prefix stripped);
// then `{{inboundWebhookRequest.contact.<key>}}` resolves. The flat dotted keys
// are dropped (nothing consumes them now that the Agentic OS /lead is bypassed,
// and they can't be mapped anyway). Standard top-level fields are untouched.
function cleanPayload(data) {
  const out = {};
  const contact = {};
  const drop = new Set([...HONEYPOT_FIELDS, ...TURNSTILE_FIELDS]);
  Object.keys(data).forEach(k => {
    if (drop.has(k)) return;
    if (k.indexOf('contact.') === 0) {
      const key = k.slice('contact.'.length);
      if (key) contact[key] = data[k];
      return;
    }
    out[k] = data[k];
  });
  // Expose side + intent + a comma-joined tag string as plain top-level values
  // so GHL's Inbound Webhook can map them directly: GHL can't address an array,
  // and the side (buyer/seller/both) otherwise lives only inside the tags array.
  //   - intent: what the lead wants (= source, per contract)
  //   - side:   who they are (buyer/seller/both)
  //   - tags_csv: "buyer, showing-request, src:..." — drop straight into GHL's
  //     Tags field and it splits into individual tags
  // The original `tags` array is kept as-is for back-compat / future use.
  const SIDES = new Set(['buyer', 'seller', 'both']);
  if (Array.isArray(out.tags)) {
    const side = out.tags.map(String).find(t => SIDES.has(t.trim().toLowerCase()));
    if (side) out.side = side;
    out.tags_csv = out.tags.map(String).join(', ');
  } else if (typeof out.tags === 'string' && out.tags.trim()) {
    out.tags_csv = out.tags.trim();
    const side = out.tags.split(',').map(s => s.trim()).find(t => SIDES.has(t.toLowerCase()));
    if (side) out.side = side;
  }
  if (out.source && out.intent == null) out.intent = out.source;

  if (Object.keys(contact).length) out.contact = contact;
  return out;
}

// ── HANDLER ──────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  const origin = event.headers['origin'] || event.headers['Origin'] || '';

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: corsHeaders(origin), body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return respond(405, { error: 'method_not_allowed' }, origin);
  }

  let data;
  try {
    data = parseBody(event);
  } catch {
    return respond(400, { error: 'invalid_body' }, origin);
  }

  // ── Honeypot: silently accept (look successful) but drop. ──────────────────
  if (isHoneypotTripped(data)) {
    return respond(200, { ok: true }, origin);
  }

  // ── Turnstile: verify only when a secret is configured AND a token arrived.
  //    When the secret is set but no token is present (no widget wired yet) we
  //    fail OPEN so legitimate leads are never lost. A bad token is dropped
  //    silently, exactly like a honeypot hit.
  if (TURNSTILE_SECRET) {
    const token = extractTurnstileToken(data);
    if (token) {
      const remoteip = event.headers['x-nf-client-connection-ip']
        || event.headers['x-forwarded-for']
        || '';
      const ok = await verifyTurnstile(token, String(remoteip).split(',')[0].trim());
      if (!ok) {
        console.warn('[lead] Turnstile token rejected — dropping as spam.');
        return respond(200, { ok: true }, origin);
      }
    } else {
      console.warn('[lead] TURNSTILE_SECRET set but no token on submission — allowing (widget not wired yet).');
    }
  }

  // ── Require a contact, same as the old contract (email OR phone). ──────────
  const email = String(data.email || '').trim();
  const phone = String(data.phone || '').trim();
  if (!email && !phone) {
    return respond(400, { error: 'missing_contact' }, origin);
  }

  // ── Forward to GHL. ────────────────────────────────────────────────────────
  if (!GHL_WEBHOOK_URL) {
    // Fail safe: don't crash, don't 500. The browser's catch() falls back to a
    // mailto so the lead still reaches Phil, and this logs loudly for setup.
    console.error('[lead] GHL_LEAD_WEBHOOK_URL is not set — cannot forward lead. '
      + 'Set it in Netlify env. Lead was NOT captured to GHL.');
    return respond(503, { error: 'unavailable' }, origin);
  }

  const payload = cleanPayload(data);

  try {
    const r = await fetch(GHL_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!r.ok) {
      // Log status only — never the lead's PII.
      console.error('[lead] GHL webhook returned ' + r.status);
      return respond(502, { error: 'capture_failed' }, origin);
    }
  } catch (err) {
    console.error('[lead] GHL webhook request failed:', err.message);
    return respond(502, { error: 'capture_failed' }, origin);
  }

  // Minimal, non-PII debug breadcrumb.
  console.log('[lead] forwarded to GHL — source=' + (payload.source || 'n/a'));
  return respond(200, { ok: true }, origin);
};
