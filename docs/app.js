// Daily: jeden Tag ein Selfie, Zeitraffer jederzeit.
// Fotos liegen privat bei Supabase (nie in der Galerie). Datum wird nur beim Abspielen/Export eingeblendet.
const API = 'https://gietstpltcwwtfupmhko.supabase.co/functions/v1/selfie';
const W = 1440, H = 1920;          // gespeichertes Foto (3:4), Höchstgrösse
const TW = 240, TH = 320;          // Vorschaubild
const EYE_Y = 0.42, EYE_D = 0.24;  // Ziel-Augenlinie im Zeitraffer (Anteil von Höhe/Breite)

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const state = { key: null, data: null, tab: 'today', stream: null };
const MONTHS = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
const MON_S = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez'];

// ── Schlüssel ────────────────────────────────────────────────────────────────
function readKey() {
  const m = location.hash.match(/k=([\w-]+)/);
  if (m) localStorage.setItem('selfie-key', m[1]);
  return localStorage.getItem('selfie-key');
}
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// ── API ──────────────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const r = await fetch(API + path, { ...opts, headers: { 'x-selfie-key': state.key, ...(opts.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Fehler ${r.status}`);
  return d;
}
async function load() {
  state.data = await api('/state');
  // Zeitzone mitschicken: Erinnerungen folgen dir auf Reisen
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz && tz !== state.data.settings.tz) api('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tz }) }).catch(() => {});
  return state.data;
}

