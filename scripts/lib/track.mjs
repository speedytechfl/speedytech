// Track record + accuracy: every call the board makes (over or under) is written down BEFORE
// its game and graded automatically AFTER it, so the advice is judged on results.
//
// Rules (kept in one place so the page and this file never disagree):
//  - A play is recorded once, keyed league|gameId|playerId|marketKey, and never rewritten
//    except to attach its grade. If the line moves later, the recorded line stays.
//  - Plays are only recorded for games that have not started (checked against the clock, not
//    against the feed's game state), and never from a board file more than 6 hours old.
//  - Grading reads the finished game from the league's history file, matched by game id,
//    and never happens before the recorded start time.
//  - Push (landed exactly on the line): counted apart, not a win or a loss.
//  - Void (left out of accuracy): the player did not play; a listed starting pitcher did not
//    start; the game was postponed (played more than 36 hours from the recorded time, or no
//    final a week later); or, NFL only, he has no box-score line and ESPN's game roster could
//    not confirm whether he played.
//  - NFL: the box score lists only players with a stat. A player with no line whom ESPN's game
//    roster shows as having played is graded as 0 (what a sportsbook does); one it shows as
//    "did not play" is void.
//  - Full play rows are kept for ROW_DAYS (always while ungraded). Older graded rows are
//    first folded into per-day counters (`daily`), so all-time accuracy never loses history.
import { readdir, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import * as M from '../../site/lib/markets.js';
import { bookRows, topPlays } from '../../site/lib/data.js';
import { wilsonInterval } from '../../site/lib/edge.js';
import { readJson, writeJson, etDate } from './http.mjs';

const { LEAGUES, marketValue, statIndexOf } = M;

export const SCHEMA = 2;
/** Full play rows are kept this many days after their game (ungraded rows are always kept). */
export const ROW_DAYS = 14;
/** If the file would grow past this, the oldest graded days are folded early. */
export const MAX_BYTES = 2_500_000;
/** Day counters older than this are merged into month counters (totals unchanged). */
export const DAY_COUNTER_DAYS = 60;
/** Fewer graded picks than this: "too few to judge". */
export const ENOUGH = 30;
/** "Popular" = one of the league's top-25 offensive names (data.js starRanks). */
export const STAR_TOP = 25;
/** "Top" plays: weighed reasons reach this score (the board leans at 1.5). */
export const STRONG_SCORE = 4;
/** A 6-pick flex entry needs roughly this hit rate per leg to break even (assumed payouts). */
export const BREAK_EVEN = 0.542;
/** One-play props: too swingy to headline (same list topPlays skips). */
const SKIP_MARKETS = new Set(['recLong', 'rushLong']);
/** A game that never shows up as final this long after its start is graded void. */
const MISSING_AFTER_MS = 7 * 86400000;
/** A game finally played this far from the time the pick was made for is a different bet: void. */
export const MOVED_MS = 36 * 3600000;
/** Board files older than this are not used to record new picks (the update for that league is failing). */
export const MAX_LIVE_AGE_MS = 6 * 3600000;

export const PAYOUT_NOTE = 'ASSUMED PrizePicks 6-pick payouts: Flex 6/6 = 25x, 5/6 = 2x, 4/6 = 0.4x, otherwise 0; Power 6/6 = 37.5x, otherwise 0. PrizePicks changes its payout tables (and can lower them for popular picks), so treat these as estimates. Entries with a push or a player who did not play are marked "needs manual check": PrizePicks shrinks those entries and the reduced payout is not guessed here.';
export const FLEX6 = { 6: 25, 5: 2, 4: 0.4 };
export const POWER6 = { 6: 37.5 };

/** Stable reason ids (the `key` of data.js factors(), with "out:<id>" collapsed to "out"). */
export const REASON_NAMES = {
  season: 'Season record', form: 'Recent form', role: 'Playing time', out: 'Teammate out', qb: 'Quarterback today',
  matchup: 'Matchup', h2h: 'Past games vs opponent', venue: 'Home / road', blowout: 'Blowout risk', total: 'Game total',
  rest: 'Back-to-back', weather: 'Weather', market: 'Sportsbook price', move: 'Line move', self: 'Own injury', low: 'Low-usage games',
  thin: 'Thin record',
};
export const reasonId = (key) => String(key || '').split(':')[0];
export const STRENGTHS = ['1.5-2.5', '2.5-4', '4+'];
export const CAL_BUCKETS = ['<50', '50-55', '55-60', '60-65', '65+'];

/** Same position filter the board uses (a QB is never shown a tackles prop). Optional, in case markets.js changes. */
const fitsPosition = (league, row) => {
  const ok = typeof M.statsFor === 'function' ? M.statsFor(league, row.player) : null;
  return !ok || !row.market?.sum || row.market.sum.every((k) => ok.has(k));
};

// ---------------------------------------------------------------------------
// Hydration: the same steps as loadHistory / loadLive in site/lib/data.js
// (those use the browser's fetch, so the small setup is repeated here).
// ---------------------------------------------------------------------------
export function hydrateHistory(h, league = h.league) {
  const cfg = LEAGUES[league];
  h.league ??= league;
  h.cfg = cfg;
  h.marketByKey = Object.fromEntries(cfg.markets.map((m) => [m.key, m]));
  h.players = {};
  for (const [g, grp] of Object.entries(h.groups)) {
    grp.idx = statIndexOf(grp);
    h.players[g] = new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: g, _series: {} })]));
  }
  h.teamLast = {};
  h.games.forEach((g, i) => { h.teamLast[g.h] = i; h.teamLast[g.a] = i; });
  h.gameIndexById = new Map(h.games.map((g, i) => [String(g.id), i]));
  return h;
}

