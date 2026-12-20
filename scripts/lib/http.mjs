// Small fetch helpers: retries with backoff, a concurrency pool, a disk cache.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

const UA = 'speedy-sports-props/1.0 (personal stats dashboard)';
export const stats = { requests: 0, bytes: 0, retries: 0 };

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
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      stats.requests++;
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 404) { const e = new Error(`404 ${redact(url)}`); e.status = 404; throw e; }
      if (res.status === 401 || res.status === 403 || res.status === 422) { const e = new Error(redact(`${res.status} ${url}: ${(await res.text()).slice(0, 200)}`)); e.status = res.status; e.headers = res.headers; throw e; }
      if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.retryAfter = res.headers.get('retry-after'); throw e; } // 429 and 5xx: retried below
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
