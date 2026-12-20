// Data loading + every number the dashboard shows. No DOM in here.
import { LEAGUES, marketValue, statIndexOf, bucketOf } from './markets.js';
import { hitRate, currentStreak, mean, median, devigTwoWay, wilsonInterval } from './edge.js';

const cache = { history: {}, live: {} };

async function getJson(path, bust) {
  const res = await fetch(bust ? `${path}?t=${Date.now()}` : path, { cache: bust ? 'no-store' : 'default' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

export const loadMeta = () => getJson('data/meta.json', true);

export async function loadHistory(league, force = false) {
  if (cache.history[league] && !force) return cache.history[league];
  const h = await getJson(`data/${league}.json`, true);
  const cfg = LEAGUES[league];
  h.cfg = cfg;
  h.marketByKey = Object.fromEntries(cfg.markets.map((m) => [m.key, m]));
  h.players = {}; // group -> Map(id -> player)
  for (const [g, grp] of Object.entries(h.groups)) {
    grp.idx = statIndexOf(grp);
    h.players[g] = new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: g, _series: {} })]));
  }
  h.teamLast = {}; // team -> index of its latest finished game
  h.games.forEach((g, i) => { h.teamLast[g.h] = i; h.teamLast[g.a] = i; });
  cache.history[league] = h;
  return h;
}

export async function loadLive(league, force = false) {
  if (cache.live[league] && !force) return cache.live[league];
  const v = await getJson(`data/${league}-live.json`, true);
  v.gameById = new Map(v.slate.map((g) => [g.id, g]));
  v.injuryById = new Map(v.injuries.filter((i) => i.id).map((i) => [i.id, i]));
  v.linesByPlayer = new Map();
  for (const l of v.lines?.lines || []) {
    const k = `${l.g}:${l.pid}`;
    if (!v.linesByPlayer.has(k)) v.linesByPlayer.set(k, []);
    v.linesByPlayer.get(k).push(l);
  }
  cache.live[league] = v;
  return v;
}

/** A player's games for one market, most recent first. */
export function series(h, player, marketKey) {
  if (player._series[marketKey]) return player._series[marketKey];
  const market = h.marketByKey[marketKey];
  const grp = h.groups[player.group];
  const out = [];
  for (let i = player.g.length - 1; i >= 0; i--) {
    const row = player.g[i];
    const game = h.games[row[0]];
    const home = row[1] === 1;
    const stats = row.slice(3);
    out.push({ v: marketValue(market, grp.idx, stats), game, home, started: row[2] === 1, team: home ? game.h : game.a, opp: home ? game.a : game.h, stats });
  }
  player._series[marketKey] = out;
  return out;
}

/** Baseball starters are judged on their starts only. */
export function relevantGames(h, player, marketKey) {
  const s = series(h, player, marketKey);
  return player.group === 'pit' && player.p === 'SP' ? s.filter((x) => x.started) : s;
}

export function summarize(games, line) {
  const vals = games.map((x) => x.v);
  const hr = hitRate(vals, line, 'over');
  return { ...hr, avg: mean(vals), med: median(vals), n: vals.length, ci: hr.hits + hr.misses ? wilsonInterval(hr.hits, hr.hits + hr.misses) : null };
}

/** Market's no-vig probability of the over, from a book's two-sided price. */
export function marketProb(line) {
  if (!line) return null;
  for (const b of line.books) {
    const d = devigTwoWay(b.o, b.u);
    if (d) return { over: d.a, under: d.b, hold: d.hold, book: b.b, o: b.o, u: b.u };
  }
  return null;
}

/**
 * Conservative estimate of the true over probability: the season hit rate
 * shrunk toward the market's own no-vig probability (or 50% when the book
 * shows no price). PRIOR games of "market opinion" are added to the sample,
 * so a 5-for-5 streak barely moves it and a 40-game sample moves it a lot.
 */
export const PRIOR = 20;
export function estimate(seasonStats, mkt) {
  const base = mkt ? mkt.over : 0.5;
  const graded = seasonStats.hits + seasonStats.misses;
  const est = (seasonStats.hits + PRIOR * base) / (graded + PRIOR);
  return { est, base, edge: est - base, priced: Boolean(mkt) };
}

export function nextGameFor(live, team) {
  const now = Date.now();
  return live.slate.find((g) => (g.home === team || g.away === team) && g.state !== 'post' && Date.parse(g.date) > now - 5 * 3600000) || null;
}