export function hydrateLive(v) {
  v.slate ||= []; v.injuries ||= [];
  v.gameById = new Map(v.slate.map((g) => [g.id, g]));
  v.injuryById = new Map(v.injuries.filter((i) => i.id).map((i) => [i.id, i]));
  v.linesByPlayer = new Map();
  for (const l of v.lines?.lines || []) {
    const k = `${l.g}:${l.pid}`;
    if (!v.linesByPlayer.has(k)) v.linesByPlayer.set(k, []);
    v.linesByPlayer.get(k).push(l);
  }
  return v;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
export const playKey = (p) => `${p.league}|${p.gameId}|${p.playerId}|${p.marketKey}`;
const round = (x, p = 4) => Math.round(x * 10 ** p) / 10 ** p;

export function americanToDecimal(price) {
  if (!Number.isFinite(price) || Math.abs(price) < 100) return null;
  return price > 0 ? 1 + price / 100 : 1 + 100 / -price;
}

/** win / loss / push for one side of a line. */
export function gradeValue(side, line, actual) {
  if (actual === line) return 'push';
  const over = actual > line;
  return (side === 'over') === over ? 'win' : 'loss';
}

/** Units won (+) or lost (−). Unstaked plays always return 0. */
export function profitOf(result, units, price) {
  if (!units) return 0;
  if (result === 'loss') return -units;
  if (result !== 'win') return 0;
  const d = americanToDecimal(price);
  return d === null ? 0 : round(units * (d - 1));
}

/** The top two reasons that back the chosen side (falls back to the strongest two of any kind). */
function topReasons(why, side) {
  const want = side === 'over' ? 1 : -1;
  const list = why?.list || [];
  const backing = list.filter((x) => x.dir === want && x.weight > 0);
  return (backing.length ? backing : list).slice(0, 2).map((x) => ({ label: x.label, text: x.text }));
}

/**
 * Estimated chance the pick wins. Priced rows: the cautious sizing estimate behind bet.prob
 * (season record shrunk hard toward the no-vig price). Unpriced rows: row.est (record shrunk
 * toward 50%). Converted to the side actually picked.
 */
function pickProb(row, side) {
  let pOver = null, src = null;
  if (row.bet && Number.isFinite(row.bet.prob)) { pOver = row.bet.side === 'over' ? row.bet.prob : 1 - row.bet.prob; src = 'price'; }
  else if (Number.isFinite(row.est)) { pOver = row.est; src = 'record'; }
  if (pOver === null) return { prob: null, probSrc: null };
  return { prob: round(side === 'over' ? pOver : 1 - pOver), probSrc: src };
}

function rowToPlay(league, row, kind, recordedAt) {
  const staked = kind === 'staked';
  const side = staked ? row.bet.side : row.why.verdict;
  const g = row.game || {};
  const list = row.why?.list || [];
  return {
    key: null, v: SCHEMA,
    league, kind,
    gameId: String(row.lineRec?.gid ?? g.id),
    start: row.lineRec?.start || g.date || null,
    home: g.home || null, away: g.away || null,
    playerId: String(row.player.id), player: row.player.n, team: row.player.t, pos: row.player.p || null, group: row.player.group,
    opp: row.opp || null,
    marketKey: row.marketKey, market: row.market?.label || row.marketKey,
    line: row.line, side,
    price: staked ? row.bet.price : null,
    book: staked ? row.bet.book : null,
    units: staked ? row.bet.units : 0,
    ev: staked ? round(row.bet.ev) : null,
    ...pickProb(row, side),
    score: round(row.why?.score ?? 0, 2),
    star: row.star ?? null,
    seasonHit: row.rec ? `${row.rec.hits}/${row.rec.hits + row.rec.misses}` : null,
    games: row.games ?? null,
    flags: {
      low: (row.lowN || 0) > 0,
      qb: list.some((x) => x.key === 'qb' || (x.key?.startsWith('out:') && x.pos === 'QB')),
      inj: Boolean(row.injury) || list.some((x) => x.key === 'self'),
    },
    why: list.filter((x) => x.dir && x.weight > 0).map((x) => ({ label: reasonId(x.key), dir: x.dir, weight: x.weight })),
    reasons: kind === 'lean' ? null : topReasons(row.why, side),
    recordedAt,
    result: 'pending', actual: null, profit: null, gradedAt: null, note: null,
  };
}

/**
 * Every call the board is making right now, from board rows (as built by bookRows):
 * any row whose lean is over or under (a staked row always leans its bet's side).
 *  - staked: bet.units > 0 (priced, with a suggested stake).
 *  - top:    not staked, and either in the Top plays strip (topPlays over the unstaked rows)
 *            or weighed reasons of at least STRONG_SCORE.
 *  - lean:   every other over/under call.
 * Never: reference-line rows, one-play markets (longest rush/reception), games already started,
 * or a stat outside the player's position (markets.js statsFor, as the board uses).
 */
export function suggestedPlays(league, rows, now = Date.now()) {
  const recordedAt = new Date(now).toISOString();
  const live = rows.filter((r) => !r.reference && !SKIP_MARKETS.has(r.marketKey) && !hasStarted(r, now) && fitsPosition(league, r));
  const out = [];
  const unstaked = [];
  for (const r of live) {
    if (r.bet?.units > 0) out.push(rowToPlay(league, r, 'staked', recordedAt));
    else if (r.why?.verdict === 'over' || r.why?.verdict === 'under') unstaked.push(r);
  }
  const strip = new Set(topPlays(unstaked).rows);
  for (const r of unstaked) out.push(rowToPlay(league, r, strip.has(r) || Math.abs(r.why.score) >= STRONG_SCORE ? 'top' : 'lean', recordedAt));
  for (const p of out) p.key = playKey(p);
  return out;
}

function hasStarted(row, now) {
  const start = Date.parse(row.lineRec?.start || row.game?.date || '');
  if (!Number.isFinite(start) || start <= now) return true;
  return Boolean(row.lineRec?.live) || (row.game?.state && row.game.state !== 'pre');
}

/** Add plays not seen before. Existing plays are never touched (record-once). */
export function recordPlays(ledger, candidates, now = Date.now()) {
  const byKey = new Map(ledger.map((p) => [p.key, p]));
  let added = 0;
  for (const c of candidates) {
    if (byKey.has(c.key)) continue;
    const start = Date.parse(c.start || '');
    if (!Number.isFinite(start) || start <= now) continue; // never record a started game
    byKey.set(c.key, c);
    added++;
  }
  return { plays: [...byKey.values()], added };
}

// ---------------------------------------------------------------------------
// Migration: older ledgers lack the learning fields. Missing = unknown (null), never a crash.
// ---------------------------------------------------------------------------
const DEFAULTS = {
  v: 1, kind: 'lean', gameId: null, start: null, home: null, away: null, playerId: null, player: null, team: null, pos: null, group: null, opp: null,
  marketKey: null, market: null, line: null, side: null, price: null, book: null, units: 0, ev: null, prob: null, probSrc: null,
  score: null, star: null, seasonHit: null, games: null, flags: null, why: null, reasons: null,
  recordedAt: null, result: 'pending', actual: null, profit: null, gradedAt: null, note: null,
};
export function migratePlay(p) {
  if (!p || typeof p !== 'object' || !p.key) return null;
  const q = { ...DEFAULTS };
  for (const [k, val] of Object.entries(p)) if (val !== undefined) q[k] = val;
  if (!p.v) {
    // Version 1 recorded only staked plays and strong unpriced leans: those leans are today's "top".
    if (q.kind === 'lean') q.kind = 'top';
    if (q.prob !== null && q.kind === 'staked') q.probSrc = 'price';
    q.v = 1;
  }
  if (q.kind === 'staked' && q.prob === null) q.probSrc = null;
  return q;
}

/** Drop null fields when writing (migratePlay restores them on read). */
const compact = (p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null && v !== undefined));

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------
/**
 * A player's result in one game from a hydrated history.
 * { state: 'pending' } — game not final yet;
 * { state: 'void', note } — did not play, or cannot be confirmed (the note says which);
 * { state: 'final', value, note? } — the note is set when the value is a confirmed zero
 *   (NFL: he played but has no box-score line).
 * `start` (the time the pick was recorded for) is optional: when given, a game that was
 * finally played more than MOVED_MS away from it is void (postponed or rescheduled).
 */