// ── Datum ────────────────────────────────────────────────────────────────────
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return localDay(d); };
const dayDiff = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 864e5);
const fmtDay = (s) => { const d = parseDay(s); return `${d.getDate()}. ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
const fmtShort = (s) => { const d = parseDay(s); return `${d.getDate()}. ${MON_S[d.getMonth()]} ${d.getFullYear()}`; };
const photos = () => state.data?.photos || [];
const byDay = () => Object.fromEntries(photos().map((p) => [p.day, p]));
const startDay = () => state.data?.settings.start_day || photos()[0]?.day || localDay(); // fester Starttag vom Server
const notStarted = () => localDay() < startDay();
const dayNumber = (day) => dayDiff(startDay(), day) + 1;
function streak() {
  const set = new Set(photos().map((p) => p.day));
  let d = localDay(); if (!set.has(d)) d = addDays(d, -1);
  let n = 0; while (set.has(d)) { n++; d = addDays(d, -1); }
  return n;
}

// ── Bild-Cache (Cache API, damit nicht jedes Mal alles neu geladen wird) ─────
const CACHE = 'selfie-img-v1';
async function getBlob(p, kind = 'full') {
  const key = new URL(`./_img/${kind}/${p.day}?v=${p.version}`, location.href).href;
  let c = null;
  try { c = await caches.open(CACHE); const hit = await c.match(key); if (hit) return await hit.blob(); } catch (e) { /* kein Cache */ }
  const r = await fetch(p[kind]);
  if (!r.ok) throw new Error('Bild nicht ladbar');
  const blob = await r.blob();
  try { await c?.put(key, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })); } catch (e) { /* egal */ }
  return blob;
}
const urlCache = new Map();
async function imgUrl(p, kind = 'thumb') {
  const k = `${kind}/${p.day}/${p.version}`;
  if (!urlCache.has(k)) urlCache.set(k, getBlob(p, kind).then((b) => URL.createObjectURL(b)));
  return urlCache.get(k);
}
const decode = async (blob) => {
  if (self.createImageBitmap) return createImageBitmap(blob);
  const img = new Image(); img.src = URL.createObjectURL(blob); await img.decode(); return img;
};

// ── Gesichtserkennung (MediaPipe, optional) ─────────────────────────────────
let detectorP = null;
function detector() {
  if (!detectorP) detectorP = (async () => {
    const v = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
    const { FilesetResolver, FaceDetector } = await import(`${v}/vision_bundle.mjs`);
    const fs = await FilesetResolver.forVisionTasks(`${v}/wasm`);
    return FaceDetector.createFromOptions(fs, {
      baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite', delegate: 'CPU' },
      runningMode: 'IMAGE', minDetectionConfidence: 0.5,
    });
  })().catch((e) => { console.warn('Gesichtserkennung aus:', e); detectorP = null; return null; });
  return detectorP;
}
async function findEyes(source) {
  try {
    const det = await Promise.race([detector(), new Promise((r) => setTimeout(() => r(null), 8000))]);
    if (!det) return null;
    const res = det.detect(source);
    const f = res.detections?.[0];
    if (!f || f.keypoints?.length < 2) return null;
    const [a, b] = [f.keypoints[0], f.keypoints[1]].sort((p, q) => p.x - q.x);
    return { l: [+a.x.toFixed(4), +a.y.toFixed(4)], r: [+b.x.toFixed(4), +b.y.toFixed(4)] };
  } catch (e) { console.warn(e); return null; }
}

// ── UI-Helfer ────────────────────────────────────────────────────────────────
function toast(msg, ms = 2400) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
function stopCamera() { state.stream?.getTracks().forEach((t) => t.stop()); state.stream = null; }
let lapseStop = null;
function setTab(tab) {
  stopCamera(); lapseStop?.(); lapseStop = null;
  state.tab = tab; state.mode = null;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  view.classList.remove('full'); view.scrollTop = 0;
  ({ today: renderToday, photos: renderPhotos, lapse: renderLapse, settings: renderSettings })[tab]();
}

// ── Einrichtung ──────────────────────────────────────────────────────────────
function renderSetup(err) {
  $('#tabs').hidden = true;
  view.innerHTML = `
    <h1>Daily</h1><p class="sub">Einmal den Schlüssel einfügen, dann bleibt er gespeichert.</p>
    <div class="stack">
      <input class="input" id="k" placeholder="Schlüssel" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button class="btn ghost" id="paste">Aus Zwischenablage einfügen</button>
      <button class="btn" id="go">Weiter</button>
      ${err ? `<p class="note" style="color:var(--red)">${err}</p>` : ''}
    </div>`;
  $('#paste').onclick = async () => { try { $('#k').value = (await navigator.clipboard.readText()).trim().replace(/^.*k=/, ''); } catch (e) { toast('Bitte manuell einfügen'); } };
  $('#go').onclick = () => { const k = $('#k').value.trim().replace(/^.*k=/, ''); if (!k) return; localStorage.setItem('selfie-key', k); boot(); };
}
function renderInstall() {
  $('#tabs').hidden = true;
  view.innerHTML = `
    <h1>Auf den Home-Bildschirm</h1>
    <p class="sub">Push-Erinnerungen gehen auf dem iPhone nur, wenn die App auf dem Home-Bildschirm liegt.</p>
    <ol class="steps">
      <li>Unten auf <b>Teilen</b> tippen (Quadrat mit Pfeil).</li>
      <li><b>Zum Home-Bildschirm</b> wählen, dann <b>Hinzufügen</b>.</li>
      <li>Die App <b>Daily</b> vom Home-Bildschirm aus öffnen.</li>
    </ol>
    <h2>Falls die App nach dem Schlüssel fragt</h2>
    <div class="stack">
      <button class="btn ghost" id="copy">Schlüssel kopieren</button>
      <button class="btn ghost" id="anyway">Trotzdem hier im Browser nutzen</button>
    </div>`;
  $('#copy').onclick = async () => { try { await navigator.clipboard.writeText(state.key); toast('Kopiert'); } catch (e) { toast('Kopieren ging nicht'); } };
  $('#anyway').onclick = () => { sessionStorage.setItem('browser-ok', '1'); start(); };
}

// ── Heute ────────────────────────────────────────────────────────────────────
async function renderToday() {
  if (notStarted()) return renderCountdown();
  const today = localDay();
  const p = byDay()[today];
  if (!p) return renderCamera();
  const n = dayNumber(today), s = streak();
  view.innerHTML = `
    <p class="sub" style="margin:0">${fmtDay(today)}</p>
    <h1>Tag ${n} erledigt</h1>
    <div class="done-card"><img alt=""><div class="tag">Heute</div></div>
    <div class="stats">
      <div class="stat"><b>${photos().length}</b><span>Fotos</span></div>
      <div class="stat"><b>${s}</b><span>Tage am Stück</span></div>
    </div>
    <button class="btn ghost" id="redo">Neu aufnehmen</button>`;
  imgUrl(p, 'full').then((u) => { const i = $('.done-card img'); if (i) i.src = u; }).catch(() => {});
  $('#redo').onclick = () => renderCamera(true);
}

// Vor dem Starttag: Countdown, Kamera nur zum Ausprobieren (nichts wird gespeichert)
function renderCountdown() {
  const n = dayDiff(localDay(), startDay());
  view.innerHTML = `
    <p class="sub" style="margin:0">Start am ${fmtDay(startDay())}</p>
    <h1>Noch ${n} ${n === 1 ? 'Tag' : 'Tage'}</h1>
    <p class="sub">Bis dahin kommen keine Erinnerungen.</p>
    <button class="btn ghost" id="try">Kamera testen</button>`;
  $('#try').onclick = () => renderCamera(true);
}

const nativeCam = () => localStorage.getItem('native-cam') === '1';
// iPhone-Kamera über Dateiauswahl: braucht keine Web-Kamerafreigabe, dafür ohne Vortagsbild
function renderNative(redo, denied) {
  state.mode = 'native';
  view.classList.remove('full');
  const today = localDay();
  view.innerHTML = `
    <p class="sub" style="margin:0">${fmtDay(today)}</p>
    <h1>${notStarted() ? 'Kamera testen' : `Tag ${dayNumber(today)}`}</h1>
    <p class="sub">${denied ? 'Kein Kamerazugriff. So geht es trotzdem:' : 'Ausgerichtet wird automatisch im Zeitraffer.'}</p>
    <div class="stack">
      <label class="btn acc">Kamera öffnen<input type="file" accept="image/*" capture="user" hidden id="file"></label>
      ${redo ? '<button class="btn ghost" id="back">Abbrechen</button>' : ''}
    </div>`;
  if (redo) $('#back').onclick = () => setTab('today');
  $('#file').onchange = async (ev) => {
    const f = ev.target.files[0]; if (!f) return;
    try { const bmp = await decode(f); review(drawCover(bmp, bmp.width, bmp.height, true)); bmp.close?.(); }
    catch (e) { toast('Foto konnte nicht gelesen werden'); }
  };
}

async function renderCamera(redo = false) {
  if (nativeCam()) { detector(); return renderNative(redo); }
  state.mode = 'camera';
  view.classList.add('full');
  const today = localDay();
  const prev = photos().filter((p) => p.day !== today).at(-1);
  const ghostOn = localStorage.getItem('ghost') !== '0';
  view.innerHTML = `
    <div class="cam">
      <div class="cam-frame">
        <video playsinline autoplay muted></video>
        <img class="ghost" alt="" ${ghostOn && prev ? '' : 'hidden'}>
        ${prev?.eyes ? [prev.eyes.l, prev.eyes.r].map(([x, y]) => `<i class="eye" style="left:${x * 100}%;top:${y * 100}%"></i>`).join('') : ''}
        <div class="cam-top">
          ${redo ? '<button class="pill" id="back">Abbrechen</button>' : `<span class="pill">Tag ${dayNumber(today)}</span>`}
          <span class="pill">${fmtShort(today)}</span>
        </div>
        <div class="flash"></div>
      </div>
      <div class="cam-bottom">
        <div class="side">${prev ? `<button id="ghostBtn" class="pill">${ghostOn ? 'Gestern an' : 'Gestern aus'}</button>` : ''}</div>
        <button class="shutter" id="shoot" aria-label="Foto"></button>
        <div class="side"><button id="timerBtn">${localStorage.getItem('timer') === '3' ? 'Timer 3 s' : 'Timer aus'}</button></div>
      </div>
    </div>`;
  if (redo) $('#back').onclick = () => setTab('today');
  const video = $('video'), ghost = $('img.ghost');
  if (prev) imgUrl(prev, 'full').then((u) => (ghost.src = u)).catch(() => {});
  $('#ghostBtn')?.addEventListener('click', (e) => {
    const on = ghost.hidden; ghost.hidden = !on; localStorage.setItem('ghost', on ? '1' : '0');
    e.target.textContent = on ? 'Gestern an' : 'Gestern aus';
  });
  $('#timerBtn').onclick = (e) => {
    const on = localStorage.getItem('timer') !== '3'; localStorage.setItem('timer', on ? '3' : '0');
    e.target.textContent = on ? 'Timer 3 s' : 'Timer aus';
  };
  detector(); // schon mal laden

  try {
    const tr = state.stream?.getVideoTracks()[0];
    if (!tr || tr.readyState !== 'live' || tr.muted) { stopCamera(); state.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false }); }
    video.srcObject = state.stream;
    await video.play().catch(() => {});
  } catch (e) {
    renderNative(redo, true);
    return;
  }

  $('#shoot').onclick = async () => {
    const btn = $('#shoot'); btn.disabled = true;
    if (localStorage.getItem('timer') === '3') {
      const cd = h('<div class="count"></div>'); $('.cam-frame').append(cd);
      for (let i = 3; i > 0; i--) { cd.textContent = i; await new Promise((r) => setTimeout(r, 900)); }
      cd.remove();
    }
    const fl = $('.flash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
    const c = drawCover(video, video.videoWidth, video.videoHeight, true);
    review(c);
  };
}

// Quelle auf 3:4 zuschneiden (wie object-fit: cover), Frontkamera gespiegelt wie die Vorschau
function drawCover(src, sw, sh, mirror) {
  // nie hochskalieren: liefert die Kamera weniger, wird das Foto entsprechend kleiner
  const k = Math.min(1, 1 / Math.max(W / sw, H / sh));
  const cw = Math.round(W * k), ch = Math.round(H * k);
  const c = document.createElement('canvas'); c.width = cw; c.height = ch;
  const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high';
  const s = Math.max(cw / sw, ch / sh), dw = sw * s, dh = sh * s;
  if (mirror) { ctx.translate(cw, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  return c;
}

function review(canvas) {
  state.mode = 'review';
  view.classList.add('full');
  const today = localDay();
  view.innerHTML = `
    <div class="cam">
      <div class="cam-frame"><img class="shot" alt=""><div class="cam-top"><span class="pill">Passt das?</span><span class="pill">${fmtShort(today)}</span></div></div>
      <div class="cam-bottom" style="gap:10px">
        <button class="btn ghost" id="retry">Nochmal</button>
        <button class="btn acc" id="save">${notStarted() ? 'Fertig' : 'Speichern'}</button>
      </div>
    </div>`;
  $('img.shot').src = canvas.toDataURL('image/jpeg', 0.85);
  $('#retry').onclick = () => renderCamera(notStarted() || !!byDay()[today]);
  $('#save').onclick = async () => {
    if (notStarted()) { toast(`Kamera geht (${canvas.width} x ${canvas.height}). Testfoto wurde nicht gespeichert`, 5000); return setTab('today'); }
    const b = $('#save'); b.disabled = true; b.textContent = 'Speichere …';
    try {
      const eyes = await findEyes(canvas);
      const full = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
      const tc = document.createElement('canvas'); tc.width = TW; tc.height = TH;
      tc.getContext('2d').drawImage(canvas, 0, 0, TW, TH);
      const thumb = await new Promise((r) => tc.toBlob(r, 'image/jpeg', 0.72));
      const fd = new FormData();
      fd.append('day', today); fd.append('width', canvas.width); fd.append('height', canvas.height);
      if (eyes) fd.append('eyes', JSON.stringify(eyes));
      fd.append('full', full, `${today}.jpg`); fd.append('thumb', thumb, `${today}-t.jpg`);
      await api('/upload', { method: 'POST', body: fd });
      clearReminders();
      await load();
      toast(eyes ? 'Gespeichert' : 'Gespeichert (Gesicht nicht erkannt, wird im Zeitraffer nicht ausgerichtet)', eyes ? 2000 : 4000);
      setTab('today');
    } catch (e) {
      b.disabled = false; b.textContent = 'Nochmal versuchen';
      toast('Upload fehlgeschlagen: ' + e.message, 4000);
    }
  };
}

async function clearReminders() {
  try { navigator.clearAppBadge?.(); } catch (e) { /* egal */ }
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    (await reg?.getNotifications?.())?.forEach((n) => n.close());
  } catch (e) { /* egal */ }
}

// ── Fotos ────────────────────────────────────────────────────────────────────
function renderPhotos() {
  const ps = photos();
  if (!ps.length) { view.innerHTML = '<h1>Fotos</h1><div class="empty">Noch keine Fotos.</div>'; return; }
  const map = byDay(), today = localDay();
  const days = []; for (let d = today; d >= ps[0].day; d = addDays(d, -1)) days.push(d);
  let html = `<h1>Fotos</h1><p class="sub">${ps.length} Fotos seit ${fmtDay(ps[0].day)}</p>`, cur = '';
  for (const d of days) {
    const m = d.slice(0, 7);
    if (m !== cur) { if (cur) html += '</div>'; const dt = parseDay(d); html += `<div class="month">${MONTHS[dt.getMonth()]} ${dt.getFullYear()}</div><div class="grid">`; cur = m; }
    const p = map[d];
    html += p ? `<button class="cell" data-day="${d}"><img alt="" loading="lazy"><span>${parseDay(d).getDate()}</span></button>`
              : `<div class="cell miss"><span>${parseDay(d).getDate()}</span></div>`;
  }
  view.innerHTML = html + '</div>';
  // Vorschaubilder nach und nach laden
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return; io.unobserve(e.target);
    const p = map[e.target.dataset.day]; imgUrl(p, 'thumb').then((u) => ($('img', e.target).src = u)).catch(() => {});
  }), { root: view, rootMargin: '400px' });
  view.querySelectorAll('.cell[data-day]').forEach((c) => { io.observe(c); c.onclick = () => lightbox(map[c.dataset.day]); });
}

function lightbox(p) {
  const lb = h(`<div class="lb">
    <div class="lb-top"><button class="btn ghost" style="width:auto;height:38px;padding:0 14px" id="x">Schliessen</button><b>Tag ${dayNumber(p.day)}</b></div>
    <img alt="">
    <div class="lb-bottom"><p class="note" style="text-align:center;margin:0 0 12px">${fmtDay(p.day)}, ${new Date(p.taken_at).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' })} Uhr</p>
    <button class="btn danger" id="del">Foto löschen</button></div></div>`);
  document.body.append(lb);
  imgUrl(p, 'full').then((u) => ($('img', lb).src = u));
  $('#x', lb).onclick = () => lb.remove();
  $('#del', lb).onclick = async () => {
    if (!confirm(`Foto vom ${fmtDay(p.day)} endgültig löschen?`)) return;
    try { await api(`/photo?day=${p.day}`, { method: 'DELETE' }); await load(); lb.remove(); renderPhotos(); toast('Gelöscht'); }
    catch (e) { toast(e.message); }
  };
}

// ── Zeitraffer ───────────────────────────────────────────────────────────────
function frameTransform(p, cw, ch) {
  // Bild (W x H) so drehen/skalieren, dass die Augen auf der Ziellinie liegen
  const e = p.eyes;
  if (!e || !opts.align) { const s = Math.max(cw / W, ch / H); return [s, 0, 0, s, (cw - W * s) / 2, (ch - H * s) / 2]; }
  const lx = e.l[0] * W, ly = e.l[1] * H, rx = e.r[0] * W, ry = e.r[1] * H;
  const dist = Math.hypot(rx - lx, ry - ly) || 1;
  const s = (EYE_D * cw) / dist, ang = -Math.atan2(ry - ly, rx - lx);
  const cos = Math.cos(ang) * s, sin = Math.sin(ang) * s;
  const mx = (lx + rx) / 2, my = (ly + ry) / 2;
  const tx = cw / 2 - (cos * mx - sin * my), ty = EYE_Y * ch - (sin * mx + cos * my);
  return [cos, sin, -sin, cos, tx, ty];
}
const opts = { fps: Number(localStorage.getItem('fps') || 10), date: localStorage.getItem('date') !== '0', align: localStorage.getItem('align') !== '0', range: localStorage.getItem('range') || 'all' };

function drawFrame(ctx, bmp, p, cw, ch) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
  if (bmp) { ctx.setTransform(...frameTransform(p, cw, ch)); ctx.drawImage(bmp, 0, 0, W, H); ctx.setTransform(1, 0, 0, 1, 0, 0); }
  if (opts.date) {
    const u = cw / 100;
    const g = ctx.createLinearGradient(0, ch - 22 * u, 0, ch); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.55)');
    ctx.fillStyle = g; ctx.fillRect(0, ch - 22 * u, cw, 22 * u);
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'alphabetic';
    ctx.font = `700 ${5.6 * u}px -apple-system, "Helvetica Neue", Arial, sans-serif`;
    ctx.fillText(fmtShort(p.day), 5 * u, ch - 6 * u);
    ctx.font = `600 ${3.6 * u}px -apple-system, "Helvetica Neue", Arial, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,.8)';
    const t = `Tag ${dayNumber(p.day)}`; ctx.fillText(t, cw - 5 * u - ctx.measureText(t).width, ch - 6 * u);
  }
}

