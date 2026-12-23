// Speedy Sports Props: offline support for the installed app.
// Everything is fetched fresh first, because stale numbers are worse than a slow page.
// A copy is kept only so the app still opens (showing its last data, with its age) with no signal.
//
// With the accounts backend there are two rules on top of that:
// 1. Nothing under api/ is ever stored or answered from storage, except the data files
//    (GET api/data.php?f=<name>). Sign-in, the session, billing and admin always go to the network.
// 2. The data files are kept in their own cache, keyed by file name only (no cookie, no token).
//    When the plan changes or the user signs out the page says so, and every stored file that
//    the server cuts differently per plan is thrown away.
const CACHE = 'ssp-v6';
const DATA = 'ssp-data-v3';
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'lib/account.js', 'lib/theme.js', 'views/track.css', 'views/track.js', 'views/account.css', 'views/account.js', 'views/legal.js', 'views/theme.js', 'views/recap.css', 'views/recap.js', 'lib/recap.js', 'app.webmanifest', 'icons/icon-192.png'];
const API = new URL('api/', self.registration.scope).pathname;
const NAME = /^[a-z0-9-]{1,40}$/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== DATA).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// The files every plan gets unchanged. Any other data file is treated as cut per plan:
// the live files, and the track record (open picks on locked games are held back from free visitors).
const SAME_FOR_ALL = new Set(['meta', 'nfl', 'nba', 'mlb']);

// The page says when the stored data files no longer match the visitor's plan.
self.addEventListener('message', (e) => {
  if (e.data?.type !== 'clear-data') return;
  e.waitUntil(caches.open(DATA).then(async (c) => {
    for (const req of await c.keys()) { if (!SAME_FOR_ALL.has(new URL(req.url).searchParams.get('f'))) await c.delete(req); }
  }).catch(() => caches.delete(DATA)));
});

/** Network first; a stored copy only when the network fails. */
async function fresh(e, req, cacheName, key) {
  try {
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      e.waitUntil(caches.open(cacheName).then((c) => c.put(key, copy)).catch(() => {}));
    }
    return res;
  } catch (err) {
    const hit = await (await caches.open(cacheName)).match(key, { ignoreVary: true });
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(API)) {
    // Not handled here at all: the browser sends it to the network, and a failure stays a failure.
    const f = url.searchParams.get('f');
    if (url.pathname !== `${API}data.php` || !f || !NAME.test(f)) return;
    e.respondWith(fresh(e, req, DATA, `${url.origin}${url.pathname}?f=${f}`));
    return;
  }
  // The app adds ?t=... to skip browser caches; one stored copy per file.
  e.respondWith(fresh(e, req, CACHE, url.origin + url.pathname));
});