export function actualValue(h, { playerId, marketKey, gameId, group, start }) {
  const gi = h.gameIndexById?.get(String(gameId));
  if (gi === undefined) return { state: 'pending' };
  const game = h.games[gi];
  const market = h.marketByKey[marketKey];
  if (!market) return { state: 'void', note: `Unknown market ${marketKey}.` };
  const planned = Date.parse(start || ''), played = Date.parse(game.d || '');
  if (Number.isFinite(planned) && Number.isFinite(played) && Math.abs(played - planned) > MOVED_MS) {
    return { state: 'void', note: 'Game was postponed or rescheduled: it was not played at the time this pick was made for.' };
  }
  const grp = h.groups[group || market.group];
  const player = h.players[group || market.group]?.get(String(playerId));
  const row = player?.g.find((r) => r[0] === gi);
  if (!row) {
    const id = String(playerId);
    if (h.league !== 'nfl') return { state: 'void', note: 'Did not play (no box-score line for him in this game).' };
    // NFL box scores list only players who recorded a stat. ESPN's game roster settles it.
    const np = game.np;
    if (np?.z?.includes(id)) return { state: 'final', value: marketValue(market, grp.idx, grp.stats.map(() => 0)) ?? 0, note: 'Played but recorded no stat (per ESPN\'s game roster): graded as 0.' };
    if (np?.x?.includes(id)) return { state: 'void', note: 'Did not play (inactive, or dressed and never entered the game).' };
    if (np) return { state: 'void', note: 'Did not play (not on the game-day roster).' };
    return { state: 'void', unconfirmed: true, note: 'Not confirmed: no box-score line, and the game roster that says whether he played was unavailable. Either he did not play (void) or he played and recorded nothing (0). Check by hand.' };
  }
  if (market.group === 'pit' && (player.p === 'SP') && row[2] !== 1) return { state: 'void', note: 'Did not start (sportsbooks void pitcher props when the listed starter does not start).' };
  const value = marketValue(market, grp.idx, row.slice(3));
  if (value === null) return { state: 'void', note: 'Stat missing from the box score.' };
  return { state: 'final', value };
}

