// Game Recap: what happened in one finished game, set against the pick log, the visitor's own
// entries and each player's season. Pure functions: no DOM, no network, nothing predicted.
// `h` is a history object as loadHistory builds it; `live` a live file as loadLive builds it.
import { marketValue, bucketOf, statsFor } from './markets.js';
import { participationOf, lowUsageGames, upcomingGameFor } from './data.js';

const DAY = 86400000;
const r1 = (v) => Math.round(v * 10) / 10;
const mean = (a) => (a.length ? a.reduce((t, v) => t + v, 0) / a.length : null);
const teamOf = (game, row) => (row[1] === 1 ? game.h : game.a);
const everyone = (h) => Object.values(h.players).flatMap((m) => [...m.values()]);
const rowAt = (p, gi) => p.g.find((r) => r[0] === gi) || null;

/** Index of a finished game in the history by its id, or -1. */
export function gameIndex(h, id) {
  if (!h._gameIdx) h._gameIdx = new Map(h.games.map((g, i) => [String(g.id), i]));
  return h._gameIdx.get(String(id)) ?? -1;
}

/** Seconds as a game clock: 1884 -> "31:24". Anything but a whole number of seconds, 0 or more -> null. */
export function clock(seconds) {
  if (!Number.isInteger(seconds) || seconds < 0) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Time of possession for one finished game (NFL; `tp` and `pl` on the game are [home, away]):
 * { away: { team, secs, clock, plays, share }, home: { ... } }, or null when the game has no figure.
 * `share` is that team's part of the two times in percent (the two add up to 100); `plays` is null when not stored.
 */
export function possession(game) {
  const tp = game?.tp, pl = game?.pl;
  if (!Array.isArray(tp) || tp.length !== 2 || !tp.every((v) => Number.isInteger(v) && v > 0)) return null;
  const plays = Array.isArray(pl) && pl.length === 2 && pl.every((v) => Number.isInteger(v) && v > 0) ? pl : [null, null];
  const homeShare = Math.round((tp[0] / (tp[0] + tp[1])) * 1000) / 10;
  const side = (team, i, share) => ({ team, secs: tp[i], clock: clock(tp[i]), plays: plays[i], share });
  return { away: side(game.a, 1, Math.round((100 - homeShare) * 10) / 10), home: side(game.h, 0, homeShare) };
}

/**
 * One line for a player's game card: his team's time of possession, the opponent's in brackets,
 * and his team's plays when stored: "Time of possession 31:24 (DET 28:36) · 68 plays". null when unknown.
 */
export function possessionNote(game, playerIsHome) {
  const p = possession(game);
  if (!p) return null;
  const mine = playerIsHome ? p.home : p.away, theirs = playerIsHome ? p.away : p.home;
  return `Time of possession ${mine.clock} (${theirs.team} ${theirs.clock})${mine.plays ? ` · ${mine.plays} plays` : ''}`;
}

/** The viewer's calendar day of a game: "2026-12-20". */
export function localDay(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Finished games from the history for the last `days` days, newest first, grouped by day:
 * [{ day, games: [{ gi, game }] }]. `skip` holds ids already shown somewhere else on the page.
 */
export function recentResults(h, { now = Date.now(), days = 7, skip = null, dayOf = localDay } = {}) {
  const from = now - (days + 1) * DAY, out = [];
  for (let gi = h.games.length - 1; gi >= 0; gi--) {
    const game = h.games[gi], at = Date.parse(game.d);
    if (!(at >= from) || at > now || skip?.has(String(game.id))) continue;
    const day = dayOf(game.d);
    let grp = out.find((x) => x.day === day);
    if (!grp) out.push(grp = { day, games: [] });
    grp.games.push({ gi, game });
  }
  out.sort((a, b) => b.day.localeCompare(a.day));
  for (const grp of out) grp.games.sort((a, b) => b.game.d.localeCompare(a.game.d) || a.gi - b.gi);
  return out;
}

/** Did the game go past regulation? Only the slate's status line says so; null when nothing does. */
export function wentToOvertime(slateGame) {
  const s = slateGame?.status;
  if (!s || !/final/i.test(s)) return null;
  const m = String(s).match(/(\d)?\s*OT\b/i);
  return m ? { periods: Number(m[1]) || 1, label: s } : false;
}

/**
 * The closing spread and total against the final score. `odds.spread` is the home team's spread.
 * Each half is null when its number is missing: nothing is guessed.
 * { spread: { fav, dog, by, margin, result: 'covered' | 'missed' | 'push' } | null,
 *   total: { line, points, result: 'over' | 'under' | 'push' } | null }
 */
export function coverFacts(game, odds) {
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!game || !odds || !num(game.hs) || !num(game.as)) return null;
  let spread = null, total = null;
  if (num(odds.spread)) {
    if (odds.spread === 0) spread = { fav: null, dog: null, by: 0, margin: Math.abs(game.hs - game.as), result: 'push' };
    else {
      const homeFav = odds.spread < 0, by = Math.abs(odds.spread), margin = homeFav ? game.hs - game.as : game.as - game.hs;
      spread = { fav: homeFav ? game.h : game.a, dog: homeFav ? game.a : game.h, by, margin, result: margin > by ? 'covered' : margin < by ? 'missed' : 'push' };
    }
  }
  if (num(odds.total)) { const points = game.hs + game.as; total = { line: odds.total, points, result: points > odds.total ? 'over' : points < odds.total ? 'under' : 'push' }; }
  return spread || total ? { spread, total } : null;
}

// ---------- our calls ----------
const KIND_ORDER = { staked: 0, top: 1, lean: 2 };
/** One of the strongest cases that day (or a price-backed pick): the ones the Track Record lists first. */
export const isStrongest = (play) => play.kind === 'top' || play.kind === 'staked';

/**
 * Every pick the track record holds for this game, strongest first, with the game's record.
 * Results are the stored ones; nothing is regraded here.
 */
export function callsForGame(track, league, gameId) {
  const plays = (track?.plays || []).filter((p) => p.league === league && String(p.gameId) === String(gameId))
    .sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || String(a.player).localeCompare(String(b.player)) || String(a.market).localeCompare(String(b.market)));
  const record = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0 };
  const KEY = { win: 'wins', loss: 'losses', push: 'pushes', void: 'voids', pending: 'pending' };
  for (const p of plays) record[KEY[p.result] || 'pending']++;
  const strong = plays.filter(isStrongest);
  return { plays, record, strongest: { n: strong.length, wins: strong.filter((p) => p.result === 'win').length, losses: strong.filter((p) => p.result === 'loss').length } };
}
/** "7-4", with ties only when there are any: "7-4-1". */
export const recordText = (r) => `${r.wins}-${r.losses}${r.pushes ? `-${r.pushes}` : ''}`;

