// Two jobs, and only requests matching "run_worker_first" in wrangler.jsonc reach this code;
// everything else on the site is served straight from the assets as before.
//
// 1. /assets/*.mp4: serves video files with byte-range support so viewers can skip around in the VSL.
//    Cloudflare's static assets always send the whole file, which stops seeking.
//
// 2. /api/cal-booking: Cal.com calls this when someone books. It checks the call really came from
//    Cal.com, then reports the booking to Meta as a Lead and a Schedule through the Conversions API.
//    This does not rely on the visitor's browser, so ad blockers and Safari's tracking protection
//    cannot stop it. The page passes the visitor's Meta click ID into the booking, so the Lead is
//    credited to the ad they came from, and both copies of the event share one ID so Meta counts it once.
//    Needs two secrets in Cloudflare (Workers > aoa-landing-page > Settings > Variables and Secrets):
//      META_CAPI_TOKEN     Conversions API access token from Events Manager
//      CAL_WEBHOOK_SECRET  the same secret typed into the Cal.com webhook
//    Open https://aoarealestate.com/api/cal-booking in a browser to check both are set.

const META_PIXEL_ID = "1669203941366256";
const META_EVENTS_URL = "https://graph.facebook.com/v26.0/" + META_PIXEL_ID + "/events";
const SITE_URL = "https://aoarealestate.com/";

const enc = new TextEncoder();
const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));

async function hmacHex(secret, bytes) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, bytes));
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Meta wants phone numbers as digits with the country code. Singapore numbers typed without it get 65.
function phoneDigits(value) {
  let d = String(value || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 8 && /^[3689]/.test(d)) d = "65" + d;
  return d.length >= 8 && d.length <= 15 ? d : "";
}

const cleanName = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// Hashed contact details from the booking, which Meta uses to match the booking to a Facebook or Instagram account.
async function userDataFromBooking(p) {
  const att = (p.attendees || [])[0] || {};
  const r = p.responses || {};
  const val = (x) => (x && typeof x === "object" && "value" in x ? x.value : x);
  const emails = new Set();
  const phones = new Set();
  const addPhone = (v) => { const d = phoneDigits(v); if (d) phones.add(d); };
  const addEmail = (v) => {
    const e = String(v || "").trim().toLowerCase();
    const sms = e.match(/^\+?(\d{8,15})@sms\.cal\.com$/); // Cal.com's stand-in address when someone books with a phone number
    if (sms) return addPhone(sms[1]);
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) emails.add(e);
  };
  addEmail(att.email);
  addEmail(val(r.email));
  addPhone(att.phoneNumber);
  addPhone(val(r.attendeePhoneNumber));
  for (const [key, field] of Object.entries(r)) {
    const label = (field && typeof field === "object" && field.label) || "";
    const v = val(field);
    if (typeof v === "string" && /phone|mobile|whatsapp/i.test(key + " " + label)) addPhone(v);
  }
  let name = att.name || val(r.name) || "";
  if (name && typeof name === "object") name = [name.firstName, name.lastName].filter(Boolean).join(" ");
  const words = String(name).trim().split(/\s+/).map(cleanName).filter(Boolean);

  const ud = {};
  if (emails.size) ud.em = await Promise.all([...emails].map(sha256));
  if (phones.size) ud.ph = await Promise.all([...phones].map(sha256));
  if (words.length) ud.fn = [await sha256(words[0])];
  if (words.length > 1) ud.ln = [await sha256(words[words.length - 1])];
  ud.country = [await sha256("sg")];
  return ud;
}

// Checks the Meta token without sending any event: an empty batch is refused either way, but a bad
// token is refused with error code 190 (or 102, or 10/200 for a token without permission for this
// dataset), while a good one gets a complaint about the empty batch instead (code 100).
async function checkMetaToken(token) {
  const res = await fetch(META_EVENTS_URL + "?access_token=" + encodeURIComponent(token), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: [] }),
  });
  let err = {};
  try { err = (await res.json()).error || {}; } catch (e) {}
  const tokenOk = res.ok || (err.code != null && ![190, 102, 10, 200].includes(err.code));
  return { tokenOk, status: res.status, code: err.code || null, message: err.message || null };
}