/**
 * Grade (or re-grade, for stat corrections) every play whose game is final.
 * Only the grade fields change: result, actual, profit, note, gradedAt. The pick itself
 * (line, side, price, stake, start) is never rewritten.
 */
export function gradePlays(plays, histories, now = Date.now()) {
  let graded = 0;
  const out = plays.map((p) => {
    const h = histories[p.league];
    if (!h) return p;
    if (Date.parse(p.start) > now) return p; // nothing is graded before its recorded start
    const a = actualValue(h, p);
    let next;
    if (a.state === 'pending') {
      if (p.result !== 'pending') return p; // keep an earlier grade if the game drops out of the file
      if (now - Date.parse(p.start) < MISSING_AFTER_MS) return p;
      next = { result: 'void', actual: null, profit: 0, note: 'No final result a week after the scheduled start (postponed, cancelled or missing from the feed).' };
    } else if (a.state === 'void') {
      next = { result: 'void', actual: null, profit: 0, note: a.note };
    } else {
      const result = gradeValue(p.side, p.line, a.value);
      next = { result, actual: a.value, profit: profitOf(result, p.units, p.price), note: a.note || null };
    }
    if (p.result === next.result && p.actual === next.actual && p.profit === next.profit && (p.note || null) === (next.note || null)) return p;
    graded++;
    return { ...p, ...next, gradedAt: new Date(now).toISOString() };
  });
  return { plays: out, graded };
}