/** The lines the pick log held for this game: "playerId|marketKey" -> line. */
export function linesFromCalls(plays) {
  const out = new Map();
  for (const p of plays || []) if (typeof p.line === 'number') out.set(`${p.playerId}|${p.marketKey}`, p.line);
  return out;
}

// ---------- your picks ----------
/** A value against a line for one side: 'win', 'loss' or 'push' (landed exactly on the line). */
export function gradeValue(value, line, side) {
  if (value === line) return 'push';
  return (value > line) === (side === 'over') ? 'win' : 'loss';
}

/** Does this saved leg belong to this game? By game id; a leg saved without one, by team and start time. */
export function legInGame(leg, game) {
  if (!leg || !game) return false;
  if (leg.gameId !== null && leg.gameId !== undefined && leg.gameId !== '') return String(leg.gameId) === String(game.id);
  if (!leg.start || !leg.team) return false;
  return (leg.team === game.h || leg.team === game.a) && Math.abs(Date.parse(leg.start) - Date.parse(game.d)) <= 3 * 3600000;
}

/**
 * Grade one saved leg from the box score of game `gi`:
 *  win / loss / push  he has a line in the box score (a confirmed "played, no stat" row counts as 0);
 *  void               he did not play;
 *  unknown            the game roster could not be read, or the player or stat is not in the data.
 * { result, actual, note }
 */