function lapseFrames() {
  const ps = photos();
  if (opts.range === 'all' || !ps.length) return ps;
  const days = { '30': 30, '90': 90 }[opts.range];
  const from = addDays(localDay(), -days + 1);
  return ps.filter((p) => p.day >= from);
}

// Bitmaps bei Bedarf dekodieren (alle 365 Fotos gleichzeitig würden den iPhone-Speicher sprengen)
function frameSource(frames) {
  const blobs = new Map(), bmps = new Map();
  const blob = (i) => { if (!blobs.has(i)) blobs.set(i, getBlob(frames[i], 'full').catch(() => null)); return blobs.get(i); };
  async function get(i) {
    if (!bmps.has(i)) bmps.set(i, blob(i).then((b) => (b ? decode(b) : null)).catch(() => null));
    const v = await bmps.get(i);
    for (const [k, pv] of bmps) if (k < i - 1 || k > i + 5) { bmps.delete(k); pv.then((b) => b?.close?.()); }
    for (let j = 1; j <= 4; j++) if (frames[i + j] && !bmps.has(i + j)) bmps.set(i + j, blob(i + j).then((b) => (b ? decode(b) : null)).catch(() => null));
    return v;
  }
  return { get, blob, dispose() { for (const pv of bmps.values()) pv.then((b) => b?.close?.()); bmps.clear(); } };
}