/** Merge a previous ledger with new plays: the previous copy always wins (record-once). */
export function mergeLedger(prev, next) {
  const byKey = new Map();
  for (const p of prev || []) if (p?.key) byKey.set(p.key, p);
  for (const p of next || []) if (p?.key && !byKey.has(p.key)) byKey.set(p.key, p);
  return [...byKey.values()];
}

// ---------------------------------------------------------------------------
// Counters. Every graded play adds one count to each "dimension" it belongs to.
// Counter = [wins, losses, pushes, voids, unitsStaked, unitsWon, probSum(of wins+losses), probN].
// daily = { 'YYYY-MM-DD' | 'YYYY-MM': { league: { dim: counter } } }
// ---------------------------------------------------------------------------
const ZERO = () => [0, 0, 0, 0, 0, 0, 0, 0];

export function strengthOf(score) {
  if (score === null || score === undefined) return null;
  const a = Math.abs(score);
  return a >= 4 ? '4+' : a >= 2.5 ? '2.5-4' : '1.5-2.5';
}
export function calBucket(prob) {
  if (prob === null || prob === undefined) return null;
  return prob < 0.5 ? '<50' : prob < 0.55 ? '50-55' : prob < 0.6 ? '55-60' : prob < 0.65 ? '60-65' : '65+';
}

/** The dimensions one graded play counts toward. */
export function dimsOf(p) {
  const d = new Set(['all', `k:${p.kind}`, `s:${p.side}`, `m:${p.league}:${p.marketKey}`, `pop:${p.star && p.star <= STAR_TOP ? 'star' : 'rest'}`]);
  const st = strengthOf(p.score);
  if (st) d.add(`str:${st}`);
  const cb = calBucket(p.prob);
  if (cb) d.add(`cal:${cb}`);
  for (const r of p.why || []) {
    if (!r?.dir || !r.label) continue;
    d.add(`${(r.dir > 0) === (p.side === 'over') ? 'rw' : 'ra'}:${r.label}`);
  }
  return [...d];
}

function addPlay(daily, p) {
  if (p.result === 'pending') return;
  const day = p.start ? etDate(new Date(p.start)) : 'unknown';
  const slot = ((daily[day] ||= {})[p.league] ||= {});
  const wl = p.result === 'win' || p.result === 'loss';
  for (const dim of dimsOf(p)) {
    const c = (slot[dim] ||= ZERO());
    c[{ win: 0, loss: 1, push: 2, void: 3 }[p.result]]++;
    if (p.result !== 'void' && p.units) { c[4] = round(c[4] + p.units, 4); c[5] = round(c[5] + (p.profit || 0), 4); }
    if (wl && p.prob !== null && p.prob !== undefined) { c[6] = round(c[6] + p.prob, 4); c[7]++; }
  }
}