export function gradeLeg(h, gi, leg) {
  const game = h.games[gi], market = h.marketByKey?.[leg.marketKey];
  if (!game) return { result: 'unknown', actual: null, note: 'This game is not in the data.' };
  const groups = leg.group && h.players[leg.group] ? [leg.group] : Object.keys(h.players);
  let p = null;
  for (const g of groups) { p = h.players[g].get(String(leg.playerId)) || null; if (p) break; }
  if (!market || typeof leg.line !== 'number') return { result: 'unknown', actual: null, note: 'This stat is not in the data.' };
  if (!p) return h.league === 'nfl' ? { result: 'unknown', actual: null, note: 'No record of him in the data.' } : { result: 'void', actual: null, note: 'Did not play.' };
  const state = participationOf(h, p, gi);
  if (state === 'dnp') return { result: 'void', actual: null, note: 'Did not play.' };
  if (state !== 'line' && state !== 'zero') return { result: 'unknown', actual: null, note: 'The box score does not say whether he played.' };
  const actual = marketValue(market, h.groups[p.group].idx, rowAt(p, gi).slice(3));
  if (actual === null || actual === undefined) return { result: 'unknown', actual: null, note: 'This stat was not recorded.' };
  return { result: gradeValue(actual, leg.line, leg.side === 'under' ? 'under' : 'over'), actual, note: state === 'zero' ? 'Played, recorded no stat.' : null };
}

/**
 * The visitor's saved entries that have a leg in this game. `entryState` is one league's
 * { list: [{ name, legs }] } from the entry tray.
 * [{ name, size, legs: [{ leg, result, actual, note }], wins, losses, pushes, voids, unknown }]
 */
export function userPicks(h, gi, entryState) {
  const game = h.games[gi], out = [];
  if (!game) return out;
  for (const e of entryState?.list || []) {
    const legs = (e.legs || []).filter((l) => legInGame(l, game)).map((leg) => ({ leg, ...gradeLeg(h, gi, leg) }));
    if (!legs.length) continue;
    const n = (k) => legs.filter((l) => l.result === k).length;
    out.push({ name: e.name, size: (e.legs || []).length, legs, wins: n('win'), losses: n('loss'), pushes: n('push'), voids: n('void'), unknown: n('unknown') });
  }
  return out;
}

