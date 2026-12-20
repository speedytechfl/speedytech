// Line history: what each sportsbook and pick'em app was hanging, and when it changed.
//
// Every run offers the lines it just fetched. Only CHANGES are stored: the first sighting, each
// later change with its timestamp, and the time the line was last seen. The last entry seen
// before the game's start is the closing line. Nothing here is interpolated or invented: a line
// that was not observed has no entry.
//
// File (site/data/linehist.json, schema 1):
//   { schema, updatedAt, games: { "<league>|<gameId>": {
//       start,                      scheduled start (ISO)
//       obs: { b: [t...], a: [t...] }   when the sportsbook feed (b) / app feed (a) was observed for this game
//       s: { "<group>|<playerId>|<market>": { "<platform>": { k: 'b'|'a', h: [[t, line, over, under]...], ls: t } } },
//       done: 1                     set once the game has started and the series were cut down to [first, closing]
//   } } }
// Times are epoch seconds. Prices are American odds or null; app lines never carry a price.
//
// Size is bounded: a started game keeps only first + closing per series, and a game is dropped
// KEEP_DAYS after its start (the track record takes its closing line on the first run after the start).
import { join } from 'node:path';
import { readJson, writeJson } from './http.mjs';

export const SCHEMA = 1;
export const KEEP_DAYS = 14;
/** A series never holds more change points than this before its start (oldest middle points go first). */
export const MAX_POINTS = 120;
export const FILE = 'linehist.json';

const sec = (ms) => Math.floor(ms / 1000);
const num = (v) => (Number.isFinite(v) ? v : null);
export const emptyHist = () => ({ schema: SCHEMA, updatedAt: null, games: {} });
export const gameKey = (league, gid) => `${league}|${gid}`;
export const marketKey = (g, pid, m) => `${g}|${pid}|${m}`;

export async function loadHist(dataDir) {
  const h = await readJson(join(dataDir, FILE));
  return h && h.schema === SCHEMA && h.games && typeof h.games === 'object' ? h : emptyHist();
}
export const saveHist = (dataDir, hist) => writeJson(join(dataDir, FILE), hist);

function gameOf(hist, league, gid, start) {
  const g = (hist.games[gameKey(league, gid)] ||= { start, obs: { b: [], a: [] }, s: {} });
  if (start && !g.done) g.start = start; // a rescheduled game keeps its newest start until it begins
  return g;
}

/** One observation of one platform's line. Returns true when it added a change point. */
function observe(game, key, platform, kind, t, line, o, u) {
  if (!Number.isFinite(line) || game.done || t >= sec(Date.parse(game.start))) return false; // never after the start
  const ser = ((game.s[key] ||= {})[platform] ||= { k: kind, h: [], ls: 0 });
  if (t <= ser.ls) return false; // an observation we already hold (or an older one): nothing new
  ser.ls = t;
  const last = ser.h[ser.h.length - 1];
  if (last && last[1] === line && last[2] === num(o) && last[3] === num(u)) return false;
  ser.h.push([t, line, num(o), num(u)]);
  if (ser.h.length > MAX_POINTS) ser.h.splice(1, ser.h.length - MAX_POINTS); // keep the first sighting and the newest
  return true;
}
const sawFeed = (game, feed, t) => { const a = game.obs[feed]; if (!a.length || a[a.length - 1] < t) a.push(t); };

/**
 * Sportsbook lines seen at `at` (ms). lines: records as in <league>-live.json (g, pid, m, line,
 * main, books: [{ b, o, u }], gid, start, live). Only main lines of games not yet started count;
 * a line served from a pre-game snapshot (live: true) is not a new observation.
 */
export function recordBookLines(hist, league, lines, at) {
  const t = sec(at);
  let changes = 0, seen = 0;
  for (const l of lines || []) {
    if (!l.main || l.live || !l.gid || !(Date.parse(l.start) > at)) continue;
    const game = gameOf(hist, league, l.gid, l.start);
    sawFeed(game, 'b', t);
    for (const b of l.books || []) { seen++; if (observe(game, marketKey(l.g, l.pid, l.m), b.b, 'b', t, l.line, b.o, b.u)) changes++; }
  }
  hist.updatedAt = new Date(at).toISOString();
  return { seen, changes };
}