function addCounters(into, from) {
  for (const [dim, c] of Object.entries(from)) {
    const t = (into[dim] ||= ZERO());
    for (let i = 0; i < t.length; i++) t[i] = round(t[i] + (c[i] || 0), 4);
  }
}

/**
 * Move graded rows older than ROW_DAYS into `daily`, then fold more (oldest graded first)
 * while the file would exceed maxBytes. Ungraded rows are never folded.
 */
export function foldOld(plays, daily, now = Date.now(), { rowDays = ROW_DAYS, maxBytes = MAX_BYTES } = {}) {
  const cutoff = now - rowDays * 86400000;
  const keep = [];
  let folded = 0;
  for (const p of plays) {
    if (p.result !== 'pending' && Date.parse(p.start) < cutoff) { addPlay(daily, p); folded++; } else keep.push(p);
  }
  let rows = keep;
  if (maxBytes && JSON.stringify(rows.map(compact)).length > maxBytes) {
    const graded = rows.filter((p) => p.result !== 'pending').sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    const drop = new Set();
    let size = JSON.stringify(rows.map(compact)).length;
    for (const p of graded) {
      if (size <= maxBytes) break;
      addPlay(daily, p); drop.add(p); folded++;
      size -= JSON.stringify(compact(p)).length + 1;
    }
    rows = rows.filter((p) => !drop.has(p));
  }
  rollMonths(daily, now);
  return { plays: rows, daily, folded };
}

/** Day counters older than DAY_COUNTER_DAYS become month counters (same totals, smaller file). */
function rollMonths(daily, now) {
  const cutoff = etDate(new Date(now - DAY_COUNTER_DAYS * 86400000));
  for (const key of Object.keys(daily)) {
    if (key.length !== 10 || key >= cutoff) continue;
    const month = key.slice(0, 7);
    for (const [lg, dims] of Object.entries(daily[key])) addCounters(((daily[month] ||= {})[lg] ||= {}), dims);
    delete daily[key];
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
/** Accuracy for one counter. Pushes and voids are left out of n. */
export function stat(c = ZERO()) {
  const [w, l, p, v, u, won, ps, pn] = c;
  const n = w + l;
  const ci = n ? wilsonInterval(w, n) : null;
  const out = { wins: w, losses: l, pushes: p, voids: v, n, accuracy: n ? round(w / n) : null, low: ci ? round(ci.low) : null, high: ci ? round(ci.high) : null, enough: n >= ENOUGH, note: n >= ENOUGH ? null : 'too few to judge' };
  if (u) Object.assign(out, { unitsStaked: round(u, 2), unitsWon: round(won, 2), roi: round(won / u) });
  if (pn) out.predicted = round(ps / pn);
  return out;
}

function sumDays(daily, leagues, fromDay = null) {
  const out = {};
  for (const [day, byLeague] of Object.entries(daily)) {
    if (fromDay && (day.length !== 10 || day < fromDay)) continue;
    for (const lg of leagues) if (byLeague[lg]) addCounters(out, byLeague[lg]);
  }
  return out;
}

function report(c, rows, label) {
  const pick = (prefix) => Object.fromEntries(Object.entries(c).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), stat(v)]));
  const markets = Object.entries(pick('m:')).map(([k, s]) => {
    const [lg, mk] = k.split(':');
    return { key: k, league: lg, marketKey: mk, label: LEAGUES[lg]?.markets.find((m) => m.key === mk)?.label || mk, ...s };
  }).sort((a, b) => b.n - a.n);
  const ids = new Set(Object.keys(c).filter((k) => /^r[wa]:/.test(k)).map((k) => k.slice(3)));
  const reasons = [...ids].map((id) => {
    const w = stat(c[`rw:${id}`]), a = stat(c[`ra:${id}`]);
    return { id, name: REASON_NAMES[id] || id, with: w, against: a, needsReview: w.n >= ENOUGH && w.high < 0.5 };
  }).sort((x, y) => y.with.n - x.with.n);
  const cal = pick('cal:');
  return {
    label,
    plays: rows.length,
    pending: rows.filter((p) => p.result === 'pending').length,
    pendingByKind: rows.filter((p) => p.result === 'pending').reduce((m, p) => ((m[p.kind] = (m[p.kind] || 0) + 1), m), {}),
    all: stat(c.all),
    byKind: pick('k:'),
    bySide: pick('s:'),
    byStrength: Object.fromEntries(STRENGTHS.map((s) => [s, stat(c[`str:${s}`])])),
    byPopularity: { star: stat(c['pop:star']), rest: stat(c['pop:rest']) },
    byMarket: markets,
    byReason: reasons,
    calibration: CAL_BUCKETS.filter((b) => c[`cal:${b}`]).map((b) => ({ bucket: b, ...stat(c[`cal:${b}`]) })),
    units: stat(c['k:staked']),
  };
}