function renderLapse() {
  const all = photos();
  if (all.length < 2) { view.innerHTML = `<h1>Zeitraffer</h1><div class="empty">Ab zwei Fotos gibt es hier den Zeitraffer.<br>Bisher: ${all.length}</div>`; return; }
  view.innerHTML = `
    <h1>Zeitraffer</h1>
    <div class="lapse-stage"><canvas width="1080" height="1440"></canvas><button class="play" id="play"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button></div>
    <input type="range" id="scrub" min="0" value="0" step="1">
    <div class="seg" id="range">
      <button data-v="30">30 Tage</button><button data-v="90">90 Tage</button><button data-v="all">Alles</button>
    </div>
    <h2>Tempo</h2>
    <div class="seg" id="fps"><button data-v="5">Langsam</button><button data-v="10">Normal</button><button data-v="20">Schnell</button><button data-v="30">Sehr schnell</button></div>
    <div class="card" style="margin-top:16px">
      <div class="opt"><span class="l">Datum einblenden</span><button class="switch" id="sDate"></button></div>
      <div class="opt"><span class="l">Gesicht ausrichten</span><button class="switch" id="sAlign"></button></div>
    </div>
    <p class="note" id="len" style="margin:12px 2px 0"></p>
    <div style="margin-top:18px"><button class="btn acc" id="export">Als Video speichern</button></div>
    <div id="exp" hidden><div class="progress"><i></i></div><p class="note" id="expTxt"></p></div>`;

  const cv = $('canvas'), ctx = cv.getContext('2d'), scrub = $('#scrub'), playBtn = $('#play');
  let frames = lapseFrames(), src = frameSource(frames), idx = frames.length - 1, playing = false, timer = null, alive = true;

  const show = async (i) => { idx = i; scrub.value = i; const b = await src.get(i); if (alive && idx === i) drawFrame(ctx, b, frames[i], cv.width, cv.height); };
  const info = () => { $('#len').textContent = `${frames.length} Fotos, ${(frames.length / opts.fps).toFixed(1)} Sekunden`; };
  const reset = () => { pause(); src.dispose(); frames = lapseFrames(); src = frameSource(frames); scrub.max = frames.length - 1; info(); show(frames.length - 1); };
  function pause() { playing = false; clearTimeout(timer); playBtn.hidden = false; }
  async function tick() {
    if (!playing || !alive) return;
    const t0 = performance.now();
    await show(idx);
    if (idx >= frames.length - 1) { pause(); return; }
    idx++;
    timer = setTimeout(tick, Math.max(0, 1000 / opts.fps - (performance.now() - t0)));
  }
  playBtn.onclick = () => { if (idx >= frames.length - 1) idx = 0; playing = true; playBtn.hidden = true; tick(); };
  cv.onclick = () => { if (playing) pause(); };
  scrub.oninput = () => { pause(); show(Number(scrub.value)); };

  const seg = (id, key, cast = String) => {
    const el = $(id);
    const mark = () => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(opts[key])));
    el.onclick = (e) => { const v = e.target.dataset?.v; if (!v) return; opts[key] = cast(v); localStorage.setItem(key, v); mark(); key === 'range' ? reset() : (info()); };
    mark();
  };
  seg('#range', 'range'); seg('#fps', 'fps', Number);
  const sw = (id, key) => {
    const el = $(id); el.classList.toggle('on', opts[key]);
    el.onclick = () => { opts[key] = !opts[key]; localStorage.setItem(key, opts[key] ? '1' : '0'); el.classList.toggle('on', opts[key]); if (!playing) show(idx); };
  };
  sw('#sDate', 'date'); sw('#sAlign', 'align');
  scrub.max = frames.length - 1; info(); show(idx);

  $('#export').onclick = async () => {
    pause();
    const btn = $('#export'); btn.disabled = true; $('#exp').hidden = false;
    const bar = $('#exp i'), txt = $('#expTxt');
    try {
      const file = await exportVideo(frames, (f, msg) => { bar.style.width = `${Math.round(f * 100)}%`; txt.textContent = msg; });
      txt.textContent = 'Fertig';
      await deliver(file);
    } catch (e) { console.error(e); txt.textContent = 'Export fehlgeschlagen: ' + e.message; }
    btn.disabled = false;
  };
  lapseStop = () => { alive = false; pause(); src.dispose(); };
}