// ---------- box score ----------
// Each section is one kind of line in a box score. A player is listed in a section only when its
// stats belong to his position (markets.js statsFor), so a quarterback never gets a tackles line.
// col: [stat key, header, what it is, paired stat key for a "made-attempted" cell]
const SECTIONS = {
  nfl: [
    { key: 'pass', label: 'Passing', group: 'all', market: 'passYds', sort: 'passYds', has: (s) => s('passAtt') > 0, cols: [['passCmp', 'Cmp', 'Completions'], ['passAtt', 'Att', 'Pass attempts'], ['passYds', 'Yds', 'Passing yards'], ['passTD', 'TD', 'Passing touchdowns'], ['passInt', 'Int', 'Interceptions thrown']] },
    { key: 'rush', label: 'Rushing', group: 'all', market: 'rushYds', sort: 'rushYds', has: (s) => s('rushAtt') > 0, cols: [['rushAtt', 'Att', 'Rush attempts'], ['rushYds', 'Yds', 'Rushing yards'], ['rushTD', 'TD', 'Rushing touchdowns'], ['rushLong', 'Long', 'Longest rush']] },
    { key: 'rec', label: 'Receiving', group: 'all', market: 'recYds', sort: 'recYds', has: (s) => s('targets') > 0 || s('rec') > 0, cols: [['targets', 'Tgt', 'Targets'], ['rec', 'Rec', 'Receptions'], ['recYds', 'Yds', 'Receiving yards'], ['recTD', 'TD', 'Receiving touchdowns'], ['recLong', 'Long', 'Longest reception']] },
    { key: 'def', label: 'Defense', group: 'all', market: 'tackles', sort: 'tackles', fold: 8, has: (s) => s('tackles') > 0 || s('sacks') > 0 || s('defInt') > 0, cols: [['tackles', 'Tkl', 'Tackles and assists'], ['soloTackles', 'Solo', 'Solo tackles'], ['sacks', 'Sacks', 'Sacks'], ['defInt', 'Int', 'Interceptions']] },
    { key: 'kick', label: 'Kicking', group: 'all', market: 'kickPts', sort: 'kickPts', has: (s) => s('fga') > 0 || s('xpm') > 0, cols: [['fgm', 'FG', 'Field goals made'], ['fga', 'FGA', 'Field goals tried'], ['xpm', 'XP', 'Extra points made'], ['kickPts', 'Pts', 'Kicking points']] },
  ],
  nba: [
    { key: 'all', label: 'Players', group: 'all', market: 'pts', sort: 'min', has: () => true, cols: [['min', 'Min', 'Minutes'], ['pts', 'Pts', 'Points'], ['reb', 'Reb', 'Rebounds'], ['ast', 'Ast', 'Assists'], ['fg3m', '3PM', '3-pointers made'], ['stl', 'Stl', 'Steals'], ['blk', 'Blk', 'Blocks'], ['tov', 'TO', 'Turnovers'], ['fgm', 'FG', 'Field goals, made-attempted', 'fga'], ['ftm', 'FT', 'Free throws, made-attempted', 'fta']] },
  ],
  mlb: [
    { key: 'bat', label: 'Hitters', group: 'bat', market: 'h', sort: 'pa', has: (s) => s('pa') > 0, cols: [['ab', 'AB', 'At-bats'], ['h', 'H', 'Hits'], ['r', 'R', 'Runs'], ['rbi', 'RBI', 'Runs batted in'], ['hr', 'HR', 'Home runs'], ['bb', 'BB', 'Walks'], ['k', 'K', 'Strikeouts'], ['tb', 'TB', 'Total bases'], ['sb', 'SB', 'Stolen bases']] },
    { key: 'pit', label: 'Pitchers', group: 'pit', market: 'pk', sort: 'outs', has: () => true, cols: [['outs', 'IP', 'Innings pitched'], ['k', 'K', 'Strikeouts'], ['h', 'H', 'Hits allowed'], ['er', 'ER', 'Earned runs'], ['bb', 'BB', 'Walks'], ['hr', 'HR', 'Home runs allowed'], ['pitches', 'P', 'Pitches']] },
  ],
};
const cellText = (key, v, pair) => (pair !== undefined ? `${v}-${pair}` : key === 'outs' ? `${Math.floor(v / 3)}.${v % 3}` : Number.isInteger(v) ? String(v) : v.toFixed(1));

/**
 * The box score of game `gi`: both teams, away first, every player who logged a stat.
 * A player is filed under the team he played for in that game, whatever team he is on now.
 * `lines` (linesFromCalls) puts a mark on a cell whose stat had a line in the pick log:
 * mark = { line, marketKey, side: 'over' | 'under' | 'push' }.
 * { teams: [{ team, home, sections: [{ key, label, market, sort, fold, cols: [{ key, label, tip }],
 *     rows: [{ player, started, cells: [{ v, text, mark }] }] }] }] }
 */
