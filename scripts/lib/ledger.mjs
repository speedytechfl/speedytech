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

/** The copy with the most history wins; ties go to the most graded, then the newest. */
export function pickLedger(candidates) {
  let best = null;
  for (const c of candidates) {
    if (!c || !isLedger(c.ledger)) continue;
    const score = [ledgerTotal(c.ledger), ledgerGraded(c.ledger), Date.parse(c.ledger.generatedAt || '') || 0];
    if (!best || score[0] > best.score[0] || (score[0] === best.score[0] && (score[1] > best.score[1] || (score[1] === best.score[1] && score[2] > best.score[2])))) best = { ...c, score };
  }
  return best;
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
