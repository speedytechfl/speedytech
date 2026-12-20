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
//  - FORWARD-TESTED ONLY. Every number here comes from picks written down before their game.
//    There is no backtest and none may be added: a model tried on old games it was tuned on
//    proves nothing.
//  - Audit fields (additive; older rows read as null = unknown, never guessed):
//      pid          prediction id (ids.mjs): league, game, player, market, platform, line, record hour
//      mv           MODEL_VERSION when it was recorded
//      platform     the sportsbook (or app) whose line it was
//      overPrice / underPrice / sidePrice / priceAt   prices on that exact line at record time
//      nvProb       the market's no-vig probability of the picked side (two-sided price only)
//      prob         the model's estimated probability of the picked side
//      closeLine / closeOver / closeUnder / closePrice / closeNv / closeAt   closing line (line history)
//      clvLine      closing line value in line units (+ = the line moved the pick's way)
//      clvProb      the same in probability (both moments two-sided, same line; else null)
//      status       open | settled | void       basis: line | zero | dnp | unknown | missing | game
//      pl           profit/loss of a FLAT 1 UNIT at sidePrice (win pays decimal-1, loss -1,
//                   push/void 0); null when there was no price. No default price is assumed.
//    Once written before kickoff the prediction fields never change (PRED_FIELDS); only the
//    closing and settlement fields are filled in later. enforceFrozen() puts back any
//    prediction field a later run altered.
import { readdir, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import * as M from '../../site/lib/markets.js';
import { bookRows, topPlays } from '../../site/lib/data.js';
import { wilsonInterval } from '../../site/lib/edge.js';
import { readJson, writeJson, etDate } from './http.mjs';
import { noVig, flatProfit, logLossOne, maxDrawdown, clvLine as clvLineOf, clvProb as clvProbOf, breakEvenLeg, sampleSize } from './stats.mjs';
import { playPredictionId } from './ids.mjs';
import { ledgerSeal } from './ledger.mjs';
import { loadHist, closingOf } from './linehist.mjs';

const { LEAGUES, marketValue, statIndexOf } = M;

export const SCHEMA = 3;
/**
 * The version of the model that produced a pick. BUMP RULE: any change to the reasons
 * (data.js factors: a reason added, removed or reworded so that it fires differently), to a
 * weight, to a lean rule (verdictOf / supportedVerdict thresholds, low-usage rule, PRIOR,
 * SIZING_PRIOR) or to how the probability is estimated gets a new version, so results are
 * never pooled across different models without saying so. Wording-only and display changes
 * do not bump it. History: 1.0.0 first versioned model; 1.1.0 zero-stat games in NFL logs and
 * the starter exemption in the low-usage rule (2026-12-20); 1.2.0 no lean when the estimated
 * chance of that side is under 50% (2026-12-20).
 */
export const MODEL_VERSION = '1.2.0';
export const FORWARD_LABEL = 'Forward-tested: every pick was written down before its game and graded after it. Nothing here is a backtest.';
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
/** Which assumed table an entry without its own payout table was read against. */
export const ASSUMED_TABLE = { id: 'assumed-prizepicks-6pick-2026-12', asOf: '2026-12-20', flex: FLEX6, power: POWER6 };
/**
 * Leg win rate at which a 6-pick flex returns its stake on average, solved from the payout
 * table (equal independent legs, no ties): 0.5420596997070077 for 25x / 2x / 0.4x.
 */
export const BREAK_EVEN = breakEvenLeg(FLEX6, 6);
/** The true rate the sample-size sentence is worked for. */
export const TARGET_RATE = 0.56;
export const NEEDED = { one: sampleSize(BREAK_EVEN, TARGET_RATE, { sides: 1 }), two: sampleSize(BREAK_EVEN, TARGET_RATE, { sides: 2 }) };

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

/**
 * The price on the row's exact line: the book whose two-sided price the board de-vigged, else
 * the first book listed. Recorded whether or not the pick is staked. Nothing is filled in:
 * a missing side stays null.
 */
export function priceOf(row) {
  const books = row.lineRec?.books || [];
  const src = (row.mkt && books.find((b) => b.b === row.mkt.book)) || books[0] || null;
  const nv = src ? noVig(src.o, src.u) : null;
  return { platform: row.app || src?.b || null, over: Number.isFinite(src?.o) ? src.o : null, under: Number.isFinite(src?.u) ? src.u : null, nv };
}

function rowToPlay(league, row, kind, recordedAt, srcAt = null) {
  const staked = kind === 'staked';
  const side = staked ? row.bet.side : row.why.verdict;
  const g = row.game || {};
  const list = row.why?.list || [];
  const px = priceOf(row);
  return {
    key: null, v: SCHEMA, pid: null, mv: MODEL_VERSION,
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
    platform: px.platform,
    overPrice: px.over, underPrice: px.under, sidePrice: side === 'over' ? px.over : px.under,
    priceAt: row.lineRec?.snapshotAt ? new Date(row.lineRec.snapshotAt).toISOString() : srcAt,
    nvProb: px.nv ? round(px.nv[side]) : null,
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
    unknownGames: row.unknownN ?? 0,
    recordedAt,
    closeLine: null, closeOver: null, closeUnder: null, closePrice: null, closeNv: null, closeAt: null, clvLine: null, clvProb: null,
    status: 'open', basis: null, pl: null,
    result: 'pending', actual: null, profit: null, gradedAt: null, note: null,
  };
}

/** Fields that may be filled in after the game starts. Everything else is the prediction and is frozen. */
export const LATER_FIELDS = ['closeLine', 'closeOver', 'closeUnder', 'closePrice', 'closeNv', 'closeAt', 'clvLine', 'clvProb', 'status', 'basis', 'pl', 'result', 'actual', 'profit', 'gradedAt', 'note'];
const LATER = new Set(LATER_FIELDS);
/** The prediction fields of a play (everything that is not a closing or settlement field). */
export const predictionOf = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => !LATER.has(k)));

