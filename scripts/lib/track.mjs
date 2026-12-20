// Track record: every play the board suggests is written down BEFORE its game and graded
// automatically AFTER it, so the app's advice can be judged on results, not on how it reads.
//
// Rules (kept in one place so the page and this file never disagree):
//  - A play is recorded once, keyed league|gameId|playerId|marketKey, and never rewritten
//    except to attach its grade. If the line moves later, the recorded line stays.
//  - Plays are only recorded for games that have not started.
//  - Grading reads the finished game from the league's history file.
import { readdir } from 'node:fs/promises';
import { join, basename } from 'node:path';
import * as M from '../../site/lib/markets.js';

const { LEAGUES, marketValue, statIndexOf } = M;
/** Same position filter the board uses (a QB is never shown a tackles prop). Optional, in case markets.js changes. */
const fitsPosition = (league, row) => {
  const ok = typeof M.statsFor === 'function' ? M.statsFor(league, row.player) : null;
  return !ok || !row.market?.sum || row.market.sum.every((k) => ok.has(k));
};
import { bookRows, topPlays } from '../../site/lib/data.js';
import { readJson, writeJson } from './http.mjs';

export const KEEP_DAYS = 120;
/** A lean is recorded when its weighed reasons reach this score (the board leans at 1.5; on the Dec 2026 NFL board about 4% of rows reach 4). */
export const STRONG_SCORE = 4;
/** One-play props: too swingy to headline (same list topPlays skips). */
const SKIP_MARKETS = new Set(['recLong', 'rushLong']);
/** A game that never shows up as final this long after its start is graded void. */
const MISSING_AFTER_MS = 7 * 86400000;

export const PAYOUT_NOTE = 'ASSUMED PrizePicks 6-pick payouts: Flex 6/6 = 25x, 5/6 = 2x, 4/6 = 0.4x, otherwise 0; Power 6/6 = 37.5x, otherwise 0. PrizePicks changes its payout tables (and can lower them for popular picks), so treat these as estimates. Entries with a push or a player who did not play are marked "needs manual check": PrizePicks shrinks those entries and the reduced payout is not guessed here.';
export const FLEX6 = { 6: 25, 5: 2, 4: 0.4 };
export const POWER6 = { 6: 37.5 };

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

/** Units won (+) or lost (−). Leans carry no stake, so they always return 0. */
export function profitOf(result, units, price) {
  if (!units) return 0;
  if (result === 'loss') return -units;
  if (result !== 'win') return 0;
  const d = americanToDecimal(price);
  return d === null ? 0 : round(units * (d - 1));
}

const round = (x, p = 4) => Math.round(x * 10 ** p) / 10 ** p;

/** The top two reasons that back the chosen side (falls back to the strongest two of any kind). */
function topReasons(why, side) {
  const want = side === 'over' ? 1 : -1;
  const list = why?.list || [];
  const backing = list.filter((x) => x.dir === want && x.weight > 0);
  return (backing.length ? backing : list).slice(0, 2).map((x) => ({ label: x.label, text: x.text }));
}

function rowToPlay(league, row, kind, recordedAt) {
  const staked = kind === 'staked';
  const side = staked ? row.bet.side : row.why.verdict;
  const g = row.game || {};
  return {
    key: null,
    league, kind,
    gameId: String(row.lineRec?.gid ?? g.id),
    start: row.lineRec?.start || g.date || null,
    home: g.home || null, away: g.away || null,
    playerId: String(row.player.id), player: row.player.n, team: row.player.t, pos: row.player.p || null, group: row.player.group,
    opp: row.opp || null,
    marketKey: row.marketKey, market: row.market?.label || row.marketKey,
    line: row.line, side,
    price: staked ? row.bet.price : null,
    book: staked ? row.bet.book : (row.lineRec?.books?.[0]?.b || null),
    units: staked ? row.bet.units : 0,
    prob: staked ? round(row.bet.prob) : null,
    ev: staked ? round(row.bet.ev) : null,
    score: round(row.why?.score ?? 0, 2),
    star: row.star ?? null,
    seasonHit: row.rec ? `${row.rec.hits}/${row.rec.hits + row.rec.misses}` : null,
    reasons: topReasons(row.why, side),
    recordedAt,
    result: 'pending', actual: null, profit: null, gradedAt: null, note: null,
  };
}

