// Data loading + every number the dashboard shows. No DOM in here.
import { LEAGUES, marketValue, statIndexOf, bucketOf } from './markets.js';
import { hitRate, currentStreak, mean, median, devigTwoWay, wilsonInterval, sizing, scanMarket } from './edge.js';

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
    out.push({ v: marketValue(market, grp.idx, stats), gi: row[0], game, home, started: row[2] === 1, team: home ? game.h : game.a, opp: home ? game.a : game.h, stats });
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
  const e = estimate(season, mkt);
  const bucket = bucketOf(h.league, player.group, player.p, player.p === 'SP');
  const dvp = opp && bucket ? h.dvp[opp]?.b?.[bucket]?.[marketKey] || null : null;
  const row = {
    player, marketKey, market: h.marketByKey[marketKey], line, lineRec, game, opp, isHome,
    l5: win(5), l10: win(10), l20: win(20), season, vsOpp, split,
    streak: currentStreak(games.map((x) => x.v), line),
    mkt, ...e, lean: e.edge >= 0 ? 'over' : 'under',
    dvp, dvpTeams: h.dvpTeams, bucket,
    injury: live.injuryById.get(player.id) || null,
    teamGamesMissed: missedRecently(h, player),
    star: (player.group === STAR_WEIGHTS[h.league].group && starRanks(h).get(player.id)) || null,
  };
  row.why = factors(h, live, row, games);
  row.bet = bestBet(row);
  if (row.why.verdict !== 'none') row.lean = row.why.verdict;
  return row;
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
  const st = starRanks(h), rk = (p) => (p.group === STAR_WEIGHTS[h.league].group && st.get(p.id)) || 1e9;
  return out.sort((a, b) => rk(a) - rk(b) || b.g.length - a.g.length).slice(0, limit);
}

// ---------------------------------------------------------------------------
// "Why" engine: independent reasons for or against the over, each with its
// own evidence. dir: +1 supports the over, -1 the under, 0 is context only.
// ---------------------------------------------------------------------------
const BLOWOUT = { nba: { spread: 10.5, margin: 15 }, nfl: { spread: 9.5, margin: 14 } };
const OUT_RE = /out|reserve|suspen|doubtful|injured list|-day/i;
const PASSING = new Set(['passYds', 'passTD', 'passCmp', 'passAtt', 'recYds', 'rec', 'targets', 'recLong']);
const RUSHING = new Set(['rushYds', 'rushAtt', 'rushLong']);
const avgOf = (games) => mean(games.map((x) => x.v));
const rel = (a, b) => (b ? (a - b) / b : 0);
const one = (v) => (v === null ? '–' : v.toFixed(1));