/**
 * Append-only guard. `before` = plays as read at the start of the run, `after` = plays about
 * to be written. Any prediction field of an existing play that differs is put back, and the
 * number of plays repaired is returned (it should always be 0; a non-zero count is logged).
 */
export function enforceFrozen(before, after) {
  const was = new Map(before.map((p) => [p.key, p]));
  let repaired = 0;
  const plays = after.map((p) => {
    const old = was.get(p.key);
    if (!old) return p;
    const a = predictionOf(old), b = predictionOf(p);
    if (JSON.stringify(a) === JSON.stringify(b) && Object.keys(a).length === Object.keys(b).length) return p;
    repaired++;
    return { ...a, ...Object.fromEntries(LATER_FIELDS.filter((k) => k in p).map((k) => [k, p[k]])) };
  });
  return { plays, repaired };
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
export function suggestedPlays(league, rows, now = Date.now(), srcAt = null) {
  const recordedAt = new Date(now).toISOString();
  const live = rows.filter((r) => !r.reference && !SKIP_MARKETS.has(r.marketKey) && !hasStarted(r, now) && fitsPosition(league, r));
  const out = [];
  const unstaked = [];
  for (const r of live) {
    if (r.bet?.units > 0) out.push(rowToPlay(league, r, 'staked', recordedAt, srcAt));
    else if (r.why?.verdict === 'over' || r.why?.verdict === 'under') unstaked.push(r);
  }
  const strip = new Set(topPlays(unstaked).rows);
  for (const r of unstaked) out.push(rowToPlay(league, r, strip.has(r) || Math.abs(r.why.score) >= STRONG_SCORE ? 'top' : 'lean', recordedAt, srcAt));
  for (const p of out) { p.key = playKey(p); p.pid = playPredictionId(p); }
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
  pid: null, mv: null, platform: null, overPrice: null, underPrice: null, sidePrice: null, priceAt: null, nvProb: null, unknownGames: null,
  closeLine: null, closeOver: null, closeUnder: null, closePrice: null, closeNv: null, closeAt: null, clvLine: null, clvProb: null,
  status: null, basis: null, pl: null,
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
  // Rows written before the audit fields existed. Only what the row itself already states is
  // carried over (a staked row's own price and book); model version, both-sided prices and the
  // market probability stay null = unknown.
  if (q.platform === null && q.book) q.platform = q.book;
  if (q.sidePrice === null && Number.isFinite(q.price)) q.sidePrice = q.price;
  if (!q.pid && q.recordedAt && q.gameId && q.playerId) q.pid = playPredictionId(q);
  if (!q.status) q.status = q.result === 'pending' ? 'open' : q.result === 'void' ? 'void' : 'settled';
  if (q.pl === null && q.result !== 'pending') { const pl = flatProfit(q.result, q.sidePrice); q.pl = pl === null ? null : round(pl); }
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
    return { state: 'void', basis: 'game', note: 'Game was postponed or rescheduled: it was not played at the time this pick was made for.' };
  }
  const grp = h.groups[group || market.group];
  const player = h.players[group || market.group]?.get(String(playerId));
  const row = player?.g.find((r) => r[0] === gi);
  const ZERO_NOTE = 'Played but recorded no stat (per ESPN\'s game roster): graded as 0.';
  const UNKNOWN_NOTE = 'Not confirmed: no box-score line, and the game roster could not settle whether he played. Either he did not play (void) or he played and recorded nothing (0). Check by hand.';
  if (!row) {
    const id = String(playerId);
    if (h.league !== 'nfl') return { state: 'void', basis: 'dnp', note: 'Did not play (no box-score line for him in this game).' };
    // NFL box scores list only players who recorded a stat. ESPN's game roster settles it,
    // five ways: line / confirmed zero / confirmed did not play / unknown / missing.
    if (game.pu?.includes(id)) return { state: 'void', basis: 'unknown', unconfirmed: true, note: UNKNOWN_NOTE };
    const np = game.np;
    if (np?.z?.includes(id)) return { state: 'final', basis: 'zero', value: marketValue(market, grp.idx, grp.stats.map(() => 0)) ?? 0, note: ZERO_NOTE };
    if (np?.x?.includes(id)) return { state: 'void', basis: 'dnp', note: 'Did not play (inactive, or dressed and never entered the game).' };
    if (np) return { state: 'void', basis: 'dnp', note: 'Did not play (not on the game-day roster).' };
    // A roster was read (rc) and he has a game log, yet no row here: every player with a log who
    // played got a row, so he did not play. Without a roster nothing is known.
    if (game.rc && player) return { state: 'void', basis: 'dnp', note: 'Did not play (the game roster does not list him as having played).' };
    return { state: 'void', basis: 'unknown', unconfirmed: true, note: UNKNOWN_NOTE };
  }
  if (market.group === 'pit' && (player.p === 'SP') && row[2] !== 1) return { state: 'void', basis: 'line', note: 'Did not start (sportsbooks void pitcher props when the listed starter does not start).' };
  const value = marketValue(market, grp.idx, row.slice(3));
  if (value === null) return { state: 'void', basis: 'missing', note: 'Stat missing from the box score.' };
  // An all-zero row in a game whose roster was read is a confirmed zero (he played, recorded nothing).
  if (h.league === 'nfl' && game.rc && !row.slice(3).some((v) => v)) return { state: 'final', basis: 'zero', value, note: ZERO_NOTE };
  return { state: 'final', basis: 'line', value };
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
      next = { result: 'void', actual: null, profit: 0, basis: 'missing', note: 'No final result a week after the scheduled start (postponed, cancelled or missing from the feed).' };
    } else if (a.state === 'void') {
      next = { result: 'void', actual: null, profit: 0, basis: a.basis || null, note: a.note };
    } else {
      const result = gradeValue(p.side, p.line, a.value);
      next = { result, actual: a.value, profit: profitOf(result, p.units, p.price), basis: a.basis || 'line', note: a.note || null };
    }
    next.status = next.result === 'void' ? 'void' : 'settled';
    const pl = flatProfit(next.result, p.sidePrice);
    next.pl = pl === null ? null : round(pl);
    if (p.result === next.result && p.actual === next.actual && p.profit === next.profit && (p.note || null) === (next.note || null)) {
      // Same grade as before: fill in the audit fields of an older row without calling it a re-grade.
      return p.status === next.status && p.basis === next.basis && p.pl === next.pl ? p : { ...p, status: next.status, basis: next.basis, pl: next.pl };
    }
    graded++;
    return { ...p, ...next, gradedAt: new Date(now).toISOString() };
  });
  return { plays: out, graded };
}