export function boxScore(h, gi, { lines = null } = {}) {
  const game = h.games[gi];
  if (!game) return null;
  const defs = SECTIONS[h.league] || [];
  // stat key -> the single-stat market on it, per group
  const marketOf = {};
  for (const m of h.cfg.markets) if (m.sum.length === 1) (marketOf[m.group] ||= {})[m.sum[0]] = m.key;
  const teams = [game.a, game.h].map((team) => ({ team, home: team === game.h, sections: [] }));
  for (const def of defs) {
    const grp = h.groups[def.group];
    if (!grp) continue;
    const byTeam = new Map(teams.map((t) => [t.team, []]));
    for (const p of h.players[def.group].values()) {
      const row = rowAt(p, gi);
      if (!row) continue;
      const fits = statsFor(h.league, p);
      if (fits && !fits.has(def.cols[0][0])) continue;
      const s = (k) => row[3 + grp.idx[k]] || 0;
      if (!def.has(s) || !def.cols.some(([k]) => s(k))) continue;
      byTeam.get(teamOf(game, row))?.push({
        player: p, started: row[2] === 1,
        cells: def.cols.map(([k, , , pairKey]) => {
          const v = s(k), mk = marketOf[def.group]?.[k], line = mk ? lines?.get(`${p.id}|${mk}`) : undefined;
          return { v, text: cellText(k, v, pairKey ? s(pairKey) : undefined), mark: line === undefined ? null : { line, marketKey: mk, side: v > line ? 'over' : v < line ? 'under' : 'push' } };
        }),
      });
    }
    const si = Math.max(0, def.cols.findIndex(([k]) => k === def.sort));
    for (const t of teams) {
      const rows = byTeam.get(t.team).sort((a, b) => b.cells[si].v - a.cells[si].v || (b.started - a.started) || a.player.n.localeCompare(b.player.n));
      if (rows.length) t.sections.push({ key: def.key, label: def.label, market: def.market, sort: def.sort, fold: def.fold || 0, cols: def.cols.map(([key, label, tip]) => ({ key, label, tip })), rows });
    }
  }
  return { game, teams };
}

// ---------- for next week ----------
/**
 * The team's next game still to be played after `afterIso`: { id, opp, home, date } or null.
 * From the slate; when the slate has none (the NFL slate is the week that just ended until ESPN
 * turns it over), from the schedule past it, marked `upcoming: true`.
 */
export function nextOpponent(live, team, afterIso) {
  const after = Date.parse(afterIso);
  const g = (live?.slate || []).filter((x) => (x.home === team || x.away === team) && x.state !== 'post' && Date.parse(x.date) > after && !/postpon|cancel/i.test(x.statusName || ''))
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (g) return { id: g.id, opp: g.home === team ? g.away : g.home, home: g.home === team, date: g.date };
  const u = upcomingGameFor(live, team, after);
  return u ? { id: u.id, opp: u.home === team ? u.away : u.home, home: u.home === team, date: u.date, upcoming: true } : null;
}

// Usage first, then production: the stats a prop is posted on, one stat per market.
const STANDOUT_MARKETS = { nfl: ['passAtt', 'passYds', 'rushAtt', 'rushYds', 'targets', 'rec', 'recYds'], nba: ['min', 'pts', 'reb', 'ast', 'fg3m'], mlb: ['h', 'tb', 'pk', 'pouts'] };
const valuesOf = (h, p, market) => { const idx = h.groups[p.group].idx; return p.g.map((r) => [r[0], marketValue(market, idx, r.slice(3))]).filter((x) => x[1] !== null && x[1] !== undefined); };

/**
 * Who was furthest from his own season average in this game, in stats that props are posted on.
 * { up: [...], down: [...] }, each at most `n`, one stat per player:
 * { player, team, marketKey, label, value, avg, games, diff, low }
 * `avg` is his average over every game this season, this one included. `low`: a low-usage game.
 * Needs `minGames` games, and an average that reaches the market's own floor (markets.js `min`).
 */