/** Teammates listed as out who normally carry a real share of the offense. */
export function keyTeammatesOut(h, live, player) {
  const out = [];
  for (const inj of live.injuries) {
    if (inj.team !== player.t || !inj.id || inj.id === player.id || !OUT_RE.test(inj.status)) continue;
    const mate = h.players[player.group]?.get(inj.id);
    if (!mate || mate.g.length < 3) continue;
    const idx = h.groups[player.group].idx;
    const load = (k) => mean(mate.g.map((r) => r[3 + idx[k]]));
    const weight = h.league === 'nba' ? load('min') : h.league === 'nfl' ? load('passAtt') + load('rushAtt') + load('targets') : 0;
    if (h.league === 'nba' ? weight < 20 : weight < 5) continue;
    out.push({ inj, mate, weight, played: new Set(mate.g.map((r) => r[0])) });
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

export function factors(h, live, row, games) {
  const f = [];
  const add = (key, label, dir, weight, text) => f.push({ key, label, dir, weight, text });
  const { player, line, game, opp, market, marketKey } = row;
  const stat = market.label.toLowerCase();
  const seasonAvg = row.season.avg;

  // 1. Season-long record against this exact line.
  const sg = row.season.hits + row.season.misses;
  if (sg >= 8 && row.season.rate !== null) {
    const d = row.season.rate >= 0.6 ? 1 : row.season.rate <= 0.4 ? -1 : 0;
    add('season', 'Season record', d, 1.5, `Over ${line} in ${row.season.hits} of ${sg} games this season (${Math.round(row.season.rate * 100)}%), averaging ${one(seasonAvg)}.`);
  }
  // 2. Recent form versus his own season norm.
  if (games.length >= 8) {
    const l5 = avgOf(games.slice(0, 5)), r = rel(l5, seasonAvg);
    add('form', 'Recent form', r >= 0.1 ? 1 : r <= -0.1 ? -1 : 0, 1, `Last 5 average ${one(l5)} vs ${one(seasonAvg)} for the season (${r >= 0 ? '+' : ''}${Math.round(r * 100)}%). Over in ${row.l5.hits} of ${row.l5.hits + row.l5.misses} of those.`);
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
  for (const t of keyTeammatesOut(h, live, player)) {
    const split = withWithout(games, player, t);
    const n0 = split.without.length, a0 = avgOf(split.without), a1 = avgOf(split.with);
    if (n0 >= 2 && a1 !== null) {
      const r = rel(a0, a1), hr = hitRate(split.without.map((x) => x.v), line);
      add(`out:${t.mate.id}`, `${t.mate.n} is ${t.inj.status.toLowerCase()}`, n0 >= 3 && r >= 0.08 ? 1 : n0 >= 3 && r <= -0.08 ? -1 : 0, 2,
        `In ${n0} games without ${t.mate.n} he averages ${one(a0)} ${stat} vs ${one(a1)} with him, and went over ${line} in ${hr.hits} of ${hr.hits + hr.misses}.${n0 < 3 ? ' Too few games to lean on.' : ''}`);
    } else {
      add(`out:${t.mate.id}`, `${t.mate.n} is ${t.inj.status.toLowerCase()}`, 0, 0, `${t.mate.n} has played every game he has this season, so there is no "without him" sample yet. Expect his ${h.league === 'nba' ? `${one(t.weight)} minutes` : 'touches'} to be spread around.`);
    }
  }
  // 5. Opponent matchup.
  if (row.dvp && opp) {
    const q = (row.dvp[1] - 1) / Math.max(1, row.dvpTeams - 1);
    add('matchup', `Matchup vs ${opp}`, q >= 0.75 ? 1 : q <= 0.25 ? -1 : 0, 1.5, `${opp} allows ${row.dvp[0]} ${stat} per game to ${h.cfg.dvp.bucketLabels[row.bucket].toLowerCase()} — ranked ${row.dvp[1]} of ${row.dvpTeams} (1 = stingiest).`);
  }
  // 6. History against this opponent.
  if (row.vsOpp && row.vsOpp.hits + row.vsOpp.misses >= 2) {
    const n = row.vsOpp.hits + row.vsOpp.misses;
    add('h2h', `Earlier games vs ${opp}`, n >= 3 ? (row.vsOpp.rate >= 0.67 ? 1 : row.vsOpp.rate <= 0.33 ? -1 : 0) : 0, 0.5, `Over ${line} in ${row.vsOpp.hits} of ${n} meetings this season, averaging ${one(row.vsOpp.avg)}.`);
  }
  // 7. Home / road.
  if (row.split && row.split.hits + row.split.misses >= 5 && row.season.rate !== null) {
    const d = row.split.rate - row.season.rate;
    add('venue', row.isHome ? 'At home' : 'On the road', d >= 0.12 ? 1 : d <= -0.12 ? -1 : 0, 0.75, `${row.isHome ? 'Home' : 'Road'} games: over in ${row.split.hits} of ${row.split.hits + row.split.misses}, averaging ${one(row.split.avg)} (season ${one(seasonAvg)}).`);
  }
  // 8. Blowout risk from the spread, with his own record in lopsided games.
  const B = BLOWOUT[h.league], o = game?.odds;
  if (B && o && o.spread !== null && Math.abs(o.spread) >= B.spread) {
    const fav = o.spread < 0 ? game.home : game.away, onFav = player.t === fav;
    const lop = games.filter((x) => isBlowout(h.league, x)), close = games.filter((x) => !isBlowout(h.league, x));
    const a = avgOf(lop), b = avgOf(close);
    let dir = lop.length >= 3 && b ? (rel(a, b) <= -0.08 ? -1 : rel(a, b) >= 0.08 ? 1 : 0) : 0;
    let script = '';
    if (h.league === 'nba') script = onFav ? 'If it gets out of hand, starters on the favorite often sit the fourth quarter.' : 'If it gets out of hand, starters can be pulled early and bench players get the late minutes.';
    else {
      script = onFav ? 'Teams playing with a big lead run more and throw less late.' : 'Teams trailing big throw more and abandon the run.';
      if (lop.length < 3) dir = (onFav && RUSHING.has(marketKey)) || (!onFav && PASSING.has(marketKey)) ? 1 : (onFav && PASSING.has(marketKey)) || (!onFav && RUSHING.has(marketKey)) ? -1 : 0;
    }
    add('blowout', 'Blowout risk', dir, 1, `${fav} is favored by ${Math.abs(o.spread)}. ${script}${lop.length ? ` In ${lop.length} games decided by ${B.margin}+ he averaged ${one(a)} vs ${one(b)} in closer games.` : ''}`);
  }
  // 9. Expected scoring environment from the game total.
  if (o && o.total && h.league !== 'mlb') {
    const lg = (h._avgTotal ??= mean(h.games.map((g) => g.hs + g.as)));
    const r = rel(o.total, lg);
    if (Math.abs(r) >= 0.04) add('total', 'Game total', r > 0 ? 1 : -1, 0.75, `The total is ${o.total}, ${r > 0 ? 'above' : 'below'} the league average of ${one(lg)} — the market expects ${r > 0 ? 'more' : 'less'} scoring than usual.`);
  }
  // 10. Rest (NBA back-to-back).
  if (h.league === 'nba' && game) {
    let last = null;
    for (let i = h.games.length - 1; i >= 0; i--) if (h.games[i].h === player.t || h.games[i].a === player.t) { last = h.games[i]; break; }
    if (last && Date.parse(game.date) - Date.parse(last.d) < 30 * 3600000) add('rest', 'Back-to-back', -1, 0.5, `${player.t} also played the night before. Tired legs and managed minutes are more common on the second night.`);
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
  const open = row.lineRec?.open;
  if (open && open.line !== null && open.line !== line) add('move', 'Line movement', line > open.line ? 1 : -1, 0.75, `Opened at ${open.line}, now ${line}. The line moved ${line > open.line ? 'up, so money came in on the over' : 'down, so money came in on the under'} — and the number is now ${line > open.line ? 'harder' : 'easier'} to clear.`);
  // 13. His own health.
  if (row.injury) add('self', `Listed ${row.injury.status.toLowerCase()}`, 0, 0, `${row.injury.note} Confirm he is playing — and not limited — before betting.`);

  // Several absences usually describe the same situation (e.g. a backup now starting),
  // so only the strongest one counts at full weight.
  let firstOut = true;
  for (const x of f.filter((y) => y.key.startsWith('out:') && y.dir).sort((a, b) => b.weight - a.weight)) { if (!firstOut) x.weight = 0.25; firstOut = false; }
  const score = f.reduce((s, x) => s + x.dir * x.weight, 0);
  const pro = f.filter((x) => x.dir > 0).length, con = f.filter((x) => x.dir < 0).length;
  return { list: f.sort((a, b) => Math.abs(b.dir) * b.weight - Math.abs(a.dir) * a.weight), score, pro, con, verdict: score >= 1.5 ? 'over' : score <= -1.5 ? 'under' : 'none' };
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
  const graded = row.season.hits + row.season.misses;
  const pOver = (row.season.hits + SIZING_PRIOR * row.base) / (graded + SIZING_PRIOR);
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
    best.ev <= 0 ? 'the price does not pay enough for the estimated chance'
    : graded < 12 ? 'too few games this season to trust the record'
    : why.list.some((x) => x.key === 'role') ? 'his playing time has changed, so the season record is stale'
    : why.list.some((x) => x.key === 'self') ? 'he is on the injury report'
    : why.verdict !== best.side ? 'the reasons do not line up behind this side'
    : l10 === null || (best.side === 'over' ? l10 < 0.5 : l10 > 0.5) ? 'his last 10 games point the other way'
    : null;
  if (stop) return { ...best, units: 0, stop };
  return { ...best, units: Math.max(0.25, best.units), stop: null };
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
    for (let i = x.gi - 1; i >= 0; i--) { const pg = h.games[i]; if (pg.h === x.team || pg.a === x.team) { if (Date.parse(g.d) - Date.parse(pg.d) < 30 * 3600000) notes.push('Second night of a back-to-back.'); break; } }
    if (x.stats[idx.pf] >= 5) notes.push(`Foul trouble (${x.stats[idx.pf]} fouls).`);
  }
  if (h.league === 'mlb' && player.group === 'bat') { const s = x.stats[h.groups.bat.idx.slot]; if (s) notes.push(`Batted ${s}${['', 'st', 'nd', 'rd'][s] || 'th'} in the order${x.started ? '' : ' (entered as a substitute)'}.`); }
  if (h.league === 'mlb' && player.group === 'pit' && !x.started) notes.push('Relief appearance.');
  if (g.t === 3) notes.push('Postseason game.');
  const s = (k) => x.stats[h.groups[player.group].idx[k]];
  let statLine;
  if (h.league === 'nba') statLine = [`${s('min')} MIN`, `${s('pts')} PTS`, `${s('reb')} REB`, `${s('ast')} AST`, `${s('fg3m')}-${s('fg3a')} 3PT`, `${s('fgm')}-${s('fga')} FG`, `${s('ftm')}-${s('fta')} FT`, `${s('stl')} STL`, `${s('blk')} BLK`, `${s('tov')} TO`];
  else if (h.league === 'nfl') statLine = [s('passAtt') ? `${s('passCmp')}/${s('passAtt')}, ${s('passYds')} pass yds, ${s('passTD')} TD, ${s('passInt')} INT` : null, s('rushAtt') ? `${s('rushAtt')} rush, ${s('rushYds')} yds, ${s('rushTD')} TD` : null, s('targets') || s('rec') ? `${s('rec')} rec on ${s('targets')} targets, ${s('recYds')} yds, ${s('recTD')} TD` : null, s('tackles') ? `${s('tackles')} tackles, ${s('sacks')} sacks` : null, s('fga') ? `${s('fgm')}/${s('fga')} FG, ${s('kickPts')} pts` : null].filter(Boolean);
  else if (player.group === 'bat') statLine = [`${s('h')}-for-${s('ab')}`, `${s('r')} R`, `${s('rbi')} RBI`, `${s('hr')} HR`, `${s('tb')} TB`, `${s('bb')} BB`, `${s('k')} K`, `${s('sb')} SB`];
  else statLine = [`${Math.floor(s('outs') / 3)}.${s('outs') % 3} IP`, `${s('k')} K`, `${s('h')} H`, `${s('er')} ER`, `${s('bb')} BB`, `${s('pitches')} pitches`];
  return { date: g.d, opp: x.opp, home: x.home, result: `${margin > 0 ? 'W' : margin < 0 ? 'L' : 'T'} ${mine}-${theirs}`, value: x.v, line, outcome: line === null || line === undefined ? null : x.v > line ? 'over' : x.v < line ? 'under' : 'push', label: h.marketByKey[marketKey].label, statLine, notes };
}

/** The strongest plays for the strip at the top of a board. */
export function topPlays(rows, n = 6) {
  const staked = rows.filter((r) => r.bet?.units > 0).sort((a, b) => b.bet.units - a.bet.units || b.bet.ev - a.bet.ev);
  const pool = staked.length ? staked : rows.filter((r) => r.why.verdict !== 'none' && !r.reference).sort((a, b) => Math.abs(b.why.score) - Math.abs(a.why.score));
  const seen = new Set(), out = [];
  for (const r of pool) { if (seen.has(r.player.id)) continue; seen.add(r.player.id); out.push(r); if (out.length === n) break; }
  const sideOf = (r) => (r.bet?.units ? r.bet.side : r.why.verdict);
  out.sort((x, y) => (sideOf(x) === 'over' ? 0 : 1) - (sideOf(y) === 'over' ? 0 : 1));
  return { rows: out, staked: staked.length > 0 };
}