/**
 * Accuracy per league and overall, all-time and last 7 days. Built from the folded day
 * counters plus the graded rows still in the ledger, so dropping rows never changes it.
 */
export function summarize(plays, daily = {}, now = Date.now()) {
  const all = JSON.parse(JSON.stringify(daily));
  for (const p of plays) addPlay(all, p);
  const from7 = etDate(new Date(now - 6 * 86400000));
  const leagues = Object.keys(LEAGUES);
  const one = (lgs, label) => {
    const rows = plays.filter((p) => lgs.includes(p.league));
    const r = report(sumDays(all, lgs), rows, label);
    r.last7 = stat(sumDays(all, lgs, from7).all);
    return r;
  };
  return { overall: one(leagues, 'All leagues'), leagues: Object.fromEntries(leagues.map((lg) => [lg, one([lg], LEAGUES[lg].name)])) };
}

// ---------------------------------------------------------------------------
// Pick'em entries (picks/*.json)
// ---------------------------------------------------------------------------
export function leagueOfFile(file, name) {
  const s = `${file.league || ''} ${file.slate || ''} ${name}`.toLowerCase();
  return Object.keys(LEAGUES).find((k) => new RegExp(`\\b${k}\\b`).test(s)) || null;
}

export function gradeEntry(entry, league, histories) {
  const h = histories[league];
  const legs = entry.legs.map((l) => {
    const leg = { player: l.player, playerId: String(l.playerId), team: l.team || null, opp: l.opp || null, gameId: String(l.gameId), marketKey: l.marketKey, market: l.market || l.marketKey, line: l.line, side: l.side, result: 'pending', actual: null, note: null };
    if (!h) return { ...leg, note: `No ${league || 'league'} history loaded.` };
    if (!['over', 'under'].includes(leg.side) || !Number.isFinite(leg.line)) return { ...leg, result: 'void', note: 'Leg has no usable line or side.' };
    const a = actualValue(h, { ...leg, start: l.start || null });
    if (a.state === 'void') return { ...leg, result: 'void', note: a.note };
    if (a.state === 'final') return { ...leg, actual: a.value, result: gradeValue(leg.side, leg.line, a.value), note: a.note || null };
    return leg;
  });
  const count = (r) => legs.filter((l) => l.result === r).length;
  const hits = count('win'), pending = count('pending'), odd = count('push') + count('void');
  let status, flex = null, power = null;
  if (pending) status = 'pending';
  else if (odd) status = 'needs manual check';
  else if (legs.length !== 6) status = 'needs manual check';
  else { status = 'graded'; flex = FLEX6[hits] ?? 0; power = POWER6[hits] ?? 0; }
  return { name: entry.name, theme: entry.theme || null, league, size: legs.length, legs, hits, misses: count('loss'), pending, status, flexMultiplier: flex, powerMultiplier: power };
}

