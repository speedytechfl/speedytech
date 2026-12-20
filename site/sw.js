// Speedy Sports Props: offline support for the installed app.
// Everything is fetched fresh first, because stale numbers are worse than a slow page.
// A copy is kept only so the app still opens (showing its last data, with its age) with no signal.
const CACHE = 'ssp-v1';
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'views/track.css', 'views/track.js', 'app.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const key = url.origin + url.pathname; // the app adds ?t=... to skip browser caches; one stored copy per file
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {}));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(key);
      if (hit) return hit;
      throw err;
    }
  })());
});
