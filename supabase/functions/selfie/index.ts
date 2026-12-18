// Daily Selfie API (Supabase Edge Function "selfie", verify_jwt = false).
// Auth: Header x-selfie-key (sha256 muss selfie_settings.key_sha256 entsprechen).
// Cron: POST /remind mit Header x-cron-secret.
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const BUCKET = "selfies";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-selfie-key, x-cron-secret, authorization, apikey",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};
const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ── Helfer ───────────────────────────────────────────────────────────────────
const enc = new TextEncoder();
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
};
const concat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};
async function sha256hex(s: string) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function settings() {
  const { data, error } = await sb.from("selfie_settings").select("*").eq("id", 1).single();
  if (error) throw error;
  return data;
}
function localParts(tz: string, d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// ── Web Push (VAPID + aes128gcm, RFC 8291/8292) ─────────────────────────────
async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
async function vapidHeader(endpoint: string, jwk: JsonWebKey, pub: string) {
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:selfie@example.com" })));
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${pub}`;
}
async function encryptPayload(p256dh: string, auth: string, payload: string) {
  const uaPub = unb64u(p256dh), authSecret = unb64u(auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), uaPub, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, concat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function pushAll(s: any, payload: Record<string, unknown>) {
  const { data: subs } = await sb.from("selfie_push_subs").select("*");
  const results: string[] = [];
  for (const sub of subs ?? []) {
    try {
      const body = await encryptPayload(sub.p256dh, sub.auth, JSON.stringify(payload));
      const r = await fetch(sub.endpoint, {
        method: "POST",
        headers: {
          Authorization: await vapidHeader(sub.endpoint, s.vapid_private_jwk, s.vapid_public),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "3600",
          Urgency: "high",
        },
        body,
      });
      if (r.status === 404 || r.status === 410) {
        await sb.from("selfie_push_subs").delete().eq("id", sub.id);
        results.push(`${sub.id}: abgelaufen, gelöscht`);
      } else if (r.ok) {
        await sb.from("selfie_push_subs").update({ last_ok_at: new Date().toISOString() }).eq("id", sub.id);
        results.push(`${sub.id}: ok`);
      } else {
        results.push(`${sub.id}: ${r.status} ${(await r.text()).slice(0, 120)}`);
      }
    } catch (e) {
      results.push(`${sub.id}: ${String(e).slice(0, 120)}`);
    }
  }
  return results;
}

// Erinnerungstext: Tageszahl seit Start, wird mit jeder Stunde etwas deutlicher
function reminderText(s: any, day: string, hour: number) {
  const start = s.start_day ?? day;
  const n = Math.round((Date.parse(day) - Date.parse(start)) / 864e5) + 1;
  const late = hour >= s.end_hour - 2;
  return {
    title: late ? `Tag ${n}: letzte Chance heute` : `Tag ${n}: Selfie fehlt noch`,
    body: late ? "Noch kein Foto heute. Kurz Kamera auf, 5 Sekunden." : "Kurz das Foto machen, dann ist Ruhe.",
    url: "./",
    tag: "selfie-reminder",
  };
}

// ── Router ───────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*\/selfie/, "") || "/";

  try {
    const s = await settings();

    // Cron-Erinnerung
    if (path === "/remind") {
      if (req.headers.get("x-cron-secret") !== s.cron_secret) return json({ error: "forbidden" }, 403);
      const { day, hour } = localParts(s.tz);
      if (hour < s.start_hour || hour >= s.end_hour) return json({ skipped: "ausserhalb Zeitfenster", hour });
      const { data: done } = await sb.from("selfie_photos").select("day").eq("day", day).maybeSingle();
      if (done) return json({ skipped: "Foto schon da", day });
      if (s.last_push_at && Date.now() - Date.parse(s.last_push_at) < (s.interval_min - 2) * 60e3) {
        return json({ skipped: "Intervall", last: s.last_push_at });
      }
      const results = await pushAll(s, reminderText(s, day, hour));
      await sb.from("selfie_settings").update({ last_push_at: new Date().toISOString() }).eq("id", 1);
      return json({ sent: results });
    }

    // Alles andere: App-Schlüssel nötig
    const key = req.headers.get("x-selfie-key") ?? "";
    if (!key || (await sha256hex(key)) !== s.key_sha256) return json({ error: "Falscher Schlüssel" }, 401);

    if (path === "/state" && req.method === "GET") {
      const { data: photos, error } = await sb.from("selfie_photos").select("day,taken_at,width,height,eyes,version").order("day");
      if (error) throw error;
      const paths = (photos ?? []).flatMap((p) => [`full/${p.day}.jpg`, `thumb/${p.day}.jpg`]);
      const signed: Record<string, string> = {};
      for (let i = 0; i < paths.length; i += 500) {
        const { data } = await sb.storage.from(BUCKET).createSignedUrls(paths.slice(i, i + 500), 6 * 3600);
        for (const d of data ?? []) if (d.signedUrl && d.path) signed[d.path] = d.signedUrl;
      }
      const { count } = await sb.from("selfie_push_subs").select("id", { count: "exact", head: true });
      return json({
        today: localParts(s.tz).day,
        settings: { start_hour: s.start_hour, end_hour: s.end_hour, interval_min: s.interval_min, tz: s.tz, start_day: s.start_day },
        vapid_public: s.vapid_public,
        push_devices: count ?? 0,
        photos: (photos ?? []).map((p) => ({ ...p, full: signed[`full/${p.day}.jpg`], thumb: signed[`thumb/${p.day}.jpg`] })),
      });
    }

    if (path === "/upload" && req.method === "POST") {
      const form = await req.formData();
      const day = String(form.get("day") ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: "day fehlt" }, 400);
      const full = form.get("full") as File | null, thumb = form.get("thumb") as File | null;
      if (!full || !thumb) return json({ error: "Bild fehlt" }, 400);
      const up = async (p: string, f: File) => {
        const { error } = await sb.storage.from(BUCKET).upload(p, f, { contentType: "image/jpeg", upsert: true });
        if (error) throw error;
      };
      await up(`full/${day}.jpg`, full);
      await up(`thumb/${day}.jpg`, thumb);
      const { data: prev } = await sb.from("selfie_photos").select("version").eq("day", day).maybeSingle();
      const eyes = form.get("eyes") ? JSON.parse(String(form.get("eyes"))) : null;
      const { error } = await sb.from("selfie_photos").upsert({
        day,
        taken_at: new Date().toISOString(),
        width: Number(form.get("width")) || null,
        height: Number(form.get("height")) || null,
        eyes,
        version: (prev?.version ?? 0) + 1,
      });
      if (error) throw error;
      if (!s.start_day || day < s.start_day) await sb.from("selfie_settings").update({ start_day: day }).eq("id", 1);
      return json({ ok: true });
    }

    if (path === "/photo" && req.method === "DELETE") {
      const day = url.searchParams.get("day") ?? "";
      await sb.storage.from(BUCKET).remove([`full/${day}.jpg`, `thumb/${day}.jpg`]);
      await sb.from("selfie_photos").delete().eq("day", day);
      const { data: first } = await sb.from("selfie_photos").select("day").order("day").limit(1).maybeSingle();
      await sb.from("selfie_settings").update({ start_day: first?.day ?? null }).eq("id", 1);
      return json({ ok: true });
    }

    if (path === "/eyes" && req.method === "POST") {
      const { day, eyes } = await req.json();
      await sb.from("selfie_photos").update({ eyes }).eq("day", day);
      return json({ ok: true });
    }

    if (path === "/subscribe" && req.method === "POST") {
      const { endpoint, keys } = await req.json();
      if (!endpoint || !keys?.p256dh || !keys?.auth) return json({ error: "Abo unvollständig" }, 400);
      const { error } = await sb.from("selfie_push_subs").upsert({ endpoint, p256dh: keys.p256dh, auth: keys.auth }, { onConflict: "endpoint" });
      if (error) throw error;
      return json({ ok: true });
    }

    if (path === "/settings" && req.method === "POST") {
      const b = await req.json();
      const upd: Record<string, unknown> = {};
      for (const k of ["start_hour", "end_hour", "interval_min"]) if (Number.isFinite(b[k])) upd[k] = Math.round(b[k]);
      if (typeof b.tz === "string") {
        try { new Intl.DateTimeFormat("en", { timeZone: b.tz }); upd.tz = b.tz; } catch { /* ungültig */ }
      }
      if (!Object.keys(upd).length) return json({ ok: true });
      const { error } = await sb.from("selfie_settings").update(upd).eq("id", 1);
      if (error) throw error;
      return json({ ok: true });
    }

    if (path === "/test-push" && req.method === "POST") {
      return json({ sent: await pushAll(s, { title: "Test", body: "So sieht die Erinnerung aus.", url: "./", tag: "selfie-test" }) });
    }

    return json({ error: "not found", path }, 404);
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
