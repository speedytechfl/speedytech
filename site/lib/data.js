// Data loading + every number the dashboard shows. No DOM in here.
import { LEAGUES, marketValue, statIndexOf, bucketOf, statsFor, dvpApplies } from './markets.js';
import { hitRate, currentStreak, mean, median, devigTwoWay, wilsonInterval, sizing, scanMarket, verdictOf, supportedVerdict, confirmDir, lineMove, isLowUsage, isNextDay } from './edge.js';

const cache = { history: {}, live: {} };

// Where the data files come from. Static mode reads data/<name>.json. With the accounts backend
// the same files come from api/data.php, which sends each visitor what their plan includes.
let backend = false;
export function useBackend(on) { backend = Boolean(on); }
export const dataUrl = (name) => (backend ? `api/data.php?f=${name}` : `data/${name}.json`);
/** Forget loaded live files, so the next load asks the server again (the plan changed). */
export function dropLive() { cache.live = {}; }

async function getJson(name, bust) {
  const path = dataUrl(name);
  const res = await fetch(bust ? `${path}${path.includes('?') ? '&' : '?'}t=${Date.now()}` : path, { cache: bust ? 'no-store' : 'default', credentials: 'same-origin' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

export const loadMeta = () => getJson('meta', true);
export const loadTrack = () => getJson('track', true);

export async function loadHistory(league, force = false) {
  if (cache.history[league] && !force) return cache.history[league];
  const h = await getJson(league, true);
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
  const v = await getJson(`${league}-live`, true);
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
  const out = [], low = lowUsageGames(h, player);
  for (let i = player.g.length - 1; i >= 0; i--) {
    const row = player.g[i];
    const game = h.games[row[0]];
    const home = row[1] === 1;
    const stats = row.slice(3);
    out.push({ v: marketValue(market, grp.idx, stats), gi: row[0], game, home, started: row[2] === 1, team: home ? game.h : game.a, opp: home ? game.a : game.h, stats, low: low.get(row[0]) || null });
  }
  player._series[marketKey] = out;
  return out;
}

/**
 * NFL games where the player barely took part (left hurt, mop-up duty, a gadget snap):
 * game index -> a plain note. They stay in the log and the raw hit rates, are marked
 * wherever they show, and are left out of the record the lean is built on.
 */
const NFL_SKILL = new Set(['QB', 'RB', 'WR', 'TE', 'FB']);
export function lowUsageGames(h, player) {
  if (player._low) return player._low;
  const out = new Map();
  if (h.league === 'nfl' && NFL_SKILL.has(player.p)) {
    const idx = h.groups[player.group].idx, qb = player.p === 'QB';
    const use = (r) => (qb ? r[3 + idx.passAtt] || 0 : (r[3 + idx.targets] || 0) + (r[3 + idx.rushAtt] || 0));
    // His usual workload is judged on the games he was used in. The log also holds games he
    // played without recording anything (explicit all-zero rows from the game roster): if those
    // set the norm, a backup with six idle games and four starts would have a "usual" of nothing
    // and his idle games would be counted against a starter's line.
    const used = player.g.map(use).filter((u) => u > 0);
    const typical = used.length ? median(used) : 0;
    for (const r of player.g) {
      if (!isLowUsage(qb ? 'qb' : 'skill', use(r), typical)) continue;
      // A genuine zero in a normal role stays in the record: the game roster lists him as a
      // starter, so he was on the field and simply was not thrown to or handed the ball.
      // (Quarterbacks keep the attempts rule: a starter who throws three passes left the game.)
      if (!qb && r[2] === 1 && h.games[r[0]]?.rc) continue;
      out.set(r[0], qb ? `Low-usage game: ${use(r) ? `only ${use(r)}` : 'no'} pass attempt${use(r) === 1 ? '' : 's'} (he usually throws about ${Math.round(typical)}).` : `Low-usage game: no targets or carries (he usually gets about ${Math.round(typical)}).`);
    }
  }
  player._low = out;
  return out;
}
/**
 * What is known about a player in one finished game (by game index). Five states, never merged:
 *  'line'    played, with a box-score line;
 *  'zero'    confirmed played, recorded nothing (an all-zero row from the game roster);
 *  'dnp'     confirmed did not play (inactive, or dressed and never entered);
 *  'unknown' the game roster could not be read and he has no line: not a zero, not a did-not-play;
 *  'missing' the game itself is not in the data.
 * NBA and MLB box scores state did-not-play themselves, so "no line" there is 'dnp'.
 */
export function participationOf(h, player, gi) {
  const game = h.games[gi];
  if (!game) return 'missing';
  const row = player.g.find((r) => r[0] === gi);
  if (row) return h.league === 'nfl' && game.rc && !row.slice(3).some((v) => v) ? 'zero' : 'line';
  if (h.league !== 'nfl') return 'dnp';
  if (game.pu?.includes(player.id)) return 'unknown';
  return game.rc ? 'dnp' : 'unknown';
}
/** How many finished games of his team have unknown participation for him (left out of every hit rate). */
export const unknownGames = (player) => (Array.isArray(player.u) ? player.u.length : 0);

/** The games a record should be judged on: low-usage games removed (unless that leaves nothing). */
export function fullGames(games) {
  if (!games.some((x) => x.low)) return games;
  const full = games.filter((x) => !x.low);
  return full.length ? full : games;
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

/**
 * The team's next game: the slate's when it lists one that is not finished, otherwise the first
 * game of `live.upcoming` (the schedule past the slate, e.g. next week's NFL game before ESPN
 * turns the week over). An upcoming game has no odds, venue or weather: only who, where and when.
 */
export function nextGameFor(live, team) {
  const now = Date.now();
  return (live.slate || []).find((g) => (g.home === team || g.away === team) && g.state !== 'post' && Date.parse(g.date) > now - 5 * 3600000) || upcomingGameFor(live, team, now);
}

/** The team's first game after `after` in `live.upcoming`: { id, date, home, away, state: 'pre', upcoming: true } or null. */
export function upcomingGameFor(live, team, after = Date.now()) {
  let best = null, at = Infinity;
  for (const g of live?.upcoming || []) {
    if (!g || (g.home !== team && g.away !== team)) continue;
    const t = Date.parse(g.date);
    if (t > after && t < at) { best = g; at = t; }
  }
  return best ? { id: String(best.id), date: best.date, home: best.home, away: best.away, state: 'pre', upcoming: true } : null;
}

/** The slate game `team` plays at (about) `start`, or null. Pick'em feeds give a start time, not a game id. */
export function gameAt(live, team, start, within = 3 * 3600000) {
  const at = Date.parse(start);
  let best = null, gap = Infinity;
  for (const g of live.slate || []) {
    if (g.home !== team && g.away !== team) continue;
    const d = Math.abs(Date.parse(g.date) - at);
    if (d <= within && d < gap) { best = g; gap = d; }
  }
  return best;
}

/**
 * The game `team` plays the day before `game`, when there is one: { date, played }.
 * It may be a finished game in the history or one still on the slate and not yet played.
 * "The day before" is by the calendar (see isNextDay), not a fixed number of hours.
 */
export function nightBefore(h, live, team, game) {
  if (!game?.date) return null;
  const at = Date.parse(game.date);
  let prev = null;
  const consider = (date, played) => { const t = Date.parse(date); if (t < at && (!prev || t > prev.t)) prev = { t, date, played }; };
  for (let i = h.games.length - 1; i >= 0; i--) if (h.games[i].h === team || h.games[i].a === team) { consider(h.games[i].d, true); break; }
  for (const g of live?.slate || []) {
    if (g.id === game.id || (g.home !== team && g.away !== team) || /postpon|cancel/i.test(g.statusName || '')) continue;
    consider(g.date, g.state === 'post');
  }
  // Past the slate (the night before a game that is itself only on the schedule): not played yet.
  for (const g of live?.upcoming || []) if (g.id !== game.id && (g.home === team || g.away === team) && !live.gameById?.has(g.id)) consider(g.date, false);
  return prev && isNextDay(prev.date, game.date) ? { date: prev.date, played: prev.played } : null;
}

// ---------- popular offensive players ----------
// No public feed publishes how much is bet on each player, so popularity is
// approximated by recent offensive production (last 15 games; 60 in baseball): the players who
// carry the most offense are the ones the books post the most props for and
// the public bets the most.
const NOT_OFFENSE = { nba: new Set(['stl', 'blk', 'stocks', 'tov', 'min']), nfl: new Set(['tackles', 'sacks', 'fgm', 'kickPts', 'passInt']), mlb: new Set(['k', 'pk', 'pouts', 'ph', 'per', 'pbb']) };
const STAR_WEIGHTS = {
  nba: { group: 'all', w: { pts: 1, reb: 0.7, ast: 1, fg3m: 0.5 } },
  nfl: { group: 'all', pos: new Set(['QB', 'RB', 'WR', 'TE', 'FB']), w: { passYds: 0.04, passTD: 4, rushYds: 0.1, recYds: 0.1, rushTD: 6, recTD: 6, rec: 0.5 } },
  mlb: { group: 'bat', last: 60, w: { tb: 1, r: 1, rbi: 1, bb: 0.5, sb: 1 } },
};
export const STAR_COUNT = { nba: 75, nfl: 90, mlb: 100 };
export const isOffenseMarket = (league, key) => !NOT_OFFENSE[league]?.has(key);

/** Map of player id -> rank (1 = biggest offensive name) for one league. */
export function starRanks(h) {
  if (h._stars) return h._stars;
  const cfg = STAR_WEIGHTS[h.league], grp = h.groups[cfg.group];
  const terms = Object.entries(cfg.w).map(([k, w]) => [grp.idx[k], w]).filter(([i]) => i !== undefined);
  const scored = [];
  for (const p of h.players[cfg.group].values()) {
    if (cfg.pos && !cfg.pos.has(p.p)) continue;
    const rows = p.g.slice(-(cfg.last || 15));
    if (rows.length < (cfg.last ? 30 : 5)) continue;
    let total = 0;
    for (const r of rows) for (const [i, w] of terms) total += (r[3 + i] || 0) * w;
    scored.push([p.id, total / rows.length]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  h._stars = new Map(scored.map(([id], i) => [id, i + 1]));
  return h._stars;
}
/** True when the row is an offensive stat for one of the league's top offensive players. */
export const isStarRow = (h, r) => r.star !== null && r.star <= STAR_COUNT[h.league] && isOffenseMarket(h.league, r.marketKey);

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
  // The record the lean and the edge are built on leaves out low-usage games.
  const full = fullGames(games), lowN = games.length - full.length;
  const rec = lowN ? summarize(full, line) : season;
  const e = estimate(rec, mkt);
  const bucket = bucketOf(h.league, player.group, player.p, player.p === 'SP');
  // Only where "what this defense allows to his position" means something for the stat.
  const dvp = opp && bucket && dvpApplies(h.league, player, h.marketByKey[marketKey]) ? h.dvp[opp]?.b?.[bucket]?.[marketKey] || null : null;
  const row = {
    player, marketKey, market: h.marketByKey[marketKey], line, lineRec, game, opp, isHome,
    l5: win(5), l10: win(10), l20: win(20), season, vsOpp, split, rec, lowN, games: games.length,
    move: lineMove(lineRec?.open?.line, line),
    lowGames: lowN ? games.map((x, i) => ({ x, i })).filter(({ x }) => x.low).map(({ x, i }) => ({ date: x.game.d.slice(5, 10).replace('-', '/'), opp: x.opp, note: x.low, recent: i < 2 })) : [],
    streak: currentStreak(games.map((x) => x.v), line),
    mkt, ...e, lean: 'none',
    dvp, dvpTeams: h.dvpTeams, bucket,
    injury: live.injuryById.get(player.id) || null,
    unknownN: unknownGames(player),
    teamGamesMissed: missedRecently(h, player),
    star: (player.group === STAR_WEIGHTS[h.league].group && starRanks(h).get(player.id)) || null,
  };
  row.why = factors(h, live, row, full);
  // One lean everywhere: the verdict of the weighed reasons. `edge` is the record alone.
  row.lean = row.why.verdict;
  row.bet = bestBet(row);
  return row;
}

/**
 * Is this player not expected to play? Such rows are kept off the lists (he stays searchable).
 *  - his roster status says he is not on the active roster (injured reserve, practice squad...) and nobody has
 *    posted a line for him ("Day-To-Day" is not such a status), or
 *  - the injury report lists him as out, on a reserve list or suspended, or
 *  - no sportsbook has posted a line for him and he has missed all of his team's last five games.
 * Questionable, doubtful and day-to-day players stay: they may well play.
 */
export const OUT_STATUS = /^(out|injured reserve|suspension|suspended|physically unable|non-football|reserve|ir\b)/i;
export const OFF_ROSTER = /practice squad|reserve|injured|suspend|exempt|waived|retired|free agent|physically unable|non-football/i;
export function isInactive(row) {
  if (!row?.player) return false;
  // A sportsbook or app that has posted a line for him expects him to play (e.g. a practice-squad call-up).
  if (OFF_ROSTER.test(String(row.player.rs || '')) && !row.lineRec && !row.app) return true;
  if (row.injury && OUT_STATUS.test(String(row.injury.status || '').trim())) return true;
  if (!row.lineRec && !row.app && row.teamGamesMissed >= 5) return true;
  return false;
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

// ---------- pick'em app lines (PrizePicks, Underdog, ...) ----------
const nearest = (list, to) => list.reduce((best, v) => (Math.abs(v - to) < Math.abs(best - to) ? v : best), list[0]);
function dfsIndex(live) {
  if (!live._dfs) live._dfs = new Map((live.lines?.dfs || []).map((d) => [`${d.g}:${d.pid}:${d.m}`, d]));
  return live._dfs;
}
/** Names of the pick'em apps with lines loaded, PrizePicks first. */
export function dfsApps(live) {
  const set = new Set((live.lines?.dfs || []).flatMap((d) => d.apps.map((a) => a.app)));
  return [...set].sort((a, b) => (b === 'PrizePicks') - (a === 'PrizePicks') || a.localeCompare(b));
}
/** Each app's line for one player and stat: [{ app, line }]. With several lines, the one nearest `near`. */
export function appLinesFor(live, player, marketKey, near = null) {
  const d = dfsIndex(live).get(`${player.group}:${player.id}:${marketKey}`);
  if (!d || Date.parse(d.start) <= Date.now() || appGame(live, player, d) === false) return [];
  return d.apps.map((a) => ({ app: a.app, line: near === null ? a.lines[Math.floor((a.lines.length - 1) / 2)] : nearest(a.lines, near) }));
}
/**
 * The slate game a pick'em line belongs to. null = the slate does not list it;
 * false = his team plays at a different time, so the line is for some other game
 * (a stale team or a mismatched player) and must not be shown against this one.
 */
function appGame(live, player, d) {
  const at = gameAt(live, player.t, d.start);
  if (at) return at;
  return (live.slate || []).some((g) => g.home === player.t || g.away === player.t) ? false : null;
}
/** Board rows built on one pick'em app's lines instead of the sportsbook's. */
export function appRows(h, live, app) {
  const rows = [], now = Date.now();
  for (const d of live.lines?.dfs || []) {
    if (Date.parse(d.start) <= now) continue;
    const a = d.apps.find((x) => x.app === app);
    const player = h.players[d.g]?.get(d.pid);
    if (!a || !player || !h.marketByKey[d.m]) continue;
    const at = appGame(live, player, d);
    if (at === false) continue;
    // The sportsbook line for the same game (same start), never one for another night.
    const book = (live.linesByPlayer.get(`${d.g}:${d.pid}`) || []).find((l) => l.m === d.m && l.main && !l.live && Math.abs(Date.parse(l.start) - Date.parse(d.start)) <= 3 * 3600000) || null;
    const line = book ? nearest(a.lines, book.line) : a.lines[Math.floor((a.lines.length - 1) / 2)];
    const game = at || (book && live.gameById.get(book.gid)) || null;
    // The sportsbook's price only describes the sportsbook's own line.
    const row = buildRow(h, live, player, d.m, line, book && book.line === line ? book : null, game);
    if (row) { row.app = app; row.bookLine = book ? book.line : null; rows.push(row); }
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
  const st = starRanks(h), rk = (p) => (p.group === STAR_WEIGHTS[h.league].group && st.get(p.id)) || 1e9;
  return out.sort((a, b) => rk(a) - rk(b) || b.g.length - a.g.length).slice(0, limit);
}

// ---------------------------------------------------------------------------
// "Why" engine: independent reasons for or against the over, each with its
// own evidence. dir: +1 supports the over, -1 the under, 0 is context only.
// ---------------------------------------------------------------------------
const BLOWOUT = { nba: { spread: 10.5, margin: 15 }, nfl: { spread: 9.5, margin: 14 } };
// "10-Day IL" counts as out; an NBA "Day-To-Day" player may well play and does not.
const OUT_RE = /out|reserve|suspen|doubtful|injured list|\d+-day/i;
const MAYBE_RE = /day-to-day/i;
const PASSING = new Set(['passYds', 'passTD', 'passCmp', 'passAtt', 'recYds', 'rec', 'targets', 'recLong']);
const RUSHING = new Set(['rushYds', 'rushAtt', 'rushLong']);
const avgOf = (games) => mean(games.map((x) => x.v));
const rel = (a, b) => (b ? (a - b) / b : 0);
const one = (v) => (v === null ? '–' : v.toFixed(1));

/**
 * Teammates listed as out who normally carry a real share of the offense.
 * `maybe` marks a day-to-day teammate: he may play, so his absence is shown as a what-if and never counted.
 */
export function keyTeammatesOut(h, live, player) {
  const out = [];
  for (const inj of live.injuries) {
    const maybe = MAYBE_RE.test(inj.status);
    if (inj.team !== player.t || !inj.id || inj.id === player.id || !(maybe || OUT_RE.test(inj.status))) continue;
    const mate = h.players[player.group]?.get(inj.id);
    if (!mate || mate.g.length < 3) continue;
    const idx = h.groups[player.group].idx;
    const load = (k) => mean(mate.g.map((r) => r[3 + idx[k]]));
    const weight = h.league === 'nba' ? load('min') : h.league === 'nfl' ? load('passAtt') + load('rushAtt') + load('targets') : 0;
    if (h.league === 'nba' ? weight < 20 : weight < 5) continue;
    // Only his games for this team: a game he played for (or against) it with another club is not "with him".
    const played = new Set(mate.g.filter((r) => (r[1] === 1 ? h.games[r[0]].h : h.games[r[0]].a) === player.t).map((r) => r[0]));
    out.push({ inj, mate, weight, maybe, played });
  }
  return out.sort((a, b) => b.weight - a.weight).slice(0, 3);
}

/** This player's games with and without a given teammate (same team only). */
export function withWithout(games, player, mate) {
  const same = games.filter((x) => x.team === player.t);
  return { without: same.filter((x) => !mate.played.has(h_index(x))), with: same.filter((x) => mate.played.has(h_index(x))) };
}
const h_index = (x) => x.gi;

export const isBlowout = (league, x) => BLOWOUT[league] && Math.abs(x.game.hs - x.game.as) >= BLOWOUT[league].margin;

// Stats a game total says something direct about: points and touchdowns. For everything
// else (yards, catches, attempts, rebounds...) the total is background only — in this
// season's logs those stats show no measurable link to how high-scoring the game was expected to be.
const TOTAL_MARKETS = { nba: new Set(['pts', 'pra', 'pr', 'pa']), nfl: new Set(['passTD', 'anyTD']) };
// Stats that depend on who is throwing the ball.
const QB_DEPENDENT = new Set(['recYds', 'rec', 'targets', 'recLong', 'rushRecYds']);
const DEFENSE_MARKETS = new Set(['tackles', 'sacks']);
const QB_MARKETS = new Set(['passYds', 'passTD', 'passCmp', 'passAtt', 'passInt', 'passRushYds']);

/** `${game index}|${team}` -> the player who threw the most passes for that team in that game. */
export function primaryPassers(h) {
  if (h._passers) return h._passers;
  const m = new Map();
  if (h.league === 'nfl') {
    const k = h.groups.all.idx.passAtt;
    for (const p of h.players.all.values()) for (const r of p.g) {
      const att = r[3 + k]; if (!att) continue;
      const key = `${r[0]}|${r[1] === 1 ? h.games[r[0]].h : h.games[r[0]].a}`, cur = m.get(key);
      if (!cur || att > cur.att) m.set(key, { p, att });
    }
  }
  h._passers = m;
  return m;
}

/**
 * Who is likely to start at quarterback for a team's next game. No feed publishes depth
 * charts, so this is INFERRED: the one quarterback on the team the sportsbook has posted
 * passing lines for. Returns null when that is not exactly one player.
 * started = the game indexes in which he was his current team's main passer.
 */
export function likelyQB(h, live, team) {
  if (h.league !== 'nfl' || !team) return null;
  const cache = (live._qbs ||= new Map());
  if (!cache.has(team)) {
    const ids = new Set();
    const now = Date.now();
    for (const l of live.lines?.lines || []) {
      if (l.live || !QB_MARKETS.has(l.m) || Date.parse(l.start) <= now) continue;
      const p = h.players[l.g]?.get(l.pid);
      if (p && p.t === team && p.p === 'QB') ids.add(p.id);
    }
    let out = null;
    if (ids.size === 1) {
      const p = h.players.all.get([...ids][0]), started = new Set();
      for (const [key, v] of primaryPassers(h)) if (v.p.id === p.id && key.endsWith(`|${team}`)) started.add(Number(key.split('|')[0]));
      out = { p, started };
    }
    cache.set(team, out);
  }
  return cache.get(team);
}

export function factors(h, live, row, games) {
  const f = [];
  const add = (key, label, dir, weight, text, extra) => f.push({ key, label, dir, weight, text, ...extra });
  const { player, line, game, opp, market, marketKey } = row;
  const stat = market.label.toLowerCase();
  const rec = row.rec || row.season, lowN = row.lowN || 0;
  const seasonAvg = rec.avg;
  const sub = (g) => (lowN ? summarize(g, line) : null); // re-count a split on full games only
  const vsOpp = (lowN && opp ? sub(games.filter((x) => x.opp === opp)) : row.vsOpp);
  const split = lowN && row.isHome !== null ? sub(games.filter((x) => x.home === row.isHome)) : row.split;
  const side = (d) => (d > 0 ? 'over' : 'under');
  // Wording for a trend that the record against the line does not back up.
  const unconfirmed = (trend, dir, hits, n) => (trend && !dir ? ` He still went ${trend > 0 ? 'under' : 'over'} ${line} in ${trend > 0 ? n - hits : hits} of those ${n}, so this is not counted as a reason for the ${side(trend)}.` : '');

  // 1. Season-long record against this exact line.
  const sg = rec.hits + rec.misses;
  if (sg >= 8 && rec.rate !== null) {
    const d = rec.rate >= 0.6 ? 1 : rec.rate <= 0.4 ? -1 : 0;
    add('season', 'Season record', d, 1.5, `Over ${line} in ${rec.hits} of ${sg} ${lowN ? 'full games' : 'games'} this season (${Math.round(rec.rate * 100)}%), averaging ${one(seasonAvg)}.`);
  }
  // 2. Recent form versus his own season norm.
  if (games.length >= 8) {
    const l5g = games.slice(0, 5), l5 = avgOf(l5g), r = rel(l5, seasonAvg), hr = hitRate(l5g.map((x) => x.v), line);
    const trend = r >= 0.1 ? 1 : r <= -0.1 ? -1 : 0, dir = confirmDir(trend, hr.hits, hr.misses);
    add('form', 'Recent form', dir, 1, `Last 5 ${lowN ? 'full games ' : ''}average ${one(l5)} vs ${one(seasonAvg)} for the season (${r >= 0 ? '+' : ''}${Math.round(r * 100)}%). Over in ${hr.hits} of ${hr.hits + hr.misses} of those.${unconfirmed(trend, dir, hr.hits, hr.hits + hr.misses)}`);
  }
  // 3. Minutes / role (NBA).
  if (h.league === 'nba' && marketKey !== 'min') {
    const mins = series(h, player, 'min');
    if (mins.length >= 8) {
      const a = avgOf(mins.slice(0, 5)), b = avgOf(mins), r = rel(a, b);
      if (Math.abs(a - b) >= 3 && Math.abs(r) >= 0.12) add('role', 'Playing time', r > 0 ? 1 : -1, 1.5, `Minutes are ${r > 0 ? 'up' : 'down'}: ${one(a)} over the last 5 vs ${one(b)} on the season. ${r > 0 ? 'A bigger role makes older, lower games less relevant.' : 'A smaller role makes older, higher games less relevant.'}`);
    }
  }
  // 4. Teammates out: how he has actually done without them.
  // Not for a defender's own stats: who is missing from his team's offense is not a reason for his tackles.
  for (const t of h.league === 'nfl' && DEFENSE_MARKETS.has(marketKey) ? [] : keyTeammatesOut(h, live, player)) {
    const sp = withWithout(games, player, t);
    const n0 = sp.without.length, n1 = sp.with.length, a0 = avgOf(sp.without), a1 = avgOf(sp.with);
    const label = `${t.mate.n} is ${t.inj.status.toLowerCase()}`, extra = { pos: t.mate.p, maybe: t.maybe };
    const isQB = t.mate.p === 'QB';
    if (n0 >= 2 && n1 >= 1) {
      const r = rel(a0, a1), hr = hitRate(sp.without.map((x) => x.v), line);
      const trend = n0 >= 3 ? (r >= 0.08 ? 1 : r <= -0.08 ? -1 : 0) : 0, dir = t.maybe ? 0 : confirmDir(trend, hr.hits, hr.misses);
      if (t.maybe) extra.swing = trend !== 0;
      add(`out:${t.mate.id}`, label, dir, 2,
        `${t.maybe ? 'He may still play, so this is not counted for either side. If he sits: in' : 'In'} ${n0} games without ${t.mate.n} he averages ${one(a0)} ${stat} vs ${one(a1)} in ${n1} with him, and went over ${line} in ${hr.hits} of ${hr.hits + hr.misses}.${n0 < 3 ? ' Too few games to lean on.' : ''}${t.maybe ? '' : unconfirmed(trend, dir, hr.hits, hr.hits + hr.misses)}`, extra);
    } else if (n0 >= 1 && n1 === 0) {
      add(`out:${t.mate.id}`, label, 0, 0, `${n0 === 1 ? 'His one game' : `All ${n0} of his games`} for ${player.t} this season came ${t.played.size ? `with ${t.mate.n} out` : `before ${t.mate.n} had played for ${player.t}`}, so his numbers already describe playing without him. There is no "with him" sample to compare.`, extra);
    } else if (n0 === 1) {
      add(`out:${t.mate.id}`, label, 0, 0, `Only one game without ${t.mate.n} this season (${one(a0)} ${stat}, vs ${one(a1)} in ${n1} with him). Too few to lean on.`, extra);
    } else {
      add(`out:${t.mate.id}`, label, 0, 0, `${t.mate.n} played in every one of this player's ${n1} games for ${player.t}, so there is no "without him" sample yet. ${isQB ? 'A different quarterback will be running the offense, which his season numbers do not reflect.' : `Expect his ${h.league === 'nba' ? `${one(t.weight)} minutes` : 'touches'} to be spread around.`}`, extra);
    }
  }
  // 4b. Quarterback today (NFL pass catchers): his numbers with this passer vs with others.
  const qb = QB_DEPENDENT.has(marketKey) && player.p !== 'QB' ? likelyQB(h, live, player.t) : null;
  if (qb && qb.p.id !== player.id) {
    const same = games.filter((x) => x.team === player.t);
    const withQ = same.filter((x) => qb.started.has(x.gi)), other = same.filter((x) => !qb.started.has(x.gi));
    const how = `${qb.p.n} is the likely starter (inferred: he is the only ${player.t} quarterback with passing lines posted).`;
    // Only worth a line when a real share of his games came with someone else throwing.
    if (withQ.length && other.length >= Math.max(2, 0.3 * same.length)) {
      const a = avgOf(withQ), b = avgOf(other), r = rel(a, b), hr = hitRate(withQ.map((x) => x.v), line);
      const enough = withQ.length >= 5 && other.length >= 3; // a handful of games is noise
      const trend = enough ? (r >= 0.08 ? 1 : r <= -0.08 ? -1 : 0) : 0, dir = confirmDir(trend, hr.hits, hr.misses);
      add('qb', `${qb.p.n} at quarterback`, dir, 1.5, `${how} In ${withQ.length} games with him as the main passer this player averages ${one(a)} ${stat} vs ${one(b)} in ${other.length} with other quarterbacks, and went over ${line} in ${hr.hits} of ${hr.hits + hr.misses}.${enough ? '' : ' Too few games to lean on.'}${unconfirmed(trend, dir, hr.hits, hr.hits + hr.misses)}`);
      // The same games would otherwise be counted twice through "<other quarterback> is out".
      if (enough) for (const x of f) if (x.key.startsWith('out:') && x.pos === 'QB' && x.dir) { x.dir = 0; x.text += ' Counted once, under the quarterback reason.'; }
    } else if (!withQ.length && same.length) {
      row.newQB = qb.p.n;
      add('qb', `${qb.p.n} at quarterback`, 0, 0, `${how} He has not been ${player.t}'s main passer in any of this player's games this season, so none of these numbers were put up with him.`);
    }
  }
  // 5. Opponent matchup.
  if (row.dvp && opp) {
    const q = (row.dvp[1] - 1) / Math.max(1, row.dvpTeams - 1);
    add('matchup', `Matchup vs ${opp}`, q >= 0.75 ? 1 : q <= 0.25 ? -1 : 0, 1.5, `${opp} allows ${row.dvp[0]} ${stat} per game to ${h.cfg.dvp.bucketLabels[row.bucket].toLowerCase()} — ranked ${row.dvp[1]} of ${row.dvpTeams} (1 = stingiest).`);
  }
  // 6. History against this opponent.
  if (vsOpp && vsOpp.hits + vsOpp.misses >= 2) {
    const n = vsOpp.hits + vsOpp.misses;
    add('h2h', `Earlier games vs ${opp}`, n >= 3 ? (vsOpp.rate >= 0.67 ? 1 : vsOpp.rate <= 0.33 ? -1 : 0) : 0, 0.5, `Over ${line} in ${vsOpp.hits} of ${n} meetings this season, averaging ${one(vsOpp.avg)}.`);
  }
  // 7. Home / road.
  if (split && split.hits + split.misses >= 5 && rec.rate !== null) {
    const d = split.rate - rec.rate, n = split.hits + split.misses;
    const trend = d >= 0.12 ? 1 : d <= -0.12 ? -1 : 0, dir = confirmDir(trend, split.hits, split.misses);
    add('venue', row.isHome ? 'At home' : 'On the road', dir, 0.75, `${row.isHome ? 'Home' : 'Road'} games: over in ${split.hits} of ${n}, averaging ${one(split.avg)} (season ${one(seasonAvg)}).${trend && !dir ? ` ${trend > 0 ? 'Better' : 'Worse'} than his season rate, but still ${trend > 0 ? 'under' : 'over'} the line more often than not, so not counted for the ${side(trend)}.` : ''}`);
  }
  // 8. Blowout risk from the spread, with his own record in lopsided games.
  const B = BLOWOUT[h.league], o = game?.odds;
  if (B && o && o.spread !== null && Math.abs(o.spread) >= B.spread) {
    const fav = o.spread < 0 ? game.home : game.away, onFav = player.t === fav;
    const lop = games.filter((x) => isBlowout(h.league, x)), close = games.filter((x) => !isBlowout(h.league, x));
    const a = avgOf(lop), b = avgOf(close), hr = hitRate(lop.map((x) => x.v), line);
    const trend = lop.length >= 3 && b ? (rel(a, b) <= -0.08 ? -1 : rel(a, b) >= 0.08 ? 1 : 0) : 0;
    let dir = confirmDir(trend, hr.hits, hr.misses);
    let script = '';
    if (h.league === 'nba') script = onFav ? 'If it gets out of hand, starters on the favorite often sit the fourth quarter.' : 'If it gets out of hand, starters can be pulled early and bench players get the late minutes.';
    else {
      script = onFav ? 'Teams playing with a big lead run more and throw less late.' : 'Teams trailing big throw more and abandon the run.';
      if (lop.length < 3) dir = (onFav && RUSHING.has(marketKey)) || (!onFav && PASSING.has(marketKey)) ? 1 : (onFav && PASSING.has(marketKey)) || (!onFav && RUSHING.has(marketKey)) ? -1 : 0;
    }
    add('blowout', 'Blowout risk', dir, 1, `${fav} is favored by ${Math.abs(o.spread)}. ${script}${lop.length ? ` In ${lop.length} games decided by ${B.margin}+ he averaged ${one(a)} vs ${one(b)} in closer games${lop.length >= 3 ? `, going over ${line} in ${hr.hits} of ${hr.hits + hr.misses}` : ''}.` : ''}`);
  }
  // 9. Expected scoring environment from the game total: a reason only for scoring stats.
  if (o && o.total && h.league !== 'mlb') {
    const lg = (h._avgTotal ??= mean(h.games.map((g) => g.hs + g.as)));
    const r = rel(o.total, lg);
    if (Math.abs(r) >= 0.04) {
      const counts = TOTAL_MARKETS[h.league]?.has(marketKey);
      add('total', 'Game total', counts ? (r > 0 ? 1 : -1) : 0, counts ? 0.5 : 0, `The total is ${o.total}, ${r > 0 ? 'above' : 'below'} the league average of ${one(lg)} — the market expects ${r > 0 ? 'more' : 'less'} scoring than usual.${counts ? '' : ` That bears on points and touchdowns; for ${stat} it is background, not a reason for either side.`}`);
    }
  }
  // 10. Rest (NBA back-to-back).
  if (h.league === 'nba' && game) {
    const prev = nightBefore(h, live, player.t, game);
    if (prev) add('rest', 'Back-to-back', -1, 0.5, `${player.t} also ${prev.played ? 'played' : 'plays'} the night before. Tired legs and managed minutes are more common on the second night.`);
  }
  // 11. Weather (NFL, outdoors).
  if (h.league === 'nfl' && game?.weather && game.indoor !== true) {
    const bad = /rain|snow|storm|wind|shower|sleet/i.test(game.weather.text || '') || (game.weather.temp !== null && game.weather.temp <= 25);
    if (bad) add('weather', 'Weather', PASSING.has(marketKey) ? -1 : RUSHING.has(marketKey) ? 1 : 0, 0.75, `Forecast: ${game.weather.text}${game.weather.temp !== null ? `, ${game.weather.temp}°F` : ''}. Bad weather usually trims passing and leans teams toward the run.`);
  }
  // 12. What the sportsbook itself is saying.
  if (row.mkt) {
    const p = row.mkt.over;
    add('market', 'Sportsbook price', p >= 0.54 ? 1 : p <= 0.46 ? -1 : 0, 1.5, `Priced ${row.mkt.o > 0 ? '+' : ''}${row.mkt.o} over / ${row.mkt.u > 0 ? '+' : ''}${row.mkt.u} under: the book's own estimate is ${Math.round(p * 100)}% over once its margin is removed.${Math.abs(p - 0.5) >= 0.04 ? ' A shaded price usually reflects news the history has not caught up with.' : ''}`);
  }
  // Line movement is context, never a reason for a side: every hit rate here is already
  // measured against the current line, so "easier to clear" is counted in the record itself.
  const mv = row.move ?? lineMove(row.lineRec?.open?.line, line);
  if (mv) {
    const by = Math.abs(mv.pct) < 0.01 ? 'under 1%' : `${mv.up ? '+' : '−'}${Math.round(Math.abs(mv.pct) * 100)}%`;
    add('move', mv.sharp ? 'Sharp line move' : 'Line movement', 0, 0, `Opened at ${mv.open}, now ${line} (${by}). The hit rates on this page are already measured against the new number, so the move is not a reason for either side.${mv.sharp ? ` The sportsbook ${mv.up ? 'raised' : 'lowered'} what it expects from him by a lot, which usually follows news about his role or a teammate. His earlier games may not describe today's situation — find out what changed before trusting the ${mv.up ? 'low' : 'high'} hit rate it produces.` : ' A move this small is routine.'}`);
  }
  // 13. His own health.
  if (row.injury) add('self', `Listed ${row.injury.status.toLowerCase()}`, 0, 0, `${row.injury.note} Confirm he is playing — and not limited — before betting.`);
  // 14. Low-usage games left out of the record.
  if (lowN) {
    const all = row.season, lows = row.lowGames || [];
    const recent = lows.some((x) => x.recent);
    add('low', `${lowN} low-usage game${lowN > 1 ? 's' : ''} left out`, 0, 0, `${lows.map((x) => `${x.date} vs ${x.opp}: ${x.note.replace(/^Low-usage game: /, '')}`).join(' ')} ${lowN > 1 ? 'They say' : 'It says'} little about a normal game, so the record above leaves ${lowN > 1 ? 'them' : 'it'} out. Counting ${lowN > 1 ? 'them' : 'it'}, he is over ${line} in ${all.hits} of ${all.hits + all.misses}.${recent ? ' One of them was in his last two games — confirm he is healthy and in his usual role.' : ''}`);
  }

  // Several absences usually describe the same situation (e.g. a backup now starting),
  // so only the strongest one counts at full weight.
  let firstOut = true;
  for (const x of f.filter((y) => y.key.startsWith('out:') && y.dir).sort((a, b) => b.weight - a.weight)) { if (!firstOut) x.weight = 0.25; firstOut = false; }
  const score = f.reduce((s, x) => s + x.dir * x.weight, 0);
  const pro = f.filter((x) => x.dir > 0).length, con = f.filter((x) => x.dir < 0).length;
  // A lean needs more than a score: enough games, and more than one thin reason behind it.
  const raw = verdictOf(score);
  // The lean may not contradict the chance shown beside it: the record-based estimate and,
  // where the book shows both prices, the more cautious estimate used for the price check.
  let pSide = null;
  if (raw !== 'none' && Number.isFinite(row.est)) {
    const cautious = row.mkt ? (rec.hits + SIZING_PRIOR * row.base) / (sg + SIZING_PRIOR) : row.est;
    pSide = raw === 'over' ? Math.min(row.est, cautious) : 1 - Math.max(row.est, cautious);
  }
  const sup = supportedVerdict(raw, { graded: sg, hits: rec.hits, reasons: f, pSide });
  f.sort((a, b) => Math.abs(b.dir) * b.weight - Math.abs(a.dir) * a.weight);
  if (sup.held) f.push({ key: 'thin', label: 'Not enough to lean on', dir: 0, weight: 0, text: sup.held });
  return { list: f, score, pro, con, verdict: sup.verdict, raw, held: sup.held };
}

/**
 * The bet a disciplined bettor would consider on this row, or a pass with the reason.
 * History is trusted far less than the price here: the season record is
 * shrunk toward the market with twice the usual weight, and a stake is only
 * suggested when nothing suggests the history is stale.
 */
export const SIZING_PRIOR = 40;
export function bestBet(row) {
  const books = row.lineRec?.books || [];
  const graded = row.rec.hits + row.rec.misses;
  const pOver = (row.rec.hits + SIZING_PRIOR * row.base) / (graded + SIZING_PRIOR);
  let best = null;
  for (const q of books) {
    for (const [side, price, prob] of [['over', q.o, pOver], ['under', q.u, 1 - pOver]]) {
      const s = sizing(prob, price, { cap: 1 }); // untested model: never more than one unit
      if (s && (!best || s.ev > best.ev)) best = { ...s, side, price, book: q.b, prob };
    }
  }
  if (!best) return null;
  const l10 = row.l10.rate;
  const why = row.why;
  const stop =
    !row.mkt ? 'the book shows only one side of this price, so its margin cannot be removed'
    : best.ev <= 0 ? 'the price does not pay enough for the estimated chance'
    : !best.units ? 'the edge is too small to be worth a stake'
    : graded < 12 ? 'too few games this season to trust the record'
    : why.list.some((x) => x.key === 'role') ? 'his playing time has changed, so the season record is stale'
    : why.list.some((x) => x.key === 'self') ? 'he is on the injury report'
    : why.list.some((x) => x.swing) ? 'a key teammate is day-to-day and his numbers change without him'
    : why.verdict !== best.side ? 'the reasons do not line up behind this side'
    : l10 === null || (best.side === 'over' ? l10 < 0.5 : l10 > 0.5) ? 'his last 10 games point the other way'
    : null;
  if (stop) return { ...best, units: 0, stop };
  return { ...best, stop: null };
}

/** Cross-book arbitrage and middles over every posted line (needs two or more books). */
export function arbRows(h, live) {
  const now = Date.now(), groups = new Map(), books = new Set();
  for (const l of live.lines?.lines || []) {
    if (l.live || Date.parse(l.start) <= now) continue;
    l.books.forEach((b) => books.add(b.b));
    const k = `${l.g}|${l.pid}|${l.m}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  const arbs = [], middles = [];
  for (const [k, lines] of groups) {
    const [g, pid, m] = k.split('|');
    const player = h.players[g]?.get(pid), market = h.marketByKey[m];
    if (!player || !market) continue;
    const found = scanMarket(lines);
    const games = relevantGames(h, player, m);
    for (const a of found.arbs) arbs.push({ player, market, game: live.gameById.get(lines[0].gid), ...a });
    for (const x of found.middles) {
      // How often has he actually landed in the window?
      const hits = games.filter((y) => y.v > x.window[0] && y.v < x.window[1]).length;
      const freq = games.length ? hits / games.length : 0;
      const ev = freq * x.middlePayout + (1 - freq) * x.profit; // per 100 staked
      if (x.profit > -12) middles.push({ player, market, game: live.gameById.get(lines[0].gid), ...x, hits, n: games.length, freq, ev });
    }
  }
  arbs.sort((a, b) => b.roi - a.roi); middles.sort((a, b) => b.ev - a.ev);
  return { arbs, middles: middles.slice(0, 200), books: [...books] };
}

// ---------------------------------------------------------------------------
// Per-game context for hover cards.
// ---------------------------------------------------------------------------
function teamRegulars(h, group, team) {
  const cache = (h._regulars ||= {});
  const key = `${group}|${team}`;
  if (cache[key]) return cache[key];
  const idx = h.groups[group].idx, out = [];
  for (const p of h.players[group].values()) {
    const rows = p.g.filter((r) => (r[1] === 1 ? h.games[r[0]].h : h.games[r[0]].a) === team);
    if (rows.length < 5) continue;
    const avg = (k) => mean(rows.map((r) => r[3 + idx[k]]));
    const load = h.league === 'nba' ? avg('min') : h.league === 'nfl' ? avg('passAtt') + avg('rushAtt') + avg('targets') : 0;
    if (h.league === 'nba' ? load < 24 : h.league === 'nfl' ? load < 8 : true) continue;
    out.push({ p, load, played: new Set(rows.map((r) => r[0])), first: rows[0][0], last: rows[rows.length - 1][0] });
  }
  return (cache[key] = out.sort((a, b) => b.load - a.load).slice(0, 6));
}

/** Everything worth knowing about one game in a player's log. */
export function gameContext(h, player, marketKey, x, line) {
  const g = x.game, mine = x.home ? g.hs : g.as, theirs = x.home ? g.as : g.hs, margin = mine - theirs;
  const B = BLOWOUT[h.league];
  const notes = [];
  if (B && Math.abs(margin) >= B.margin) notes.push(`Blowout ${margin > 0 ? 'win' : 'loss'} (${Math.abs(margin)}-point margin) — late minutes and play-calling were not normal.`);
  else if (B && Math.abs(margin) <= 3) notes.push('One-score game — starters played to the end.');
  if (h.league !== 'mlb') {
    const missing = teamRegulars(h, player.group, x.team).filter((t) => t.p.id !== player.id && !t.played.has(x.gi) && t.first < x.gi && t.last >= x.gi - 0).map((t) => t.p.n);
    if (missing.length) notes.push(`Teammates out: ${missing.join(', ')}.`);
  }
  if (h.league === 'nba') {
    const idx = h.groups.all.idx, min = x.stats[idx.min], avg = mean(player.g.map((r) => r[3 + idx.min]));
    if (avg && Math.abs(min - avg) >= 5) notes.push(`Played ${min} minutes, ${min > avg ? 'well above' : 'well below'} his ${avg.toFixed(1)} average.`);
    if (!x.started && player.g.filter((r) => r[2] === 1).length > player.g.length / 2) notes.push('Came off the bench (he usually starts).');
    if (x.started && player.g.filter((r) => r[2] === 1).length < player.g.length / 2) notes.push('Started (he usually comes off the bench).');
    // Second night of a back-to-back?
    for (let i = x.gi - 1; i >= 0; i--) { const pg = h.games[i]; if (pg.h === x.team || pg.a === x.team) { if (isNextDay(pg.d, g.d)) notes.push('Second night of a back-to-back.'); break; } }
    if (x.stats[idx.pf] >= 5) notes.push(`Foul trouble (${x.stats[idx.pf]} fouls).`);
  }
  if (h.league === 'mlb' && player.group === 'bat') { const s = x.stats[h.groups.bat.idx.slot]; if (s) notes.push(`Batted ${s}${['', 'st', 'nd', 'rd'][s] || 'th'} in the order${x.started ? '' : ' (entered as a substitute)'}.`); }
  if (h.league === 'mlb' && player.group === 'pit' && !x.started) notes.push('Relief appearance.');
  if (x.low) notes.unshift(`${x.low} Left out of the lean.`);
  if (g.t === 3) notes.push('Postseason game.');
  const fits = statsFor(h.league, player);
  // A stat outside his position reads as 0, so its part of the line is left out.
  const s = (k) => (fits && fits.size && !fits.has(k) ? 0 : x.stats[h.groups[player.group].idx[k]]);
  let statLine;
  if (h.league === 'nba') statLine = [`${s('min')} MIN`, `${s('pts')} PTS`, `${s('reb')} REB`, `${s('ast')} AST`, `${s('fg3m')}-${s('fg3a')} 3PT`, `${s('fgm')}-${s('fga')} FG`, `${s('ftm')}-${s('fta')} FT`, `${s('stl')} STL`, `${s('blk')} BLK`, `${s('tov')} TO`];
  else if (h.league === 'nfl') statLine = [s('passAtt') ? `${s('passCmp')}/${s('passAtt')}, ${s('passYds')} pass yds, ${s('passTD')} TD, ${s('passInt')} INT` : null, s('rushAtt') ? `${s('rushAtt')} rush, ${s('rushYds')} yds, ${s('rushTD')} TD` : null, s('targets') || s('rec') ? `${s('rec')} rec on ${s('targets')} targets, ${s('recYds')} yds, ${s('recTD')} TD` : null, s('tackles') ? `${s('tackles')} tackles, ${s('sacks')} sacks` : null, s('fga') ? `${s('fgm')}/${s('fga')} FG, ${s('kickPts')} pts` : null].filter(Boolean);
  else if (player.group === 'bat') statLine = [`${s('h')}-for-${s('ab')}`, `${s('r')} R`, `${s('rbi')} RBI`, `${s('hr')} HR`, `${s('tb')} TB`, `${s('bb')} BB`, `${s('k')} K`, `${s('sb')} SB`];
  else statLine = [`${Math.floor(s('outs') / 3)}.${s('outs') % 3} IP`, `${s('k')} K`, `${s('h')} H`, `${s('er')} ER`, `${s('bb')} BB`, `${s('pitches')} pitches`];
  return { date: g.d, opp: x.opp, home: x.home, result: `${margin > 0 ? 'W' : margin < 0 ? 'L' : 'T'} ${mine}-${theirs}`, value: x.v, line, outcome: line === null || line === undefined ? null : x.v > line ? 'over' : x.v < line ? 'under' : 'push', label: h.marketByKey[marketKey].label, statLine, notes };
}

/**
 * What one defense has given up at a position, game by game: for every game `opp` has
 * played, the opposing players at this player's position and what each did in this stat.
 * Returns null where "allowed to his position" does not mean anything for the stat.
 * { opp, bucket, label, allowed, rank, teams, games: [{ gi, date, vs, home, top: [{ id, name, v }], total }], over, of }
 * `over`/`of`: in how many of those games the leading player at the position beat `line`.
 */
export function opponentReport(h, player, marketKey, opp, line = null) {
  const market = h.marketByKey[marketKey];
  const bucket = bucketOf(h.league, player.group, player.p, player.p === 'SP');
  if (!opp || !market || !bucket || !dvpApplies(h.league, player, market)) return null;
  h._oppReport ||= {};
  const key = `${opp}|${bucket}|${player.group}|${marketKey}`;
  let games = h._oppReport[key];
  if (!games) {
    const byGame = new Map();
    for (const p of h.players[player.group].values()) {
      // His position per game: a baseball pitcher only counts in games he started.
      if (h.league !== 'mlb' && bucketOf(h.league, p.group, p.p, false) !== bucket) continue;
      for (const x of series(h, p, marketKey)) {
        if (x.opp !== opp) continue;
        if (h.league === 'mlb' && bucketOf(h.league, p.group, p.p, x.started) !== bucket) continue;
        if (x.v === null || x.v === undefined) continue;
        if (!byGame.has(x.gi)) byGame.set(x.gi, []);
        byGame.get(x.gi).push({ id: p.id, name: p.n, v: x.v, group: p.group });
      }
    }
    games = [...byGame].sort((a, b) => b[0] - a[0]).map(([gi, list]) => {
      const g = h.games[gi];
      list.sort((a, b) => b.v - a.v);
      return { gi, date: g.d, vs: g.h === opp ? g.a : g.h, home: g.h === opp, top: list.slice(0, 3), total: Math.round(list.reduce((t, x) => t + x.v, 0) * 10) / 10 };
    });
    h._oppReport[key] = games;
  }
  const dvp = h.dvp[opp]?.b?.[bucket]?.[marketKey] || null;
  const led = games.filter((g) => g.top.length);
  return {
    opp, bucket, label: h.cfg.dvp.bucketLabels[bucket], allowed: dvp ? dvp[0] : null, rank: dvp ? dvp[1] : null, teams: h.dvpTeams, games,
    over: line === null ? null : led.filter((g) => g.top[0].v > line).length, of: led.length,
  };
}

/** The strongest plays for the strip at the top of a board. */
const TOP_SKIP = new Set(['recLong', 'rushLong']); // one-play props: too swingy to headline
export function topPlays(allRows, n = 6) {
  const rows = allRows.filter((r) => !TOP_SKIP.has(r.marketKey));
  const staked = rows.filter((r) => r.bet?.units > 0).sort((a, b) => b.bet.units - a.bet.units || b.bet.ev - a.bet.ev);
  const pool = staked.length ? staked : rows.filter((r) => r.why.verdict !== 'none' && !r.reference).sort((a, b) => Math.abs(b.why.score) - Math.abs(a.why.score));
  const seen = new Set(), out = [];
  for (const r of pool) { if (seen.has(r.player.id)) continue; seen.add(r.player.id); out.push(r); if (out.length === n) break; }
  const sideOf = (r) => (r.bet?.units ? r.bet.side : r.why.verdict);
  out.sort((x, y) => (sideOf(x) === 'over' ? 0 : 1) - (sideOf(y) === 'over' ? 0 : 1));
  return { rows: out, staked: staked.length > 0 };
}

// ---------- hit-rate ladder (display helpers, read-only) ----------
/**
 * Heat step for an over rate, on the whole percent that is shown: 2 = 70 and up, 1 = 60 to 69,
 * 0 = 45 to 59, -1 = 31 to 44, -2 = 30 and under. Null when there are fewer than three graded
 * games, which is too few to colour.
 */
export function heatStep(stats) {
  if (!stats || stats.rate === null || stats.rate === undefined || stats.hits + stats.misses < 3) return null;
  const p = Math.round(stats.rate * 100);
  return p >= 70 ? 2 : p >= 60 ? 1 : p >= 45 ? 0 : p >= 31 ? -1 : -2;
}

/**
 * Every hit-rate window of a board row, in the order the board shows them. Nothing is computed
 * here: these are the row's own numbers. `repeats` marks a last-N window that already covers his
 * whole season, so it would only say what the Season column says.
 */
export function rateLadder(row) {
  const last = (key, size) => ({ key, label: `L${size}`, short: `L${size}`, size, stats: row[key], repeats: row.games <= size });
  return [
    last('l5', 5), last('l10', 10), last('l20', 20),
    { key: 'season', label: 'Season', short: 'SZN', size: 0, stats: row.season, repeats: false },
    { key: 'vs', label: row.opp ? `vs ${row.opp}` : 'vs Opp', short: row.opp ? `vs ${row.opp}` : 'vs Opp', size: 0, stats: row.vsOpp, repeats: false },
    { key: 'split', label: row.isHome === null ? 'Home / Away' : row.isHome ? 'Home' : 'Away', short: row.isHome === null ? 'H/A' : row.isHome ? 'Home' : 'Away', size: 0, stats: row.split, repeats: false },
  ];
}

/**
 * The same windows for any list of games (newest first) against any line: the player page's
 * ladder. A last-N window is listed only when it is shorter than the season it is cut from
 * (the last 5 always is). `opp` adds the head-to-head window.
 */
export function ladderFor(games, line, { opp = null } = {}) {
  const out = [5, 10, 20].filter((n) => n === 5 || games.length > n / 2).map((n) => ({ key: `l${n}`, label: `L${n}`, size: n, games: games.slice(0, n) }));
  out.push({ key: 'season', label: 'Season', size: 0, games });
  if (opp) out.push({ key: 'vs', label: `vs ${opp}`, size: 0, games: games.filter((x) => x.opp === opp) });
  out.push({ key: 'home', label: 'Home', size: 0, games: games.filter((x) => x.home) }, { key: 'away', label: 'Away', size: 0, games: games.filter((x) => !x.home) });
  return out.map((w) => ({ key: w.key, label: w.label, size: w.size, stats: summarize(w.games, line) }));
}

// ---------- recent consistency (display helpers, read-only) ----------
/**
 * What his last games did against this line, in plain words: "Over in 8 of last 10".
 * It speaks for the lean's side, or for the side that happened more when there is no lean.
 * It states what happened and predicts nothing.
 */
export function consistency(row) {
  const st = row.l10;
  const n = st ? st.hits + st.misses + (st.pushes || 0) : 0;
  if (!n) return null;
  const side = row.lean === 'over' || row.lean === 'under' ? row.lean : st.hits >= st.misses ? 'over' : 'under';
  const hits = side === 'over' ? st.hits : st.misses;
  const run = row.streak && row.streak.side === side && row.streak.length >= 4 ? row.streak.length : 0;
  const word = side === 'over' ? 'Over' : 'Under';
  const text = n < 3 ? `${word} in ${hits} of ${n} so far` : `${word} in ${hits} of last ${n}`;
  return { side, hits, n, run, text, runText: run ? `${run} straight` : '' };
}
/**
 * The "Most Consistent" order: last-10 hit rate toward the lean's side, then last 5, then the season.
 * Null for a prop with no lean or fewer than 8 games: those are left out of that order.
 */
export function steadyScore(row) {
  if ((row.lean !== 'over' && row.lean !== 'under') || row.games < 8) return null;
  const toward = (st) => (st && st.rate !== null && st.rate !== undefined ? (row.lean === 'over' ? st.rate : 1 - st.rate) : 0);
  return Math.round(toward(row.l10) * 1000) * 1e6 + Math.round(toward(row.l5) * 1000) * 1e3 + Math.round(toward(row.season) * 1000);
}