/**
 * The plays the board is suggesting right now, from board rows (as built by bookRows).
 *  - staked: any row with bet.units > 0 (it has a real two-way price).
 *  - lean:   rows with NO two-way price (the whole NFL feed today) whose reasons give a
 *            side (verdict over/under), restricted to (a) the rows topPlays would put in
 *            the Top plays strip, plus (b) any row whose weighed score is at least
 *            STRONG_SCORE (4; the board itself leans at 1.5). No stake: graded W/L only.
 * Never: reference-line rows, one-play markets (longest rush/reception), games already started,
 * or a stat outside the player's position (markets.js statsFor, as the board uses).
 */
export function suggestedPlays(league, rows, now = Date.now()) {
  const recordedAt = new Date(now).toISOString();
  const live = rows.filter((r) => !r.reference && !SKIP_MARKETS.has(r.marketKey) && !hasStarted(r, now) && fitsPosition(league, r));
  const out = [];
  for (const r of live) if (r.bet?.units > 0) out.push(rowToPlay(league, r, 'staked', recordedAt));
  const unpriced = live.filter((r) => !r.mkt && !(r.bet?.units > 0) && (r.why?.verdict === 'over' || r.why?.verdict === 'under'));
  const picked = new Set(topPlays(unpriced).rows);
  for (const r of unpriced) if (picked.has(r) || Math.abs(r.why.score) >= STRONG_SCORE) out.push(rowToPlay(league, r, 'lean', recordedAt));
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

/**
 * A player's result in one game from a hydrated history.
 * { state: 'pending' } — game not final yet; { state: 'void', note } — did not play;
 * { state: 'final', value }.
 */
export function actualValue(h, { playerId, marketKey, gameId, group }) {
  const gi = h.gameIndexById?.get(String(gameId));
  if (gi === undefined) return { state: 'pending' };
  const market = h.marketByKey[marketKey];
  if (!market) return { state: 'void', note: `unknown market ${marketKey}` };
  const grp = h.groups[group || market.group];
  const player = h.players[group || market.group]?.get(String(playerId));
  const row = player?.g.find((r) => r[0] === gi);
  if (!row) return { state: 'void', note: 'No box-score line for him in this game: he did not play, or (NFL) recorded no stat at all. Check manually.' };
  if (market.group === 'pit' && (player.p === 'SP') && row[2] !== 1) return { state: 'void', note: 'Did not start (sportsbooks void pitcher props when the listed starter does not start).' };
  const value = marketValue(market, grp.idx, row.slice(3));
  if (value === null) return { state: 'void', note: 'Stat missing from the box score.' };
  return { state: 'final', value };
}

/** Grade (or re-grade, for stat corrections) every play whose game is final. */
export function gradePlays(plays, histories, now = Date.now()) {
  let graded = 0;
  const out = plays.map((p) => {
    const h = histories[p.league];
    if (!h) return p;
    const a = actualValue(h, p);
    let next;
    if (a.state === 'pending') {
      if (p.result !== 'pending') return p; // keep an earlier grade if the game drops out of the file
      if (now - Date.parse(p.start) < MISSING_AFTER_MS) return p;
      next = { result: 'void', actual: null, profit: 0, note: 'No final result found a week after the scheduled start (postponed or missing).' };
    } else if (a.state === 'void') {
      next = { result: 'void', actual: null, profit: 0, note: a.note };
    } else {
      const result = gradeValue(p.side, p.line, a.value);
      next = { result, actual: a.value, profit: profitOf(result, p.units, p.price), note: null };
    }
    if (p.result === next.result && p.actual === next.actual && p.profit === next.profit) return p;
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

export function prune(plays, now = Date.now(), days = KEEP_DAYS) {
  const cutoff = now - days * 86400000;
  return plays.filter((p) => !(Date.parse(p.start) < cutoff));
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
function tally(plays) {
  const s = { plays: plays.length, pending: 0, graded: 0, wins: 0, losses: 0, pushes: 0, voids: 0, winRate: null, unitsStaked: 0, unitsWon: 0, roi: null };
  for (const p of plays) {
    if (p.result === 'pending') { s.pending++; continue; }
    if (p.result === 'void') { s.voids++; continue; }
    s.graded++;
    if (p.result === 'win') s.wins++;
    else if (p.result === 'loss') s.losses++;
    else if (p.result === 'push') s.pushes++;
    s.unitsStaked += p.units || 0;
    s.unitsWon += p.profit || 0;
  }
  s.unitsStaked = round(s.unitsStaked, 2);
  s.unitsWon = round(s.unitsWon, 2);
  s.winRate = s.wins + s.losses ? round(s.wins / (s.wins + s.losses)) : null;
  s.roi = s.unitsStaked ? round(s.unitsWon / s.unitsStaked) : null;
  return s;
}

const groupBy = (plays, keyOf) => {
  const m = {};
  for (const p of plays) (m[keyOf(p)] ||= []).push(p);
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, tally(v)]));
};

function breakdown(plays) {
  const markets = groupBy(plays, (p) => `${p.league}:${p.marketKey}`);
  for (const [k, v] of Object.entries(markets)) v.label = plays.find((p) => `${p.league}:${p.marketKey}` === k)?.market || k;
  return { ...tally(plays), bySide: groupBy(plays, (p) => p.side), byKind: groupBy(plays, (p) => p.kind), byMarket: markets };
}

/**
 * Win rate leaves out pushes and voids. Units staked counts graded plays (win, loss, push);
 * voids are as if never placed. ROI = units won / units staked. Leans add 0 to both.
 */
export function summarize(plays) {
  const leagues = {};
  for (const lg of Object.keys(LEAGUES)) leagues[lg] = breakdown(plays.filter((p) => p.league === lg));
  return { overall: breakdown(plays), leagues };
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
    const a = actualValue(h, leg);
    if (a.state === 'void') return { ...leg, result: 'void', note: a.note };
    if (a.state === 'final') return { ...leg, actual: a.value, result: gradeValue(leg.side, leg.line, a.value) };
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
// One full run: read data files, record, grade, write track.json.
// ---------------------------------------------------------------------------
export async function runTrack({ dataDir, picksDir, now = Date.now(), leagues = Object.keys(LEAGUES), log = () => {} }) {
  const prevFile = await readJson(join(dataDir, 'track.json'));
  let plays = mergeLedger(prevFile?.plays, []);
  const histories = {}, recorded = {};
  for (const lg of leagues) {
    const raw = await readJson(join(dataDir, `${lg}.json`));
    if (!raw) { log(`track: ${lg}: no history file, skipped`); continue; }
    const h = hydrateHistory(raw, lg);
    histories[lg] = h;
    const liveRaw = await readJson(join(dataDir, `${lg}-live.json`));
    if (!liveRaw) { recorded[lg] = 0; continue; }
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
  plays = prune(g.plays, now).sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || a.key.localeCompare(b.key));
  const entries = await gradeEntryFiles(picksDir, histories);
  const out = {
    generatedAt: new Date(now).toISOString(),
    rules: {
      recorded: `Staked: every board row with a suggested stake (bet.units > 0, priced). Lean (no stake, graded win/loss only): rows with no two-way price whose reasons point over or under and that either appear in the Top plays strip or score ${STRONG_SCORE}+ in weighed reasons. Longest-reception/rush props and reference lines are never recorded. Recorded once before the game; a later line move does not change it.`,
      graded: 'Win/loss/push against the recorded line using the final box score. Void = no box-score line for the player (did not play; in the NFL also a player who recorded no stat at all) or a listed starting pitcher who did not start; voids count for nothing. Unit profit: win = units × (decimal odds − 1), loss = −units.',
      summary: 'Win rate excludes pushes and voids. Units staked = staked plays graded win/loss/push. ROI = units won ÷ units staked.',
      keepDays: KEEP_DAYS,
    },
    payoutNote: PAYOUT_NOTE,
    plays,
    entries,
    summary: summarize(plays),
  };
  await writeJson(join(dataDir, 'track.json'), out);
  return { out, recorded, graded: g.graded };
}