async function exportVideo(frames, progress) {
  const fps = opts.fps, hold = Math.round(fps * 1.2); // letztes Bild kurz stehen lassen
  const total = frames.length + hold;
  let cw, ch;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const src = frameSource(frames);
  progress(0, 'Lade Fotos …');
  // Erst alle Dateien laden (Download), dann rendern
  for (let i = 0; i < frames.length; i++) { await src.blob(i); if (i % 5 === 0) progress(0.35 * i / frames.length, `Lade Fotos … ${i + 1}/${frames.length}`); }

  if (self.VideoEncoder) {
    let codec, bitrate, sup = {};
    for (const [w, hh, co, br] of [[1440, 1920, 'avc1.640032', 14e6], [1080, 1440, 'avc1.640028', 8e6], [720, 960, 'avc1.42001f', 5e6]]) {
      cw = w; ch = hh; codec = co; bitrate = br;
      sup = await VideoEncoder.isConfigSupported({ codec, width: cw, height: ch, bitrate, framerate: fps }).catch(() => ({}));
      if (sup.supported) break;
    }
    if (sup.supported) {
      c.width = cw; c.height = ch;
      const { Muxer, ArrayBufferTarget } = await import('https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/+esm');
      const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: 'avc', width: cw, height: ch }, fastStart: 'in-memory' });
      let err = null;
      const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (err = e) });
      enc.configure({ codec, width: cw, height: ch, bitrate, framerate: fps });
      for (let i = 0; i < total; i++) {
        if (err) throw err;
        const fi = Math.min(i, frames.length - 1);
        drawFrame(ctx, await src.get(fi), frames[fi], cw, ch);
        const vf = new VideoFrame(c, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
        enc.encode(vf, { keyFrame: i % (fps * 2) === 0 }); vf.close();
        while (enc.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 5));
        if (i % 3 === 0) progress(0.35 + 0.65 * i / total, `Erstelle Video … ${Math.min(i + 1, frames.length)}/${frames.length}`);
      }
      await enc.flush(); if (err) throw err;
      muxer.finalize(); src.dispose();
      progress(1, 'Fertig');
      return new File([muxer.target.buffer], `zeitraffer-${localDay()}.mp4`, { type: 'video/mp4' });
    }
  }

  // Fallback: Echtzeit-Aufnahme des Canvas
  c.width = cw = 720; c.height = ch = 960;
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((m) => self.MediaRecorder?.isTypeSupported(m));
  if (!mime) throw new Error('Video-Export wird von diesem Browser nicht unterstützt');
  drawFrame(ctx, await src.get(0), frames[0], cw, ch);
  const stream = c.captureStream(fps);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 5e6 });
  const chunks = []; rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((r) => (rec.onstop = r));
  rec.start();
  for (let i = 0; i < total; i++) {
    const t0 = performance.now(), fi = Math.min(i, frames.length - 1);
    drawFrame(ctx, await src.get(fi), frames[fi], cw, ch);
    progress(0.35 + 0.65 * i / total, `Nehme auf … ${fi + 1}/${frames.length}`);
    await new Promise((r) => setTimeout(r, Math.max(0, 1000 / fps - (performance.now() - t0))));
  }
  rec.stop(); await done; src.dispose();
  const type = mime.split(';')[0];
  return new File(chunks, `zeitraffer-${localDay()}.${type.includes('mp4') ? 'mp4' : 'webm'}`, { type });
}