export async function gradeEntryFiles(picksDir, histories) {
  let names = [];
  try { names = (await readdir(picksDir)).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const file = await readJson(join(picksDir, n));
    if (!file || !Array.isArray(file.entries)) continue;
    const league = leagueOfFile(file, n);
    for (const e of file.entries) {
      if (!Array.isArray(e.legs)) continue;
      out.push({ id: `${basename(n, '.json')}#${e.name}`, file: n, slate: file.slate || null, created: file.created || null, ...gradeEntry(e, league, histories) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// One full run: read data files, record, grade, fold, write track.json.
// ---------------------------------------------------------------------------
export async function runTrack({ dataDir, picksDir, now = Date.now(), leagues = Object.keys(LEAGUES), log = () => {}, maxBytes = MAX_BYTES }) {
  // A ledger that exists but cannot be read must stop the run: starting over would erase history.
  let prevFile = null;
  try { prevFile = JSON.parse(await readFile(join(dataDir, 'track.json'), 'utf8')); } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`track.json exists but cannot be read (${err.message}); left untouched`);
  }
  if (prevFile && (typeof prevFile !== 'object' || (prevFile.plays !== undefined && !Array.isArray(prevFile.plays)))) throw new Error('track.json is not a ledger; left untouched');
  let plays = mergeLedger((prevFile?.plays || []).map(migratePlay).filter(Boolean), []);
  const daily = prevFile?.daily && typeof prevFile.daily === 'object' ? prevFile.daily : {};
  const histories = {}, recorded = {};
  for (const lg of leagues) {
    const raw = await readJson(join(dataDir, `${lg}.json`));
    if (!raw) { log(`track: ${lg}: no history file, skipped`); continue; }
    const h = hydrateHistory(raw, lg);
    histories[lg] = h;
    const liveRaw = await readJson(join(dataDir, `${lg}-live.json`));
    if (!liveRaw) { recorded[lg] = 0; continue; }
    const age = now - Date.parse(liveRaw.generatedAt || '');
    if (Number.isFinite(age) && age > MAX_LIVE_AGE_MS) { recorded[lg] = 0; log(`track: ${lg}: board file is ${Math.round(age / 3600000)}h old, no new picks recorded from it`); continue; }
    try {
      const rows = bookRows(h, hydrateLive(liveRaw));
      const r = recordPlays(plays, suggestedPlays(lg, rows, now), now);
      plays = r.plays; recorded[lg] = r.added;
    } catch (err) {
      recorded[lg] = 0;
      log(`track: ${lg}: could not build suggestions — ${err.message}`);
    }
  }
  const g = gradePlays(plays, histories, now);
  const f = foldOld(g.plays, daily, now, { maxBytes });
  plays = f.plays.sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || a.key.localeCompare(b.key));
  const entries = await gradeEntryFiles(picksDir, histories);
  const out = {
    generatedAt: new Date(now).toISOString(),
    schema: SCHEMA,
    rules: {
      recorded: `Every over/under call on the board, for games not yet started, saved once (a later line move does not change it). Kinds: staked = a suggested stake at a real price; top = in the Top plays strip or weighed reasons of ${STRONG_SCORE}+; lean = every other call. Never recorded: reference lines, longest reception/rush, stats outside the player's position.`,
      graded: 'Win, loss or push against the saved line, from the final box score of that exact game. Push = landed exactly on the line. Void = the player did not play, a listed starting pitcher did not start, or the game was postponed (not played within 36 hours of its scheduled time, or no final a week later). NFL box scores list only players with a stat: a player with no line whom ESPN\'s game roster shows as having played is graded as 0; if that roster is unavailable the pick is void and its note says it could not be confirmed.',
      accuracy: `Accuracy = wins ÷ (wins + losses); pushes and voids are left out (they are counted and shown separately). Ranges are Wilson 95% intervals. Under ${ENOUGH} graded picks = too few to judge. 50% is a coin flip; a 6-pick flex needs about ${Math.round(BREAK_EVEN * 1000) / 10}% per leg to break even (assumed payouts). Units and ROI count staked plays only.`,
      storage: `Full rows are kept ${ROW_DAYS} days (always while ungraded); older graded rows are folded into daily counters, so all-time numbers keep every pick.`,
    },
    breakEven: BREAK_EVEN,
    enough: ENOUGH,
    payoutNote: PAYOUT_NOTE,
    summary: summarize(plays, daily, now),
    entries,
    plays: plays.map(compact),
    daily,
  };
  await writeJson(join(dataDir, 'track.json'), out);
  return { out, recorded, graded: g.graded, folded: f.folded };
}