/**
 * Closing lines. Once a pick's game has started, the last line its platform was seen hanging
 * before the start (from the line history) is written to the pick, once, with closing line
 * value. A pick whose platform was never observed again keeps nulls: nothing is guessed.
 * closeFor(play) -> { line, over, under, at } | null.
 */
export function attachClosing(plays, closeFor, now = Date.now()) {
  let closed = 0;
  const out = plays.map((p) => {
    if (p.closeAt || !(Date.parse(p.start) <= now)) return p; // set once, and only after the start
    const c = closeFor(p);
    if (!c || !Number.isFinite(c.line) || !(Date.parse(c.at) < Date.parse(p.start))) return p;
    const nv = noVig(c.over, c.under);
    const cl = clvLineOf(p.side, p.line, c.line);
    const cp = clvProbOf(p.side, { line: p.line, over: p.overPrice, under: p.underPrice }, { line: c.line, over: c.over, under: c.under });
    closed++;
    return {
      ...p, closeLine: c.line, closeOver: c.over ?? null, closeUnder: c.under ?? null,
      closePrice: (p.side === 'over' ? c.over : c.under) ?? null, closeNv: nv ? round(nv[p.side]) : null, closeAt: c.at,
      clvLine: cl === null ? null : round(cl, 2), clvProb: cp === null ? null : round(cp),
    };
  });
  return { plays: out, closed };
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
// The 'all' and 'k:<kind>' counters carry more slots (older files simply lack them = 0):
//   8 brier sum, model      9 log-loss sum, model     10 brier sum, market   11 log-loss sum, market
//   12 picks with BOTH a model and a market probability (wins + losses only)
//   13 clvLine sum   14 clvLine n   15 clvLine > 0   16 clvProb sum   17 clvProb n   18 clvProb > 0
//   19 flat 1-unit profit sum   20 flat n (settled picks that had a price)
// ---------------------------------------------------------------------------
const ZERO = () => [0, 0, 0, 0, 0, 0, 0, 0];
const WIDE = 21;
const widen = (c) => { while (c.length < WIDE) c.push(0); return c; };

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
    if (dim !== 'all' && !dim.startsWith('k:')) continue;
    widen(c);
    const y = p.result === 'win' ? 1 : 0;
    if (wl && Number.isFinite(p.prob) && Number.isFinite(p.nvProb)) {
      c[8] = round(c[8] + (p.prob - y) ** 2, 6); c[9] = round(c[9] + logLossOne(p.prob, y), 6);
      c[10] = round(c[10] + (p.nvProb - y) ** 2, 6); c[11] = round(c[11] + logLossOne(p.nvProb, y), 6); c[12]++;
    }
    if (p.result !== 'void') {
      if (Number.isFinite(p.clvLine)) { c[13] = round(c[13] + p.clvLine, 4); c[14]++; if (p.clvLine > 0) c[15]++; }
      if (Number.isFinite(p.clvProb)) { c[16] = round(c[16] + p.clvProb, 6); c[17]++; if (p.clvProb > 0) c[18]++; }
      if (Number.isFinite(p.pl)) { c[19] = round(c[19] + p.pl, 4); c[20]++; }
    }
  }
}