/**
 * Pick'em app lines seen at `at` (ms: the time of the pull, not of this run). dfs: records as
 * in lines.dfs (g, pid, m, start, teams, apps: [{ app, lines: [..] }]). An app can hang several
 * lines for one player and stat; the middle one is its standard line (the same choice the board
 * makes). gameIdOf(d) -> the slate game id, or null when the game cannot be identified (skipped).
 */
export function recordAppLines(hist, league, dfs, at, gameIdOf) {
  const t = sec(at);
  let changes = 0, seen = 0, unplaced = 0;
  for (const d of dfs || []) {
    if (!(Date.parse(d.start) > at)) continue;
    const gid = gameIdOf(d);
    if (!gid) { unplaced++; continue; }
    const game = gameOf(hist, league, gid, null);
    if (!game.start) game.start = d.start;
    sawFeed(game, 'a', t);
    for (const a of d.apps || []) {
      const line = a.lines?.[Math.floor((a.lines.length - 1) / 2)];
      seen++;
      if (observe(game, marketKey(d.g, d.pid, d.m), a.app, 'a', t, line, null, null)) changes++;
    }
  }
  return { seen, changes, unplaced };
}

/** The series for one player/market in one game: { platform: { k, h, ls } } or null. */
export function seriesFor(hist, league, gid, g, pid, m) {
  return hist?.games?.[gameKey(league, gid)]?.s?.[marketKey(g, pid, m)] || null;
}

/**
 * Closing line of one platform: the last entry observed before the start, with the time it was
 * last seen. null when that platform was never observed for this player/market.
 * { line, over, under, at (ISO, last seen), changedAt (ISO), first: { line, over, under, at } }
 */
export function closingOf(hist, league, gid, g, pid, m, platform) {
  const ser = seriesFor(hist, league, gid, g, pid, m)?.[platform];
  if (!ser || !ser.h.length) return null;
  const iso = (t) => new Date(t * 1000).toISOString();
  const c = ser.h[ser.h.length - 1], f = ser.h[0];
  return { line: c[1], over: c[2], under: c[3], at: iso(ser.ls), changedAt: iso(c[0]), first: { line: f[1], over: f[2], under: f[3], at: iso(f[0]) } };
}

/**
 * Add to each current main line a `history` array for the site's line-movement chart:
 * [[t, line, overPrice, underPrice], ...] oldest first, t in epoch seconds, for the book named in
 * `historyBook` (the first of the line's books that has a series). App lines get the same
 * under each app: apps[i].history = [[t, line, null, null], ...].
 */
export function attachHistory(hist, league, lines, dfs, gameIdOf) {
  for (const l of lines || []) {
    if (!l.main || !l.gid) continue;
    const s = seriesFor(hist, league, l.gid, l.g, l.pid, l.m);
    const b = (l.books || []).find((x) => s?.[x.b]?.h.length);
    if (b) { l.history = s[b.b].h; l.historyBook = b.b; }
  }
  for (const d of dfs || []) {
    const gid = gameIdOf(d);
    const s = gid ? seriesFor(hist, league, gid, d.g, d.pid, d.m) : null;
    if (!s) continue;
    for (const a of d.apps || []) if (s[a.app]?.h.length) a.history = s[a.app].h;
  }
}

/**
 * Housekeeping, run last (after the track record and the archive have read the full series):
 * a started game keeps first + closing per series and loses its observation times; a game
 * more than keepDays past its start is dropped.
 */
export function compactHist(hist, now = Date.now(), keepDays = KEEP_DAYS) {
  let dropped = 0, cut = 0;
  for (const [k, game] of Object.entries(hist.games)) {
    const start = Date.parse(game.start || '');
    if (!Number.isFinite(start) || now - start > keepDays * 86400000) { delete hist.games[k]; dropped++; continue; }
    if (start > now || game.done) continue;
    for (const byPlatform of Object.values(game.s)) for (const ser of Object.values(byPlatform)) if (ser.h.length > 2) ser.h = [ser.h[0], ser.h[ser.h.length - 1]];
    game.obs = { b: [], a: [] };
    game.done = 1; cut++;
  }
  return { dropped, cut };
}

