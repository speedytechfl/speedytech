// Keeping the track record safe between runs, and checking the site before it is published.
// Pure functions (unit tested); scripts/state.mjs and scripts/verify.mjs do the file work.
import { createHash } from 'node:crypto';

/** A ledger is usable if it is an object with a list of plays. */
export const isLedger = (t) => Boolean(t) && typeof t === 'object' && Array.isArray(t.plays);

/**
 * Every pick the ledger has ever held: rows still listed plus rows folded into counters.
 * Folding moves a graded row into the "all" counter of its day, so this number can only
 * go up from one run to the next. If it goes down, history was lost.
 */
export function ledgerTotal(t) {
  if (!isLedger(t)) return -1;
  let n = t.plays.length;
  for (const byLeague of Object.values(t.daily || {})) {
    for (const dims of Object.values(byLeague || {})) {
      const c = dims?.all;
      if (Array.isArray(c)) n += (c[0] || 0) + (c[1] || 0) + (c[2] || 0) + (c[3] || 0);
    }
  }
  return n;
}

/** Graded picks: rows with a result plus everything folded. */
export function ledgerGraded(t) {
  if (!isLedger(t)) return -1;
  return ledgerTotal(t) - t.plays.filter((p) => !p.result || p.result === 'pending').length;
}

/**
 * Seal of a ledger file: SHA-256 over its revision, write time and content. Written as `hash`
 * by the tracker; a copy whose stored hash does not match its content was cut short or altered.
 */
export function ledgerSeal(t) {
  return createHash('sha256').update(JSON.stringify([t.rev ?? null, t.writtenAt ?? null, t.plays || [], t.entries || [], t.daily || {}])).digest('hex');
}

/** 'ok' (sealed and intact), 'legacy' (written before seals existed), 'corrupt' (seal does not match), 'none' (not a ledger). */
export function ledgerIntegrity(t) {
  if (!isLedger(t)) return 'none';
  if (!Number.isInteger(t.rev) || typeof t.hash !== 'string') return 'legacy';
  return ledgerSeal(t) === t.hash ? 'ok' : 'corrupt';
}

const totals = (c) => [ledgerTotal(c.ledger), ledgerGraded(c.ledger), Date.parse(c.ledger.writtenAt || c.ledger.generatedAt || '') || 0];
const moreHistory = (a, b) => a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));

/**
 * Which copy of the ledger to continue from (actions cache, data branch, published site).
 *  1. A copy whose seal does not match its content is set aside.
 *  2. Among sealed, intact copies the highest revision wins.
 *  3. Ties, and files written before revisions existed, fall back to the totals rule: most picks
 *     ever held (rows + folded counters), then most graded, then newest. A legacy copy that
 *     holds MORE picks than the best sealed one also wins: a revision number must never
 *     outrank history that actually exists.
 *  4. Only if nothing else is left is a copy with a broken seal used (better than starting over),
 *     and `warning` says so.
 * Returns { ...candidate, score, integrity, rejected: [{ from, reason }], warning } or null.
 */
export function pickLedger(candidates) {
  const rejected = [];
  const usable = [], broken = [];
  for (const c of candidates) {
    if (!c || !isLedger(c.ledger)) continue;
    const integrity = ledgerIntegrity(c.ledger);
    if (integrity === 'corrupt') { broken.push({ ...c, integrity }); rejected.push({ from: c.from, reason: 'its seal does not match its content (cut short or altered)' }); } else usable.push({ ...c, integrity, score: totals(c) });
  }
  let best = null;
  for (const c of usable) {
    if (!best) { best = c; continue; }
    const bothSealed = c.integrity === 'ok' && best.integrity === 'ok';
    if (bothSealed && c.ledger.rev !== best.ledger.rev) { if (c.ledger.rev > best.ledger.rev) best = c; continue; }
    if (moreHistory(c.score, best.score)) best = c;
  }
  if (best) return { ...best, rejected, warning: null };
  for (const c of broken) { const score = totals(c); if (!best || moreHistory(score, best.score)) best = { ...c, score }; }
  return best ? { ...best, rejected, warning: `every copy of the track record failed its integrity check; continuing from the ${best.from} copy, which holds the most picks` } : null;
}