function addCounters(into, from) {
  for (const [dim, c] of Object.entries(from)) {
    const t = (into[dim] ||= ZERO());
    if (c.length > t.length) widen(t);
    for (let i = 0; i < t.length; i++) t[i] = round(t[i] + (c[i] || 0), i >= 8 ? 6 : 4);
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

/** A value that is only shown once there are enough picks behind it. */
const held = (n, value) => (n >= ENOUGH ? value : null);
const tooFew = (n) => (n >= ENOUGH ? null : `too few to judge (${n} of the ${ENOUGH} needed)`);

/**
 * Forward-test scorecard for one counter. Every figure carries its own sample size and is
 * withheld (null, with a note) under ENOUGH picks.
 *  scoring: Brier score and log loss of the model's probability and of the market's no-vig
 *           probability on the SAME picks (only picks that have both).
 *  clv:     closing line value, average and share positive (line units; probability where
 *           both moments had a two-sided price on the same line).
 *  flat:    profit of a flat 1 unit on every pick that had a price, at that price.
 *  drawdown: the largest fall of that flat-unit total from a peak, measured on daily totals
 *           (monthly for days already rolled into months).
 */
export function forwardStats(c = ZERO(), plSeries = []) {
  const x = widen([...c]);
  const nb = x[12], nl = x[14], np = x[17], nf = x[20];
  const r = (v, d = 4) => round(v, d);
  return {
    label: FORWARD_LABEL, minSample: ENOUGH,
    scoring: {
      n: nb, enough: nb >= ENOUGH, note: tooFew(nb),
      model: { brier: held(nb, nb && r(x[8] / nb)), logLoss: held(nb, nb && r(x[9] / nb)) },
      market: { brier: held(nb, nb && r(x[10] / nb)), logLoss: held(nb, nb && r(x[11] / nb)) },
      reference: { brier: 0.25, logLoss: r(Math.log(2)) },
    },
    clv: {
      n: nl, enough: nl >= ENOUGH, note: tooFew(nl), avgLine: held(nl, nl && r(x[13] / nl, 3)), sharePositive: held(nl, nl && r(x[15] / nl)),
      prob: { n: np, enough: np >= ENOUGH, note: tooFew(np), avg: held(np, np && r(x[16] / np)), sharePositive: held(np, np && r(x[18] / np)) },
    },
    flat: { n: nf, enough: nf >= ENOUGH, note: tooFew(nf), units: held(nf, r(x[19], 2)), roi: held(nf, nf && r(x[19] / nf)), assumption: 'Flat 1 unit on every pick that had a price, at the recorded price of the picked side. Picks without a price are left out; no price is ever assumed.' },
    drawdown: { n: nf, enough: nf >= ENOUGH, note: tooFew(nf), maxUnits: held(nf, r(maxDrawdown(plSeries), 2)), granularity: 'daily totals of the flat 1-unit profit (monthly for older days)' },
  };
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

/** The flat 1-unit profit per day (or month), oldest first, for the leagues asked for. */
function plByDay(daily, leagues) {
  return Object.keys(daily).sort((a, b) => (a.length === 7 ? `${a}-00` : a).localeCompare(b.length === 7 ? `${b}-00` : b))
    .map((day) => leagues.reduce((s, lg) => s + (daily[day][lg]?.all?.[19] || 0), 0));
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
    const sums = sumDays(all, lgs);
    const r = report(sums, rows, label);
    r.last7 = stat(sumDays(all, lgs, from7).all);
    r.forward = forwardStats(sums.all, plByDay(all, lgs));
    // Calibration by probability bucket: what the model said against what happened.
    r.forward.calibration = r.calibration.map((b) => ({ bucket: b.bucket, n: b.n, enough: b.n >= ENOUGH, predicted: held(b.n, b.predicted ?? null), actual: held(b.n, b.accuracy), note: tooFew(b.n) }));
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

/**
 * ENTRY SCHEMA (picks/*.json). Existing files are a fixed record and are read as they are.
 * A new entry should carry its own terms, so its return is computed from them and not from
 * an assumed table:
 *   { name, theme?, platform: "PrizePicks", entryType: "flex" | "power" | ..., stake: 1,
 *     payout: {
 *       asOf: "2026-12-20",            the date the table was read in the app
 *       source: "app screenshot",      where it came from
 *       table: { "6": 25, "5": 2, "4": 0.4 },          hits -> multiple of the stake, all legs live
 *       reduced: { "5": { "5": 10, "4": 2, "3": 0.4 } } optional: the table the app applies when
 *                                      ties / did-not-plays leave that many live legs
 *     },
 *     legs: [{ player, playerId, team, opp, gameId, start?, marketKey, market, line, side }] }
 * Per-leg settlement: win, loss, tie (landed on the line), dnp (did not play, or could not be
 * confirmed: the app "reboots" the entry without that leg), pending.
 * Entry return = stake x (multiple - 1). With a tie or dnp the entry is paid from
 * payout.reduced[live legs]; when that table was not stored the return is NOT guessed: the
 * entry is "needs manual check". An entry without its own table is read against ASSUMED_TABLE,
 * says so ("assumed payout table") and gets no return figure.
 */
export const SETTLEMENT = { win: 'win', loss: 'loss', push: 'tie', void: 'dnp', pending: 'pending' };
const cleanTable = (t) => (t && typeof t === 'object' ? Object.fromEntries(Object.entries(t).filter(([k, v]) => Number.isInteger(Number(k)) && Number.isFinite(v) && v >= 0).map(([k, v]) => [String(Number(k)), v])) : null);

export function gradeEntry(entry, league, histories) {
  const h = histories[league];
  const legs = entry.legs.map((l) => {
    const leg = { player: l.player, playerId: String(l.playerId), team: l.team || null, opp: l.opp || null, gameId: String(l.gameId), marketKey: l.marketKey, market: l.market || l.marketKey, line: l.line, side: l.side, result: 'pending', settlement: 'pending', basis: null, actual: null, note: null };
    const done = (x) => ({ ...leg, ...x, settlement: SETTLEMENT[x.result ?? leg.result] });
    if (!h) return done({ note: `No ${league || 'league'} history loaded.` });
    if (!['over', 'under'].includes(leg.side) || !Number.isFinite(leg.line)) return done({ result: 'void', note: 'Leg has no usable line or side.' });
    const a = actualValue(h, { ...leg, start: l.start || null });
    if (a.state === 'void') return done({ result: 'void', basis: a.basis || null, note: a.note });
    if (a.state === 'final') return done({ actual: a.value, result: gradeValue(leg.side, leg.line, a.value), basis: a.basis || 'line', note: a.note || null });
    return leg;
  });
  const count = (r) => legs.filter((l) => l.result === r).length;
  const hits = count('win'), pending = count('pending'), odd = count('push') + count('void');
  const own = cleanTable(entry.payout?.table);
  const stake = Number.isFinite(entry.stake) && entry.stake > 0 ? entry.stake : 1;
  let status, flex = null, power = null, multiplier = null, returnUnits = null, payoutBasis, payoutTable, manual = null;
  if (own && Object.keys(own).length) {
    payoutBasis = 'entry payout table';
    payoutTable = { id: `entry:${entry.platform || 'unknown'}:${entry.entryType || 'unknown'}:${entry.payout.asOf || 'undated'}`, asOf: entry.payout.asOf || null, source: entry.payout.source || null };
    if (pending) status = 'pending';
    else if (!odd) { status = 'graded'; multiplier = own[String(hits)] ?? 0; }
    else {
      const live = legs.length - odd, reduced = cleanTable(entry.payout.reduced?.[String(live)]);
      if (reduced) { status = 'graded'; multiplier = reduced[String(hits)] ?? 0; payoutBasis = `entry payout table, reduced to ${live} picks`; }
      else { status = 'needs manual check'; manual = `A tie or did-not-play left ${live} live picks and the entry does not store the table its app pays for that; the return is not guessed.`; }
    }
    if (multiplier !== null) returnUnits = round(stake * (multiplier - 1));
  } else {
    payoutBasis = 'assumed payout table';
    payoutTable = { id: ASSUMED_TABLE.id, asOf: ASSUMED_TABLE.asOf, source: 'assumed (the entry stores no payout table)' };
    if (pending) status = 'pending';
    else if (odd || legs.length !== 6) { status = 'needs manual check'; manual = odd ? 'A tie or did-not-play shrinks a pick\'em entry and the reduced payout is not guessed.' : 'The assumed tables cover 6-pick entries only.'; }
    else { status = 'graded'; flex = FLEX6[hits] ?? 0; power = POWER6[hits] ?? 0; }
  }
  return {
    name: entry.name, theme: entry.theme || null, league, size: legs.length, legs, hits, misses: count('loss'), ties: count('push'), dnps: count('void'), pending, status,
    flexMultiplier: flex, powerMultiplier: power,
    platform: entry.platform || null, entryType: entry.entryType || null, stake,
    payoutBasis, payoutTable, multiplier, returnUnits, manual,
    breakEvenLeg: own && legs.length ? breakEvenLeg(own, legs.length) : null,
  };
}

/**
 * Entry-level results, kept apart from leg accuracy: a 6-pick entry is one bet, and legs that
 * hit 55% of the time do not by themselves say what entries returned. Only entries that carry
 * their own payout table have a return; the rest are counted as "assumed payout table".
 */
export function entrySummary(entries) {
  const own = entries.filter((e) => e.payoutBasis !== 'assumed payout table');
  const settled = own.filter((e) => e.returnUnits !== null);
  const staked = settled.reduce((t, e) => t + e.stake, 0), returned = settled.reduce((t, e) => t + e.returnUnits, 0);
  return {
    entries: entries.length,
    pending: entries.filter((e) => e.status === 'pending').length,
    needsManualCheck: entries.filter((e) => e.status === 'needs manual check').length,
    assumedTable: { entries: entries.length - own.length, table: ASSUMED_TABLE.id, note: 'These entries store no payout table. Their multiples are read from the assumed table and no return is computed for them.' },
    ownTable: { entries: own.length, settled: settled.length, unitsStaked: round(staked, 2), unitsReturned: round(returned, 2), roi: staked ? round(returned / staked) : null, enough: settled.length >= ENOUGH, note: settled.length >= ENOUGH ? null : `too few to judge (${settled.length} of the ${ENOUGH} needed)` },
    note: 'Entry returns are counted per entry from the payout table stored with it, separately from leg accuracy.',
  };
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
export async function runTrack({ dataDir, picksDir, now = Date.now(), leagues = Object.keys(LEAGUES), log = () => {}, maxBytes = MAX_BYTES, lineHist = null }) {
  // A ledger that exists but cannot be read must stop the run: starting over would erase history.
  let prevFile = null;
  try { prevFile = JSON.parse(await readFile(join(dataDir, 'track.json'), 'utf8')); } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`track.json exists but cannot be read (${err.message}); left untouched`);
  }
  if (prevFile && (typeof prevFile !== 'object' || (prevFile.plays !== undefined && !Array.isArray(prevFile.plays)))) throw new Error('track.json is not a ledger; left untouched');
  let plays = mergeLedger((prevFile?.plays || []).map(migratePlay).filter(Boolean), []);
  const before = plays;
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
      const r = recordPlays(plays, suggestedPlays(lg, rows, now, liveRaw.lines?.updatedAt || liveRaw.generatedAt || null), now);
      plays = r.plays; recorded[lg] = r.added;
    } catch (err) {
      recorded[lg] = 0;
      log(`track: ${lg}: could not build suggestions — ${err.message}`);
    }
  }
  // Closing lines from the line history (the last line seen before the start), then grades.
  const hist = lineHist || await loadHist(dataDir);
  const cl = attachClosing(plays, (p) => (p.platform ? closingOf(hist, p.league, p.gameId, p.group, p.playerId, p.marketKey, p.platform) : null), now);
  const g = gradePlays(cl.plays, histories, now);
  // Append-only: a prediction written by an earlier run is never altered by this one.
  const fr = enforceFrozen(before, g.plays);
  if (fr.repaired) log(`track: ${fr.repaired} recorded prediction(s) would have been altered; the originals were kept`);
  const f = foldOld(fr.plays, daily, now, { maxBytes });
  plays = f.plays.sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || a.key.localeCompare(b.key));
  const entries = await gradeEntryFiles(picksDir, histories);
  const out = {
    generatedAt: new Date(now).toISOString(),
    schema: SCHEMA,
    // Ledger revision: one higher than the copy this run started from. With writtenAt and
    // hash (ledger.mjs) it lets recovery pick the newest intact copy.
    rev: (Number.isInteger(prevFile?.rev) ? prevFile.rev : 0) + 1,
    writtenAt: new Date(now).toISOString(),
    hash: null,
    modelVersion: MODEL_VERSION,
    testing: FORWARD_LABEL,
    rules: {
      recorded: `Every over/under call on the board, for games not yet started, saved once (a later line move does not change it). Kinds: staked = a suggested stake at a real price; top = in the Top plays strip or weighed reasons of ${STRONG_SCORE}+; lean = every other call. Never recorded: reference lines, longest reception/rush, stats outside the player's position.`,
      graded: 'Win, loss or push against the saved line, from the final box score of that exact game. Push = landed exactly on the line. Void = the player did not play, a listed starting pitcher did not start, or the game was postponed (not played within 36 hours of its scheduled time, or no final a week later). NFL box scores list only players with a stat: a player with no line whom ESPN\'s game roster shows as having played is graded as 0; if that roster is unavailable the pick is void and its note says it could not be confirmed.',
      accuracy: `Accuracy = wins ÷ (wins + losses); pushes and voids are left out (they are counted and shown separately). Ranges are Wilson 95% intervals. Under ${ENOUGH} graded picks = too few to judge. 50% is a coin flip; a 6-pick flex needs ${(BREAK_EVEN * 100).toFixed(3)}% per leg to break even (solved from the assumed 25x / 2x / 0.4x table: equal independent legs, no ties). Units and ROI count staked plays only.`,
      sample: `To tell a true ${Math.round(TARGET_RATE * 100)}% from that break-even takes about ${NEEDED.one.n.toLocaleString('en-US')} independent picks (one-sided 5% test, 80% power) or ${NEEDED.two.n.toLocaleString('en-US')} (two-sided). Picks on the same game or slate move together, so the real number is higher.`,
      forward: `${FORWARD_LABEL} Model version ${MODEL_VERSION}. Brier score and log loss compare the model's probability with the market's no-vig probability on the same picks (only picks that have both; lower is better; always saying 50% scores 0.25 and ${Math.round(Math.log(2) * 10000) / 10000}). Closing line value is measured against the last line the same sportsbook hung before the start. Flat-unit profit and drawdown assume 1 unit on every priced pick at its recorded price; a pick without a price is left out and no price is ever assumed. Each figure is withheld under ${ENOUGH} picks.`,
      storage: `Full rows are kept ${ROW_DAYS} days (always while ungraded); older graded rows are folded into daily counters, so all-time numbers keep every pick.`,
    },
    breakEven: BREAK_EVEN,
    needed: { target: TARGET_RATE, oneSided: NEEDED.one.n, twoSided: NEEDED.two.n, alpha: 0.05, power: 0.8, note: 'Independent picks; correlated picks need more.' },
    enough: ENOUGH,
    payoutNote: PAYOUT_NOTE,
    summary: summarize(plays, daily, now),
    entries,
    entrySummary: entrySummary(entries),
    plays: plays.map(compact),
    daily,
  };
  out.hash = ledgerSeal(out);
  await writeJson(join(dataDir, 'track.json'), out);
  return { out, recorded, graded: g.graded, folded: f.folded, closed: cl.closed, repaired: fr.repaired };
}
