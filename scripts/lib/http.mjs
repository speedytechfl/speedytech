// Small fetch helpers: retries with backoff, a concurrency pool, a disk cache.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzipSync } from 'node:zlib';

const UA = 'speedy-sports-props/1.0 (personal stats dashboard)';

// Two ways of asking for the same URL. statsapi.mlb.com answered 406 from a data-centre server while
// the same request worked elsewhere, so nothing is left to the runtime's defaults any more:
//   0 "fetch":   Node's fetch with an explicit, conservative header set. (fetch would otherwise send
//                `accept-language: *`; it always adds `sec-fetch-mode: cors`, which cannot be removed.)
//   1 "minimal": node:http(s) with only what curl sends: user-agent, accept: */*, accept-encoding: gzip.
//                No accept-language and no sec-fetch-* headers at all.
// A 406 makes getJson switch to the other profile at once; the one that works is remembered per host.
// SSP_HTTP_PROFILE=minimal starts every host on profile 1 (a switch for a server where 0 is refused).
export const PROFILES = [
  { name: 'fetch', headers: { 'user-agent': UA, accept: 'application/json, text/plain, */*', 'accept-language': 'en-US,en;q=0.9' } },
  { name: 'minimal', headers: { 'user-agent': 'Mozilla/5.0 (compatible; speedy-sports-props/1.0)', accept: '*/*', 'accept-encoding': 'gzip' } },
];
const hostProfile = new Map(); // host -> index of the profile that last got past a 406
export const resetProfiles = () => hostProfile.clear();

/** GET without fetch: sends exactly `headers` (plus host/connection), follows redirects, gunzips. */
function plainGet(url, headers, timeoutMs, hops = 0) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc && hops < 5) { res.resume(); resolve(plainGet(new URL(loc, url).href, headers, timeoutMs, hops + 1)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const raw = Buffer.concat(chunks);
          const text = (/gzip/i.test(res.headers['content-encoding'] || '') && raw.length ? gunzipSync(raw) : raw).toString('utf8');
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: h, text: async () => text });
        } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const send = (url, profile, headers, timeoutMs) => (profile === 1
  ? plainGet(url, { ...PROFILES[1].headers, ...headers }, timeoutMs)
  : fetch(url, { headers: { ...PROFILES[0].headers, ...headers }, signal: AbortSignal.timeout(timeoutMs) }));

export const stats = { requests: 0, bytes: 0, retries: 0, fallbacks: 0 };

/** Never let a key that travels in a URL reach a log line or a published file. */
export const redact = (s) => String(s ?? '').replace(/(api_?key|token|secret)=[^&\s"']+/gi, '$1=***');

/** How long to wait before attempt n+1: exponential, or the server's Retry-After (capped). */
export function backoffMs(attempt, retryAfter = null) {
  const base = 500 * 2 ** attempt + Math.random() * 250;
  const asked = Number(retryAfter);
  return Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(base, asked * 1000), 20000) : base;
}

export async function getJson(url, { retries = 4, timeoutMs = 30000, headers = {}, wantHeaders = false } = {}) {
  let lastErr;
  let host = '';
  try { host = new URL(url).host; } catch { /* fetch reports a bad URL below */ }
  let profile = hostProfile.get(host) ?? (process.env.SSP_HTTP_PROFILE === 'minimal' ? 1 : 0);
  let switched = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      stats.requests++;
      let res = await send(url, profile, headers, timeoutMs);
      if (res.status === 406 && !switched) { // refused for how we asked: ask once more, differently, right now
        switched = true;
        profile = 1 - profile;
        stats.requests++;
        stats.fallbacks++;
        await res.text().catch(() => {});
        res = await send(url, profile, headers, timeoutMs);
        if (res.ok) hostProfile.set(host, profile);
      }
      if (res.status === 404) { const e = new Error(`404 ${redact(url)}`); e.status = 404; throw e; }
      if (res.status === 401 || res.status === 403 || res.status === 422) { const e = new Error(redact(`${res.status} ${url}: ${(await res.text()).slice(0, 200)}`)); e.status = res.status; e.headers = res.headers; throw e; }
      if (!res.ok) { // 429, 5xx, and a 406 that both profiles got: retried below
        const e = new Error(res.status === 406 ? 'HTTP 406 (both header profiles refused; run deploy/probe-mlb.sh on this machine)' : `HTTP ${res.status}`);
        e.retryAfter = res.headers.get('retry-after');
        throw e;
      }
      const text = await res.text();
      stats.bytes += text.length;
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`not JSON (${text.length} bytes)`); }
      return wantHeaders ? { json, headers: res.headers } : json;
    } catch (err) {
      lastErr = err;
      if (err.status) throw err; // definitive answers are not retried
      if (attempt < retries) { stats.retries++; await new Promise((r) => setTimeout(r, backoffMs(attempt, err.retryAfter))); }
    }
  }
  throw new Error(redact(`GET ${url} failed after ${retries + 1} attempts: ${lastErr?.message}`));
}

/** Run fn over items with at most `limit` in flight. Preserves order. */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  });
  await Promise.all(workers);
  return out;
}

export async function readJson(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

/** Atomic write, so a crashed run never leaves a half-written file behind. */
export async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, path);
}

/** Calendar date (YYYY-MM-DD) in US Eastern time, where sports "days" live. */
export function etDate(d = new Date(), offsetDays = 0) {
  const shifted = new Date(d.getTime() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(shifted);
}

export const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '').replace(/[^a-z]/g, '');

/** "+630" / "-110" / "EVEN" -> number, anything else -> null. */
export function parseAmerican(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && /^(even|ev|pk)$/i.test(v.trim())) return 100;
  const n = Number(String(v).replace('+', ''));
  return Number.isFinite(n) && Math.abs(n) >= 100 ? n : null;
}

/** "o43.5" / "-13.5" / 43.5 -> number. */
export function parseLine(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && /^(pk|pick|even)/i.test(v.trim())) return 0; // pick'em
  const n = Number(String(v).replace(/^[ou]/i, '').replace('+', ''));
  return Number.isFinite(n) ? n : null;
}