/**
 * Did a run lose history? `before` is the ledger the run started from, `after` what it wrote.
 * Returns null when fine, or a sentence saying what is wrong.
 */
export function ledgerLoss(before, after) {
  if (!isLedger(after)) return 'the new track record is missing or unreadable';
  if (!isLedger(before)) return null;
  const a = ledgerTotal(after), b = ledgerTotal(before);
  if (a < b) return `the new track record holds ${a} picks, the previous one held ${b}`;
  const keys = new Set(after.plays.map((p) => p.key));
  const dropped = before.plays.filter((p) => (!p.result || p.result === 'pending') && !keys.has(p.key));
  if (dropped.length) return `${dropped.length} ungraded pick(s) disappeared (first: ${dropped[0].key})`;
  return null;
}

/** Changes only when the picks, entries or counters change (not on every rebuild). */
export function ledgerHash(t) {
  if (!isLedger(t)) return 'none';
  return createHash('sha1').update(JSON.stringify([t.plays, t.entries || [], t.daily || {}])).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Pre-publish checks
// ---------------------------------------------------------------------------
/** GitHub refuses files over 100 MB; Pages sites should stay under 1 GB. Leave a wide margin. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SITE_BYTES = 400 * 1024 * 1024;

/** Problems with one league's pair of files ([] = fine). */
export function checkLeague(league, history, live) {
  const out = [];
  if (!history || typeof history !== 'object') return [`${league}.json is missing or unreadable`];
  if (!Array.isArray(history.games) || !history.games.length) out.push(`${league}.json has no games`);
  if (!history.groups || !Object.values(history.groups).some((g) => Array.isArray(g?.players) && g.players.length)) out.push(`${league}.json has no players`);
  if (!history.teams || Object.keys(history.teams).length < 28) out.push(`${league}.json has too few teams`);
  if (!live || typeof live !== 'object') out.push(`${league}-live.json is missing or unreadable`);
  else {
    if (!Array.isArray(live.slate)) out.push(`${league}-live.json has no slate list`);
    // Absent in files written before the key existed; when present it must be a list.
    if (live.upcoming !== undefined && !Array.isArray(live.upcoming)) out.push(`${league}-live.json has an unreadable upcoming list`);
    if (!Array.isArray(live.injuries)) out.push(`${league}-live.json has no injuries list`);
    if (!live.lines || !Array.isArray(live.lines.lines) || !Array.isArray(live.lines.dfs)) out.push(`${league}-live.json has no lines lists`);
  }
  return out;
}

/** A secret (or anything shaped like a key in a URL) must never be in a published file. */
export function findSecret(text, secrets = []) {
  for (const s of secrets) if (s && s.length >= 8 && text.includes(s)) return 'a secret value';
  const m = text.match(/api_?key=(?!\*\*\*)[A-Za-z0-9]{8,}/i);
  return m ? 'an API key in a URL' : null;
}

/**
 * Research-archive material must never be published: segments, manifests, the registry, the
 * health and lab reports, or any file carrying archive events or shadow-model probabilities.
 * rel: path inside the publish directory; text: its content when it is a text file (else null).
 * Returns what was found, or null.
 */
export function findResearch(rel, text = null) {
  const path = rel.split('\\').join('/').toLowerCase(), name = path.split('/').pop();
  if (/(^|\/)archive(\/|$)/.test(path) || /(^|\/)lab(\/|$)/.test(path)) return 'a research archive or lab folder';
  if (/\.jsonl(\.gz)?$/.test(name) || /^manifest\.jsonl?$/.test(name)) return 'a research archive file';
  if (name === 'registry.json' || name === 'health.md' || /^lab[-_.]/.test(name) || /^index\.json$/.test(name)) return 'a research archive file';
  if (text !== null && /\.(json|txt|md|jsonl)$/.test(name)) {
    if (/"shadow"\s*:\s*\{/.test(text)) return 'shadow-model probabilities';
    if (/"e"\s*:\s*"(prediction|revision|close|settlement|correction)"/.test(text)) return 'research archive events';
    if (/research archive health|MODEL LAB \(internal\)/i.test(text)) return 'an internal research report';
  }
  return null;
}
