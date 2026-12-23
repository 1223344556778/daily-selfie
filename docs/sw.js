// Daily Service Worker: App-Dateien offline, Push-Erinnerung mit rotem Punkt am App-Symbol.
const VERSION = 'daily-v2';
const SHELL = ['./', 'index.html', 'style.css?v=2', 'app.js?v=2', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/badge-96.png'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    for (const u of SHELL) { try { await c.add(u); } catch (err) { /* egal */ } }
  })());
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const n of await caches.keys()) if (n !== VERSION && n.startsWith('daily-')) await caches.delete(n);
    await self.clients.claim();
  })());
});
// Netzwerk zuerst, offline aus dem Cache (nur eigene App-Dateien)
self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/_img/')) return;
  e.respondWith((async () => {
    try {
      const r = await fetch(req);
      if (r.ok) { const c = await caches.open(VERSION); c.put(req, r.clone()); }
      return r;
    } catch (err) {
      return (await caches.match(req)) || (req.mode === 'navigate' ? caches.match('./') : Response.error());
    }
  })());
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data?.json() || {}; } catch (err) { d = { body: e.data?.text() || '' }; }
  e.waitUntil((async () => {
    try { await self.navigator.setAppBadge?.(1); } catch (err) { /* egal */ }
    await self.registration.showNotification(d.title || 'Daily', {
      body: d.body || 'Selfie fehlt noch',
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',
      tag: d.tag || 'selfie-reminder',
      renotify: true,
      requireInteraction: true,
      data: { url: d.url || './' },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (list[0]) { try { await list[0].focus(); return; } catch (err) { /* weiter */ } }
    await self.clients.openWindow(new URL(e.notification.data?.url || './', self.registration.scope).href);
  })());
});
