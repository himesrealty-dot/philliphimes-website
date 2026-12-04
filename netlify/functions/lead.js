/**
 * lead.js — Netlify Serverless Function
 * philliphimes.com — lead capture
 *
 * The single capture point for every website lead form. Forms post here
 * (same-origin /lead → this function via netlify.toml rewrite); the function
 * verifies spam protection, then writes a COMPLETE contact straight into
 * GoHighLevel via its REST API (contacts/upsert). The contact arrives already
 * shaped — name, email, phone, a real `tags` array, `source`, and a note
 * holding every extra form field. A GHL "Contact Tag" trigger (e.g. the
 * `seller` / `buyer` tag) then fires Phil's speed-to-lead workflow.
 *
 * This replaces the website's dependency on the Agentic OS /lead backend, and
 * replaces the earlier Inbound-Webhook path: tagging/parsing no longer happens
 * inside a GHL workflow — the contact is built here, so new funnels just send
 * fields and GHL reacts to tags. It does NO outbound messaging — that is GHL's
 * job. Standard fields (full_name/first_name/last_name/email/phone/consent/
 * source/tags/message) follow Lead Intake Contract v1.3.1. Custom-field inputs
 * named `contact.<key>` are collected and written into a contact NOTE (humanized
 * labels), so any funnel's extra fields are captured with zero GHL setup.
 *
 * ── REQUIRED ENV VARS (Netlify → Site settings → Environment variables) ──
 *
 *   GHL_API_TOKEN     GoHighLevel Private Integration Token (starts "pit-…").
 *                     Create in GHL → Settings → Private Integrations, with
 *                     Contacts read+write scope. Treated as a secret; never
 *                     logged. If unset, the function fails safe (503) and the
 *                     browser falls back to its mailto path so a lead is never
 *                     lost.
 *   GHL_LOCATION_ID   The GHL location (sub-account) id the contact belongs to.
 *                     Also required; same fail-safe behavior if unset.
 *
 * ── OPTIONAL ──
 *
 *   GHL_DETAILS_FIELD_ID  A GHL custom field's ID *or key* (e.g.
 *                     "contact.lead_details") to receive the same detail summary
 *                     that goes into the note (beds, address, extra fields,
 *                     message), via a non-fatal PUT after upsert. Set it so a
 *                     workflow SMS/email can merge the detail via
 *                     {{contact.<fieldKey>}} — notes are NOT mergeable, a custom
 *                     field is. Unset = note only.
 *
 *   TURNSTILE_SECRET  Cloudflare Turnstile secret key. When set AND a form
 *                     sends a Turnstile token, the token is verified server-side
 *                     and failing tokens are dropped silently. No form yet
 *                     renders a Turnstile widget, so the function fails OPEN
 *                     (honeypot only) until the widget is wired (see the PR).
 *
 * Spam protection active today: the hidden `company` / `bot-field` honeypot,
 * enforced both client-side and here.
 */

'use strict';

const GHL_API_TOKEN = process.env.GHL_API_TOKEN || '';
const GHL_LOCATION_ID = process.env.GHL_LOCATION_ID || '';
const GHL_API_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';
// Optional: a GHL custom field (its field ID) to receive the same detail summary
// that goes into the note, so it can be merged into an SMS / email the workflow
// sends (notes are NOT mergeable; a custom field is). Leave unset to skip.
const GHL_DETAILS_FIELD_ID = process.env.GHL_DETAILS_FIELD_ID || '';

const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// Honeypot decoy field names (a human never fills these; a bot fills everything).
const HONEYPOT_FIELDS = ['company', 'bot-field'];
// Turnstile token field names a form might use (Cloudflare's widget default
// is `cf-turnstile-response`).
const TURNSTILE_FIELDS = ['cf-turnstile-response', 'turnstile_token', 'turnstileToken'];

// Core lead keys handled explicitly when building the GHL contact / note. Any
// OTHER top-level key a funnel sends is swept into the note so nothing is lost.
const CORE_FIELDS = new Set([
  'full_name', 'first_name', 'last_name', 'email', 'phone',
  'consent', 'source', 'tags', 'message', 'contact'
]);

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

// Collect the submission, minus spam-guard fields. Custom-field inputs named
// `contact.<key>` are nested under a `contact` object (prefix stripped) so they
// can be written into the note. Standard top-level fields pass through.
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
  if (Object.keys(contact).length) out.contact = contact;
  return out;
}