async function handleCalBooking(request, env) {
  const token = String(env.META_CAPI_TOKEN || "").trim(); // ignore stray spaces or line breaks from pasting
  const ready = Boolean(token && env.CAL_WEBHOOK_SECRET);
  if (request.method === "GET") {
    const out = { ok: true, ready };
    if (ready && new URL(request.url).searchParams.get("check") === "meta") out.meta = await checkMetaToken(token);
    return Response.json(out);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!ready) {
    console.log("cal-booking not ready: a secret is missing");
    return Response.json({ ok: false, error: "META_CAPI_TOKEN or CAL_WEBHOOK_SECRET is not set" }, { status: 503 });
  }

  const raw = await request.arrayBuffer();
  const given = (request.headers.get("x-cal-signature-256") || "").trim().toLowerCase();
  if (!sameText(given, await hmacHex(env.CAL_WEBHOOK_SECRET, raw))) {
    console.log("cal-booking bad signature");
    return Response.json({ ok: false, error: "bad signature" }, { status: 401 });
  }

  let body;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch (e) {
    return Response.json({ ok: false, error: "not JSON" }, { status: 400 });
  }
  const trigger = body.triggerEvent;
  console.log("cal-booking received", trigger, (body.payload && body.payload.uid) || "");
  if (trigger === "PING") {
    // Cal.com's "Ping test" button: also confirms Meta accepts the token, so a bad token shows as a failed ping.
    const meta = await checkMetaToken(token);
    return Response.json({ ok: meta.tokenOk, ping: true, meta }, { status: meta.tokenOk ? 200 : 502 });
  }
  if (trigger !== "BOOKING_CREATED" && trigger !== "BOOKING_REQUESTED") return Response.json({ ok: true, ignored: trigger || null });

  const p = body.payload || {};
  const m = p.metadata || {};
  const str = (v, max) => (typeof v === "string" && v.length <= max ? v : "");
  const fbc = /^fb\.\d\.\d+\.\S+$/.test(str(m.fbc, 500)) ? m.fbc : "";
  const fbp = /^fb\.\d\.\d+\.\d+$/.test(str(m.fbp, 100)) ? m.fbp : "";
  const ua = str(m.ua, 500);
  const page = /^https:\/\/(www\.)?aoarealestate\.com\//.test(str(m.page, 300)) ? m.page : SITE_URL;
  const eventId = /^[\w.-]{6,80}$/.test(str(m.eid, 80)) ? m.eid : "cal." + (p.uid || Date.now());

  const now = Math.floor(Date.now() / 1000);
  let when = Math.floor(Date.parse(body.createdAt) / 1000);
  if (!(when <= now && when > now - 6 * 86400)) when = now;

  const userData = await userDataFromBooking(p);
  if (fbc) userData.fbc = fbc;
  if (fbp) userData.fbp = fbp;
  if (ua) userData.client_user_agent = ua;

  const base = {
    event_time: when,
    event_id: eventId,
    // Meta needs the visitor's browser details for a "website" event; a booking made straight on
    // Cal.com without passing through the site doesn't carry them, so it is sent as "other".
    action_source: ua ? "website" : "other",
    event_source_url: page,
    user_data: userData,
    custom_data: { content_name: p.type || "aoa-consultation" },
  };
  const data = [{ ...base, event_name: "Lead" }, { ...base, event_name: "Schedule" }];

  const res = await fetch(META_EVENTS_URL + "?access_token=" + encodeURIComponent(token), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }),
  });
  const text = await res.text();
  let meta;
  try { meta = JSON.parse(text); } catch (e) { meta = text.slice(0, 500); }
  console.log("cal-booking", JSON.stringify({ booking: p.uid, eventId, status: res.status, meta }));
  return Response.json({ ok: res.ok, eventId, meta }, { status: res.ok ? 200 : 502 });
}

// Size of each video, matched to its ETag so a replaced file is never sliced with a stale size.
// When you replace a video, update its entry or delete it (an unknown file still works, just slower).
// The ETag is the first 32 hex characters of blake3(base64(file bytes) + extension), as Wrangler computes it.
const KNOWN_SIZES = {
  "/assets/vsl-2.mp4": { size: 21582926, etag: '"6b1f3b29d6a837079241e442650ec67d"' },
};

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

function sliceBody(body, start, end) {
  const reader = body.getReader();
  let pos = 0;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        const chunkStart = pos;
        pos += value.byteLength;
        if (pos <= start) continue;
        const from = Math.max(start - chunkStart, 0);
        const to = Math.min(end + 1 - chunkStart, value.byteLength);
        if (to > from) controller.enqueue(value.subarray(from, to));
        if (pos > end) { controller.close(); reader.cancel().catch(() => {}); }
        return;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/cal-booking" || path === "/api/cal-booking/") {
      try { return await handleCalBooking(request, env); } catch (e) {
        console.log("cal-booking error", String(e && e.stack || e));
        return Response.json({ ok: false, error: "server error" }, { status: 500 });
      }
    }
    if (path.startsWith("/api/")) return new Response("Not found", { status: 404 });

    const res = await env.ASSETS.fetch(request);
    const isVideo = /\.(mp4|webm|mov)$/i.test(new URL(request.url).pathname);
    if (!isVideo || res.status !== 200) return res;

    const headers = new Headers(res.headers);
    headers.set("Accept-Ranges", "bytes");
    const rangeHeader = request.headers.get("Range");
    if (!rangeHeader || request.method !== "GET") {
      return new Response(res.body, { status: 200, headers });
    }

    // The asset store does not report a length, which a range reply needs.
    // Known videos carry their size here; any other file is measured by reading it.
    let body = res.body;
    const known = KNOWN_SIZES[new URL(request.url).pathname];
    let size = Number(res.headers.get("Content-Length")) || 0;
    const tag = (e) => (e || "").replace(/^W\//, "").replace(/"/g, "");
    if (!size && known && tag(known.etag) === tag(res.headers.get("ETag"))) size = known.size;
    if (!size) {
      const buf = await res.arrayBuffer();
      size = buf.byteLength;
      body = new Response(buf).body;
    }
    const range = parseRange(rangeHeader, size);
    if (range === null) return new Response(body, { status: 200, headers });
    if (range === "invalid") {
      body && body.cancel();
      headers.set("Content-Range", `bytes */${size}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }

    const length = range.end - range.start + 1;
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("Content-Length", String(length));
    let out = sliceBody(body, range.start, range.end);
    if (typeof FixedLengthStream !== "undefined") {
      // Lets Cloudflare send a real Content-Length for the slice.
      const fixed = new FixedLengthStream(length);
      out.pipeTo(fixed.writable).catch(() => {});
      out = fixed.readable;
    }
    return new Response(out, { status: 206, headers });
  },
};