export function standouts(h, gi, { n = 3, minGames = 5 } = {}) {
  const game = h.games[gi], best = { up: [], down: [] };
  if (!game) return best;
  const keys = STANDOUT_MARKETS[h.league] || [];
  for (const p of everyone(h)) {
    const row = rowAt(p, gi);
    if (!row) continue;
    const fits = statsFor(h.league, p);
    let top = null;
    for (const key of keys) {
      const m = h.marketByKey[key];
      if (!m || m.group !== p.group || (fits && !m.sum.every((k) => fits.has(k)))) continue;
      if (h.league === 'mlb' && p.group === 'pit' && row[2] !== 1) continue; // starters only
      const vals = valuesOf(h, p, m);
      if (vals.length < minGames) continue;
      const all = vals.map((x) => x[1]), avg = mean(all), value = vals.find((x) => x[0] === gi)?.[1];
      if (value === undefined || avg < m.min) continue;
      const sd = Math.sqrt(mean(all.map((v) => (v - avg) ** 2)));
      const z = (value - avg) / Math.max(sd, avg * 0.2, 0.5);
      if (!top || Math.abs(z) > Math.abs(top.z)) top = { player: p, team: teamOf(game, row), marketKey: key, label: m.label, value, avg: r1(avg), games: vals.length, diff: r1(value - avg), z };
    }
    if (!top || Math.abs(top.z) < 0.75) continue;
    top.low = lowUsageGames(h, p).has(gi);
    (top.z > 0 ? best.up : best.down).push(top);
  }
  const tidy = (list) => list.sort((a, b) => Math.abs(b.z) - Math.abs(a.z) || a.player.n.localeCompare(b.player.n)).slice(0, n).map(({ z, ...x }) => x);
  return { up: tidy(best.up), down: tidy(best.down) };
}

// The stat that says most about each position, the one the Defense vs Position page leads with.
const DVP_STATS = { nfl: [['QB', 'passYds'], ['RB', 'rushYds'], ['WR', 'recYds'], ['TE', 'recYds']], nba: [['G', 'pts'], ['G', 'ast'], ['F', 'pts'], ['C', 'pts'], ['C', 'reb']], mlb: [['BAT', 'h']] };

/**
 * What each defense allowed to a position in this game, next to its season number.
 * The game figure is the total of every opposing player at the position, the same sum the
 * season table averages. Rank 1 allows the least.
 * [{ team, opp, rows: [{ bucket, bucketLabel, marketKey, label, allowed, season, rank, teams, diff }] }]
 * Rows without a season figure are left out; a team with no rows is left out.
 */
export function defenseVsPosition(h, gi) {
  const game = h.games[gi];
  if (!game) return [];
  const out = [];
  for (const team of [game.a, game.h]) {
    const opp = team === game.h ? game.a : game.h, rows = [];
    for (const [bucket, key] of DVP_STATS[h.league] || []) {
      const m = h.marketByKey[key], season = h.dvp?.[team]?.b?.[bucket]?.[key];
      if (!m || !season || !h.players[m.group]) continue;
      const idx = h.groups[m.group].idx;
      let allowed = 0, seen = 0;
      for (const p of h.players[m.group].values()) {
        const row = rowAt(p, gi);
        if (!row || teamOf(game, row) !== opp || bucketOf(h.league, p.group, p.p, row[2] === 1) !== bucket) continue;
        const v = marketValue(m, idx, row.slice(3));
        if (v === null || v === undefined) continue;
        allowed += v; seen++;
      }
      if (!seen) continue;
      rows.push({ bucket, bucketLabel: h.cfg.dvp.bucketLabels[bucket], marketKey: key, label: m.label, allowed: r1(allowed), season: season[0], rank: season[1], teams: h.dvpTeams, diff: r1(allowed - season[0]) });
    }
    if (rows.length) out.push({ team, opp, rows });
  }
  return out;
}