/** One props-board row: everything about a player/market/line. */
export function buildRow(h, live, player, marketKey, line, lineRec, game) {
  const games = relevantGames(h, player, marketKey);
  if (!games.length) return null;
  const opp = game ? (game.home === player.t ? game.away : game.away === player.t ? game.home : null) : null;
  const isHome = game ? game.home === player.t : null;
  const win = (n) => summarize(games.slice(0, n), line);
  const season = summarize(games, line);
  const vsOpp = opp ? summarize(games.filter((x) => x.opp === opp), line) : null;
  const split = isHome === null ? null : summarize(games.filter((x) => x.home === isHome), line);
  const mkt = marketProb(lineRec);
  const e = estimate(season, mkt);
  const bucket = bucketOf(h.league, player.group, player.p, player.p === 'SP');
  const dvp = opp && bucket ? h.dvp[opp]?.b?.[bucket]?.[marketKey] || null : null;
  return {
    player, marketKey, market: h.marketByKey[marketKey], line, lineRec, game, opp, isHome,
    l5: win(5), l10: win(10), l20: win(20), season, vsOpp, split,
    streak: currentStreak(games.map((x) => x.v), line),
    mkt, ...e, lean: e.edge >= 0 ? 'over' : 'under',
    dvp, dvpTeams: h.dvpTeams, bucket,
    injury: live.injuryById.get(player.id) || null,
    teamGamesMissed: missedRecently(h, player),
  };
}

/** How many of the team's last 5 games the player did not appear in. */
function missedRecently(h, player) {
  const teamGames = [];
  for (let i = h.games.length - 1; i >= 0 && teamGames.length < 5; i--) if (h.games[i].h === player.t || h.games[i].a === player.t) teamGames.push(i);
  const played = new Set(player.g.map((r) => r[0]));
  return teamGames.filter((i) => !played.has(i)).length;
}

/** Board rows from sportsbook lines (main lines, games not yet started). */
export function bookRows(h, live) {
  const rows = [];
  const now = Date.now();
  for (const l of live.lines?.lines || []) {
    if (!l.main || l.live || Date.parse(l.start) <= now) continue;
    const player = h.players[l.g]?.get(l.pid);
    if (!player || !h.marketByKey[l.m]) continue;
    const row = buildRow(h, live, player, l.m, l.line, l, live.gameById.get(l.gid) || null);
    if (row) rows.push(row);
  }
  return rows;
}

/** Reference line when no book line exists: last-10 average, snapped to x.5. */
export function referenceLine(games) {
  const avg = mean(games.slice(0, 10).map((x) => x.v));
  if (avg === null) return null;
  return Math.max(0.5, Math.round(avg) - 0.5);
}

/** Board rows for every active player in one market, using reference lines. */
export function referenceRows(h, live, marketKey, { team = null, slateOnly = false } = {}) {
  const market = h.marketByKey[marketKey];
  const rows = [];
  for (const player of h.players[market.group].values()) {
    if (team && player.t !== team) continue;
    const games = relevantGames(h, player, marketKey);
    if (games.length < 5) continue;
    // Active = appeared in one of the team's last 8 games.
    const lastTeamGame = h.teamLast[player.t] ?? 0;
    const lastPlayed = player.g[player.g.length - 1][0];
    let teamGamesSince = 0;
    for (let i = lastPlayed + 1; i <= lastTeamGame; i++) if (h.games[i].h === player.t || h.games[i].a === player.t) teamGamesSince++;
    if (teamGamesSince > 8) continue;
    const recent = games.slice(0, 10);
    if (mean(recent.map((x) => x.v)) < market.min) continue;
    if (market.needs) { const k = h.groups[player.group].idx[market.needs]; if (mean(recent.map((x) => x.stats[k])) < 10) continue; }
    const game = nextGameFor(live, player.t);
    if (slateOnly && !game) continue;
    const line = referenceLine(games);
    const row = buildRow(h, live, player, marketKey, line, null, game);
    if (row) { row.reference = true; rows.push(row); }
  }
  return rows;
}

export function playerLines(live, player, marketKey) {
  return (live.linesByPlayer.get(`${player.group}:${player.id}`) || []).filter((l) => l.m === marketKey && !l.live).sort((a, b) => a.line - b.line);
}

export function searchPlayers(h, q, limit = 12) {
  const needle = q.trim().toLowerCase();
  if (needle.length < 2) return [];
  const out = [];
  for (const [g, map] of Object.entries(h.players)) for (const p of map.values()) if (p.n.toLowerCase().includes(needle)) out.push(p);
  return out.sort((a, b) => b.g.length - a.g.length).slice(0, limit);
}