async function deliver(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Zeitraffer' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.append(a); a.click(); a.remove();
}

// ── Einstellungen ────────────────────────────────────────────────────────────
function b64uToBytes(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
async function enablePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error(isIOS() && !isStandalone() ? 'Erst zum Home-Bildschirm hinzufügen und von dort öffnen' : 'Dieses Gerät unterstützt keine Push-Nachrichten');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Mitteilungen nicht erlaubt (iPhone-Einstellungen, Daily, Mitteilungen)');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(state.data.vapid_public) });
  await api('/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON()) });
  localStorage.setItem('push', '1');
}

async function renderSettings() {
  const s = state.data.settings;
  let subscribed = false;
  try { const reg = await navigator.serviceWorker?.getRegistration(); subscribed = !!(await reg?.pushManager?.getSubscription()); } catch (e) { /* egal */ }
  const hours = (sel) => Array.from({ length: 24 }, (_, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${String(i).padStart(2, '0')}:00</option>`).join('');
  view.innerHTML = `
    <h1>Mehr</h1>
    <h2>Erinnerung</h2>
    <div class="card">
      <div class="opt"><span class="l">Auf diesem Gerät</span><span class="r">${subscribed ? 'aktiv' : 'aus'}</span></div>
      <div class="opt"><span class="l">Ab</span><select id="sh">${hours(s.start_hour)}</select></div>
      <div class="opt"><span class="l">Bis</span><select id="eh">${hours(s.end_hour)}</select></div>
      <div class="opt"><span class="l">Wiederholen</span><select id="iv">
        ${[[30, 'alle 30 Min.'], [60, 'jede Stunde'], [120, 'alle 2 Stunden']].map(([v, t]) => `<option value="${v}" ${v === s.interval_min ? 'selected' : ''}>${t}</option>`).join('')}
      </select></div>
    </div>
    <p class="note" style="margin:10px 2px">Solange heute kein Foto da ist, kommt die Erinnerung immer wieder, und das App-Symbol bekommt einen roten Punkt. Nach dem Foto ist Ruhe.</p>
    <div class="stack">
      <button class="btn ${subscribed ? 'ghost' : 'acc'}" id="push">${subscribed ? 'Erinnerung neu verbinden' : 'Erinnerung aktivieren'}</button>
      <button class="btn ghost" id="test" ${subscribed ? '' : 'disabled'}>Testnachricht senden</button>
    </div>
    <h2>Kamera</h2>
    <div class="card"><div class="opt"><span class="l">iPhone-Kamera benutzen</span><button class="switch ${nativeCam() ? 'on' : ''}" id="sNative"></button></div></div>
    <p class="note" style="margin:10px 2px">Damit fragt iOS nicht mehr nach dem Kamerazugriff. Dafür siehst du das Foto von gestern beim Aufnehmen nicht.</p>
    <h2>Speicher</h2>
    <div class="card">
      <div class="opt"><span class="l">Fotos</span><span class="r">${photos().length}</span></div>
      <div class="opt"><span class="l">Geräte mit Erinnerung</span><span class="r">${state.data.push_devices}</span></div>
      <div class="opt"><span class="l">Ausgerichtet</span><span class="r">${photos().filter((p) => p.eyes).length} von ${photos().length}</span></div>
    </div>
    <p class="note" style="margin:10px 2px">Die Fotos liegen privat in deinem Speicher, nicht in der iPhone-Galerie. Das Datum wird nur im Zeitraffer eingeblendet, nicht ins Foto geschrieben.</p>
    <div class="stack" style="margin-top:14px">
      <button class="btn ghost" id="realign">Gesichter neu erkennen</button>
    </div>`;
  $('#sNative').onclick = (e) => { const on = !nativeCam(); localStorage.setItem('native-cam', on ? '1' : '0'); e.target.classList.toggle('on', on); };
  const saveHours = async () => {
    const body = { start_hour: +$('#sh').value, end_hour: +$('#eh').value, interval_min: +$('#iv').value };
    if (body.end_hour <= body.start_hour) { toast('"Bis" muss nach "Ab" liegen'); return; }
    try { await api('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); Object.assign(state.data.settings, body); toast('Gespeichert'); }
    catch (e) { toast(e.message); }
  };
  ['#sh', '#eh', '#iv'].forEach((id) => ($(id).onchange = saveHours));
  $('#push').onclick = async () => {
    try { await enablePush(); await load(); toast('Erinnerung aktiv'); renderSettings(); } catch (e) { toast(e.message, 4000); }
  };
  $('#test').onclick = async () => {
    try { const r = await api('/test-push', { method: 'POST' }); toast(r.sent?.length ? 'Gesendet' : 'Kein Gerät angemeldet'); } catch (e) { toast(e.message); }
  };
  $('#realign').onclick = async (e) => {
    const b = e.target; b.disabled = true;
    const todo = photos().filter((p) => !p.eyes);
    let ok = 0;
    for (let i = 0; i < todo.length; i++) {
      b.textContent = `Prüfe ${i + 1}/${todo.length} …`;
      try {
        const bmp = await decode(await getBlob(todo[i], 'full'));
        const eyes = await findEyes(bmp); bmp.close?.();
        if (eyes) { await api('/eyes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ day: todo[i].day, eyes }) }); ok++; }
      } catch (err) { console.warn(err); }
    }
    await load(); toast(todo.length ? `${ok} von ${todo.length} erkannt` : 'Alle Fotos sind schon ausgerichtet'); renderSettings();
  };
}

// ── Start ────────────────────────────────────────────────────────────────────
async function start() {
  $('#tabs').hidden = false;
  setTab(state.tab);
}
async function boot() {
  state.key = readKey();
  if (!state.key) return renderSetup();
  view.innerHTML = '<div class="empty">Lade …</div>';
  try { await load(); }
  catch (e) {
    if (/Schlüssel/.test(e.message)) { localStorage.removeItem('selfie-key'); return renderSetup('Schlüssel stimmt nicht.'); }
    view.innerHTML = `<div class="empty">Keine Verbindung.<br>${e.message}<br><br><button class="btn ghost" onclick="location.reload()">Nochmal</button></div>`;
    return;
  }
  if (isIOS() && !isStandalone() && !sessionStorage.getItem('browser-ok')) return renderInstall();
  start();
  // Erinnerung still erneuern, falls das Abo verloren ging
  if (localStorage.getItem('push') === '1' && Notification?.permission === 'granted') enablePush().catch(() => {});
  if (notStarted() || byDay()[localDay()]) clearReminders();
}

document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.data) return;
  // Neuer Tag seit dem letzten Öffnen? Dann neu laden
  const before = state.data.today;
  try { await load(); } catch (e) { return; }
  if (state.tab === 'today' && (before !== state.data.today || state.mode === 'camera')) setTab('today');
});
boot();