// Turn "lead_property_address" → "Property Address", "sms_consent" → "Sms Consent".
function humanizeKey(k) {
  return String(k)
    .replace(/^lead_/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim();
}

// Build the GHL contacts/upsert body from the cleaned payload. Only the fields
// GHL understands natively go here; everything else lands in the note.
function buildGhlContact(data) {
  const body = { locationId: GHL_LOCATION_ID };

  const first = String(data.first_name || '').trim();
  const last = String(data.last_name || '').trim();
  const full = String(data.full_name || '').trim();
  if (first) body.firstName = first;
  if (last) body.lastName = last;
  if (!first && !last && full) body.name = full;

  const email = String(data.email || '').trim();
  const phone = String(data.phone || '').trim();
  if (email) body.email = email;
  if (phone) body.phone = phone;

  if (data.source) body.source = String(data.source);

  if (Array.isArray(data.tags) && data.tags.length) {
    body.tags = data.tags.map(String).map(s => s.trim()).filter(Boolean);
  } else if (typeof data.tags === 'string' && data.tags.trim()) {
    body.tags = data.tags.split(',').map(s => s.trim()).filter(Boolean);
  }

  return body;
}

// GHL_DETAILS_FIELD_ID may hold either a custom field's ID (opaque, mixed-case)
// or its key (e.g. "contact.lead_details" / "lead_details"). Detect which so we
// send the right property. The value is sent under fieldValue (official),
// field_value (deprecated) and value (some accounts) for max compatibility.
function detailsCustomField(details) {
  const ref = GHL_DETAILS_FIELD_ID;
  const asKey = /[.]/.test(ref) || /^[a-z0-9_]+$/.test(ref);
  const id = asKey ? { key: ref } : { id: ref };
  return { ...id, fieldValue: details, field_value: details, value: details };
}

// Collect the human-readable detail lines from everything that isn't a core GHL
// field: the `contact.<key>` custom fields, any other extra top-level field a
// funnel sent, and the message (last). Shared by the note and the custom field.
function collectDetailLines(data) {
  const lines = [];

  const extras = (data.contact && typeof data.contact === 'object') ? data.contact : {};
  Object.keys(extras).forEach(k => {
    const v = String(extras[k] == null ? '' : extras[k]).trim();
    if (v) lines.push(humanizeKey(k) + ': ' + v);
  });

  // Any non-core top-level field (future funnels may add their own).
  Object.keys(data).forEach(k => {
    if (CORE_FIELDS.has(k)) return;
    const v = String(data[k] == null ? '' : data[k]).trim();
    if (v) lines.push(humanizeKey(k) + ': ' + v);
  });

  const msg = String(data.message || '').trim();
  if (msg) lines.push('Message: ' + msg);

  return lines;
}

// A single human-readable note: a header plus every detail line. One token
// (`note`) regardless of the form.
function buildNote(data) {
  const lines = collectDetailLines(data);
  if (!lines.length) return '';
  const header = 'Website lead' + (data.source ? ' — ' + data.source : '');
  return header + '\n' + lines.join('\n');
}

// The same detail lines, headerless — for a GHL custom field that a workflow
// SMS/email can merge (e.g. {{contact.lead_details}}).
function buildDetails(data) {
  return collectDetailLines(data).join('\n');
}

function ghlHeaders() {
  return {
    'Authorization': 'Bearer ' + GHL_API_TOKEN,
    'Version': GHL_API_VERSION,
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };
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

  // ── Push to GHL via API. ─────────────────────────────────────────────────
  if (!GHL_API_TOKEN || !GHL_LOCATION_ID) {
    // Fail safe: don't crash, don't 500. The browser's catch() falls back to a
    // mailto so the lead still reaches Phil, and this logs loudly for setup.
    console.error('[lead] GHL_API_TOKEN / GHL_LOCATION_ID not set — cannot push lead. '
      + 'Set them in Netlify env. Lead was NOT captured to GHL.');
    return respond(503, { error: 'unavailable' }, origin);
  }

  const clean = cleanPayload(data);
  const contactBody = buildGhlContact(clean);

  let contactId = '';
  try {
    const r = await fetch(GHL_API_BASE + '/contacts/upsert', {
      method: 'POST',
      headers: ghlHeaders(),
      body: JSON.stringify(contactBody)
    });
    if (!r.ok) {
      // Log status only — never the lead's PII or the token.
      console.error('[lead] GHL upsert returned ' + r.status);
      return respond(502, { error: 'capture_failed' }, origin);
    }
    const out = await r.json().catch(() => ({}));
    contactId = (out && out.contact && out.contact.id) || out.id || '';
  } catch (err) {
    console.error('[lead] GHL upsert request failed:', err.message);
    return respond(502, { error: 'capture_failed' }, origin);
  }

  // ── Write the detail summary into a custom field (non-fatal; contact already
  //    exists). Kept OUT of the upsert so a custom-field format issue can never
  //    break lead capture. Lets a workflow SMS/email merge the detail. ─────────
  if (contactId && GHL_DETAILS_FIELD_ID) {
    const details = buildDetails(clean);
    if (details) {
      try {
        const cr = await fetch(GHL_API_BASE + '/contacts/' + contactId, {
          method: 'PUT',
          headers: ghlHeaders(),
          body: JSON.stringify({ customFields: [detailsCustomField(details)] })
        });
        if (!cr.ok) console.error('[lead] GHL custom-field update returned ' + cr.status);
      } catch (err) {
        console.error('[lead] GHL custom-field update failed:', err.message);
      }
    }
  }

  // ── Attach the extra form fields as a note. Non-fatal: the contact already
  //    exists, so a note failure must not fail the lead. ──────────────────────
  const noteText = buildNote(clean);
  if (contactId && noteText) {
    try {
      const nr = await fetch(GHL_API_BASE + '/contacts/' + contactId + '/notes', {
        method: 'POST',
        headers: ghlHeaders(),
        body: JSON.stringify({ body: noteText })
      });
      if (!nr.ok) console.error('[lead] GHL note returned ' + nr.status);
    } catch (err) {
      console.error('[lead] GHL note request failed:', err.message);
    }
  }

  // Minimal, non-PII breadcrumb.
  console.log('[lead] pushed to GHL — source=' + (clean.source || 'n/a')
    + ' contact=' + (contactId ? 'ok' : 'unknown'));
  return respond(200, { ok: true }, origin);
};