/** Two copies of the history (cache, data branch, published site): keep every observation of both. */
export function mergeHist(a, b) {
  const ok = (h) => h && h.schema === SCHEMA && h.games && typeof h.games === 'object';
  if (!ok(a)) return ok(b) ? b : emptyHist();
  if (!ok(b)) return a;
  const out = { schema: SCHEMA, updatedAt: [a.updatedAt, b.updatedAt].filter(Boolean).sort().pop() || null, games: {} };
  for (const k of new Set([...Object.keys(a.games), ...Object.keys(b.games)])) {
    const x = a.games[k], y = b.games[k];
    if (!x || !y) { out.games[k] = x || y; continue; }
    if (x.done || y.done) { out.games[k] = x.done && y.done ? (Object.keys(x.s).length >= Object.keys(y.s).length ? x : y) : x.done ? x : y; continue; }
    const g = { start: x.start || y.start, obs: { b: union(x.obs?.b, y.obs?.b), a: union(x.obs?.a, y.obs?.a) }, s: {} };
    for (const mk of new Set([...Object.keys(x.s), ...Object.keys(y.s)])) {
      g.s[mk] = {};
      for (const p of new Set([...Object.keys(x.s[mk] || {}), ...Object.keys(y.s[mk] || {})])) {
        const s1 = x.s[mk]?.[p], s2 = y.s[mk]?.[p];
        if (!s1 || !s2) { g.s[mk][p] = s1 || s2; continue; }
        const byT = new Map([...s1.h, ...s2.h].map((e) => [e[0], e]));
        const h = [...byT.values()].sort((e, f) => e[0] - f[0]).filter((e, i, arr) => i === 0 || !(arr[i - 1][1] === e[1] && arr[i - 1][2] === e[2] && arr[i - 1][3] === e[3]));
        g.s[mk][p] = { k: s1.k, h, ls: Math.max(s1.ls, s2.ls) };
      }
    }
    out.games[k] = g;
  }
  return out;
}
const union = (a = [], b = []) => [...new Set([...a, ...b])].sort((x, y) => x - y);

// ---------------------------------------------------------------------------
// Market snapshots at fixed marks before the start (used by the private research archive).
// ---------------------------------------------------------------------------
/** Minutes before the start. `first` and `close` are handled separately. */
export const MARKS = [['h24', 1440], ['h6', 360], ['m90', 90], ['m30', 30], ['m5', 5]];
/** A mark is filled only by an observation within 25% of its distance (at least 10 minutes), and never after the start. */
export const markWindow = (minutes) => Math.max(10, minutes * 0.25) * 60;

/**
 * The observation nearest to each mark, with its ACTUAL time, or { missing: true }.
 * ser: { h: [[t, line, o, u]...], ls }, obs: the feed's observation times for the game,
 * start: epoch seconds. The value at an observation time is the last change at or before it,
 * and only observation times inside [first sighting, last seen] count: outside that span the
 * line was not on offer (or not looked at), so nothing is carried forward into it.
 */
export function marksOf(ser, obs, start) {
  const out = {};
  if (!ser?.h?.length) { for (const [name] of [['first'], ...MARKS, ['close']]) out[name] = { missing: true }; return out; }
  const at = (t) => { let e = null; for (const x of ser.h) { if (x[0] <= t) e = x; else break; } return e ? { t, line: e[1], over: e[2], under: e[3] } : null; };
  const f = ser.h[0];
  out.first = { t: f[0], line: f[1], over: f[2], under: f[3] };
  const times = [...new Set([...(obs || []), ...ser.h.map((e) => e[0]), ser.ls])].filter((t) => t >= f[0] && t <= ser.ls && t < start).sort((a, b) => a - b);
  for (const [name, minutes] of MARKS) {
    const target = start - minutes * 60, tol = markWindow(minutes);
    let best = null;
    for (const t of times) if (Math.abs(t - target) <= tol && (best === null || Math.abs(t - target) < Math.abs(best - target))) best = t;
    out[name] = best === null ? { missing: true } : at(best);
  }
  const c = ser.h[ser.h.length - 1];
  out.close = ser.ls < start ? { t: ser.ls, line: c[1], over: c[2], under: c[3] } : { missing: true };
  return out;
}