const BODY_PART = /\(([^)\d]{2,30})\)/;
const SERIOUS = /out|reserve|suspen|doubt|question|day-to-day|injured list|\d+-day/i;
/** His usual workload with this team before a game: minutes (NBA), or passes + carries + targets, or tackles (NFL). */
function loadBefore(h, p, team, gi) {
  const idx = h.groups[p.group].idx;
  const rows = p.g.filter((r) => r[0] < gi && teamOf(h.games[r[0]], r) === team);
  if (rows.length < 4) return null;
  const avg = (k) => mean(rows.map((r) => r[3 + idx[k]] || 0));
  if (h.league === 'nba') return { n: rows.length, load: avg('min'), regular: avg('min') >= 18 };
  if (h.league === 'nfl') { const off = avg('passAtt') + avg('rushAtt') + avg('targets'), def = avg('tackles'); return { n: rows.length, load: Math.max(off, def), regular: off >= 4 || def >= 4 }; }
  return null;
}

/**
 * Who was missing or limited, per team, among players with a regular role (4+ games with the
 * team before this one). Only players still on that team are listed.
 * [{ team, out: [{ player, missed, status, part }], limited: [{ player, text }], listed: [{ player, status, part }] }]
 *  out      regulars who did not play; `missed` = games in a row missed up to this one;
 *           `status` = what the injury report says now, when it lists him;
 *  limited  played well under his usual role (an NFL low-usage game; NBA minutes 8+ under his average);
 *  listed   played here and is on the injury report now.
 */
export function availability(h, live, gi, { cap = 4 } = {}) {
  const game = h.games[gi];
  if (!game || !['nfl', 'nba'].includes(h.league)) return [];
  const out = [];
  for (const team of [game.a, game.h]) {
    const teamGames = []; for (let i = 0; i <= gi; i++) if (h.games[i].h === team || h.games[i].a === team) teamGames.push(i);
    const block = { team, out: [], limited: [], listed: [] };
    for (const p of everyone(h)) {
      if (p.t !== team) continue;
      const use = loadBefore(h, p, team, gi);
      if (!use || !use.regular) continue;
      const inj = live?.injuryById?.get(p.id) || null, status = inj && SERIOUS.test(inj.status || '') ? inj.status : null;
      const part = inj ? (String(inj.note || '').match(BODY_PART) || [])[1] || null : null;
      const state = participationOf(h, p, gi);
      if (state === 'dnp') {
        let missed = 0;
        for (let i = teamGames.length - 1; i >= 0 && participationOf(h, p, teamGames[i]) === 'dnp'; i--) missed++;
        block.out.push({ player: p, missed, status, part, load: use.load });
      } else if (state === 'line' || state === 'zero') {
        const low = lowUsageGames(h, p).get(gi);
        if (low) block.limited.push({ player: p, text: low.replace(/^Low-usage game:\s*/, ''), load: use.load });
        else if (h.league === 'nba') {
          const idx = h.groups[p.group].idx, min = rowAt(p, gi)[3 + idx.min] || 0;
          if (use.load - min >= 8) block.limited.push({ player: p, text: `${min} minutes; he averaged ${use.load.toFixed(1)} before this game.`, load: use.load });
        }
        if (status) block.listed.push({ player: p, status, part, load: use.load });
      }
    }
    for (const k of ['out', 'limited', 'listed']) block[k] = block[k].sort((a, b) => b.load - a.load).slice(0, cap).map(({ load, ...x }) => x);
    if (block.out.length || block.limited.length || block.listed.length) out.push(block);
  }
  return out;
}

/** Everything the recap page shows under "For Next Week", each block empty when its data is missing. */
export function nextWeek(h, live, gi) {
  const game = h.games[gi];
  if (!game) return { next: [], standouts: { up: [], down: [] }, defense: [], availability: [] };
  const next = [game.a, game.h].map((team) => ({ team, ...(nextOpponent(live, team, game.d) || { opp: null }) })).filter((x) => x.opp);
  return { next, standouts: standouts(h, gi), defense: defenseVsPosition(h, gi), availability: availability(h, live, gi) };
}
