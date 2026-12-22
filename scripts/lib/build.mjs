// Turns normalized games into the files the dashboard reads.
import { LEAGUES, marketValue, statIndexOf, bucketOf } from '../../site/lib/markets.js';

/** Competition ranking: 1 = allows the least. Ties share a rank. */
export function rankAscending(entries) {
  const sorted = [...entries].sort((a, b) => a[1] - b[1]);
  const ranks = {};
  sorted.forEach(([key, v], i) => { ranks[key] = i > 0 && v === sorted[i - 1][1] ? ranks[sorted[i - 1][0]] : i + 1; });
  return ranks;
}

/** Participation lists are kept on games this recent (the track record keeps rows 14 days). */
export const PART_DAYS = 21;

/** A usable participation record (same test as espn.mjs partOk; repeated so this file stays pure). */
const partOk = (part) => Boolean(part && part.v === 2 && part.teams && Object.keys(part.teams).length === 2);

/** Two positive whole numbers, [home, away]. */
const pairOk = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0);

/**
 * Participation (NFL). A box score lists only players who recorded a stat, so a game log built
 * from box scores alone leaves out every game in which a player took the field and did nothing,
 * and his hit rates are then counted over his good games only. With the game roster:
 *   1. played, with a stat line        -> his box-score row;
 *   2. confirmed played, no stat line  -> an explicit all-zero row (only for players who have at
 *                                         least one real row this season: nobody else has a log);
 *   3. confirmed did not play          -> no row;
 *   4. unknown (roster unavailable, contradictory flags, or a quarterback the roster says
 *      played but who has no line)     -> no row, and the game is listed in the player's `u`
 *                                         so it can be counted and shown, never guessed;
 *   5. missing data (no box score)     -> the game is not in `games`; it is listed in
 *                                         `participation.missing`.
 * Games carry `rc: 1` when their roster was read. NBA and MLB box scores state did-not-play
 * themselves, so every game there is confirmed and rows are used as they come.
 */
export function buildHistory(leagueKey, { season, teams, games, positions = null, currentTeams = null, rosterStatus = null, missing = [], now = Date.now() }) {
  const cfg = LEAGUES[leagueKey];
  const idx = Object.fromEntries(Object.entries(cfg.groups).map(([g, def]) => [g, statIndexOf(def)]));
  const players = new Map();
  const teamGames = {};
  const allowed = {}; // defense -> bucket -> market -> total
  const posOf = (row) => (positions ? positions[row.id] ?? row.pos : row.pos);

  const nfl = leagueKey === 'nfl';
  const zeroStats = nfl ? Object.fromEntries(cfg.groups.all.stats.map((k) => [k, 0])) : null;
  const nameOf = new Map();
  if (nfl) for (const g of games) for (const r of g.rows) nameOf.set(r.id, r.name);
  let zeroRows = 0;
  const unknownGames = [];
  const unknownById = {}; // player id -> game indexes where a roster was read but could not settle him

  const outGames = games.map((g, gi) => {
    for (const t of [g.home, g.away]) teamGames[t] = (teamGames[t] || 0) + 1;
    let rows = g.rows;
    const part = nfl && partOk(g.part) ? g.part : null;
    if (nfl && !part) unknownGames.push(gi);
    const inBox = nfl ? new Set(g.rows.map((r) => r.id)) : null;
    const quiet = new Set(part ? Object.values(part.teams).flatMap((t) => t.u || []) : []); // unknown in this game
    if (part) {
      const started = new Set(Object.values(part.teams).flatMap((t) => t.s || []));
      rows = g.rows.map((r) => (started.has(r.id) ? { ...r, st: 1 } : r));
      for (const [abbr, t] of Object.entries(part.teams)) {
        const side = abbr === g.home ? 1 : abbr === g.away ? 0 : null;
        if (side === null) continue;
        for (const id of t.p || []) {
          if (inBox.has(id)) continue;
          // Quarterbacks: the roster flags most dressed backups as having played (measured on 2026:
          // 16 of 20 such quarterbacks show more "played" games than ESPN's own season count).
          // A quarterback with no pass and no run is therefore unknown, never a confirmed zero.
          if ((positions?.[id] ?? null) === 'QB') { quiet.add(id); continue; }
          if (!nameOf.has(id)) continue;
          rows.push({ g: 'all', id, name: nameOf.get(id), team: abbr, side, pos: null, st: started.has(id) ? 1 : 0, s: zeroStats, zero: true });
          zeroRows++;
        }
      }
    }
    for (const row of rows) {
      const def = cfg.groups[row.g];
      if (!def) continue;
      const key = `${row.g}:${row.id}`;
      let p = players.get(key);
      if (!p) { p = { id: row.id, n: row.name, t: row.team, p: null, g: [], pc: {} }; players.set(key, p); }
      const statRow = def.stats.map((k) => row.s[k] ?? 0);
      p.g.push([gi, row.side, row.st, ...statRow]);
      p.n = row.name; p.t = row.team; p.p = posOf(row) ?? p.p; // most recent game wins
      if (row.zero) continue; // nothing was allowed to him: the defense tables need no entry
      if (row.pos) p.pc[row.pos] = (p.pc[row.pos] || 0) + 1;
      const bucket = bucketOf(leagueKey, row.g, posOf(row), row.st);
      if (!bucket) continue;
      const defense = row.side === 1 ? g.away : g.home;
      const slot = ((allowed[defense] ||= {})[bucket] ||= {});
      for (const m of cfg.markets) {
        if (m.group !== row.g) continue;
        slot[m.key] = (slot[m.key] || 0) + (marketValue(m, idx[row.g], statRow) ?? 0);
      }
    }
    const out = { id: g.id, d: g.date, t: g.type, h: g.home, a: g.away, hs: g.hs, as: g.as };
    // NFL team totals, [home, away]: time of possession in seconds (tp) and offensive plays (pl). Left out when unknown.
    if (nfl && pairOk(g.tp)) out.tp = [g.tp[0], g.tp[1]];
    if (nfl && pairOk(g.pl)) out.pl = [g.pl[0], g.pl[1]];
    // Recent games carry who played without a stat line (np.z) and who did not play (np.x),
    // so the track record can grade a missing box-score line honestly. Older games do not need it.
    if (part) {
      out.rc = 1;
      const all = (k) => Object.values(part.teams).flatMap((t) => t[k] || []);
      // Roster entries with contradictory flags: unknown for good, whatever the game's age.
      if (quiet.size) { out.pu = [...quiet]; for (const id of quiet) if (nameOf.has(id)) (unknownById[id] ||= []).push(gi); }
      if (now - Date.parse(g.date) < PART_DAYS * 86400000) out.np = { z: all('p').filter((id) => !inBox.has(id) && !quiet.has(id)), x: all('x') };
    }
    return out;
  });

  // Defense vs position: per-game average allowed, ranked across the league.
  const dvp = {};
  const abbrs = Object.keys(teams).filter((t) => teamGames[t]);
  for (const t of abbrs) dvp[t] = { gp: teamGames[t], b: {} };
  for (const bucket of cfg.dvp.buckets) {
    for (const m of cfg.markets) {
      const entries = [];
      for (const t of abbrs) {
        const total = allowed[t]?.[bucket]?.[m.key];
        if (total === undefined) continue;
        entries.push([t, total / teamGames[t]]);
      }
      if (entries.length < 2) continue;
      const ranks = rankAscending(entries);
      for (const [t, avg] of entries) (dvp[t].b[bucket] ||= {})[m.key] = [Math.round(avg * 100) / 100, ranks[t]];
    }
  }

  const groups = {};
  for (const [g, def] of Object.entries(cfg.groups)) groups[g] = { stats: def.stats, players: [] };
  for (const [key, p] of players) {
    if (leagueKey === 'mlb') {
      // Baseball: a player's position is where he plays most, not where he
      // happened to appear last (a pinch-hit appearance is not a position).
      const real = Object.entries(p.pc).filter(([k]) => !['PH', 'PR'].includes(k)).sort((a, b) => b[1] - a[1]);
      if (real.length) p.p = real[0][0];
    }
    delete p.pc;
    // Traded or signed since his last game: show him with the team he is on now.
    // The roster is fetched today, so it is newer than any game: it wins over the team of his last game.
    if (currentTeams?.[p.id] && teams[currentTeams[p.id]]) p.t = currentTeams[p.id];
    // Roster status when it is not plain "Active" (e.g. "Practice Squad"): he may not play.
    if (rosterStatus?.[p.id]) p.rs = rosterStatus[p.id];
    groups[key.split(':')[0]].players.push(p);
  }
  for (const g of Object.values(groups)) g.players.sort((a, b) => a.n.localeCompare(b.n));

  // Unknown participation: a game with no readable roster in which the player has no row. His
  // team then is taken from his nearest game (the one before, else the one after).
  let unknownPlayerGames = 0;
  if (nfl && (unknownGames.length || Object.keys(unknownById).length)) {
    for (const p of groups.all.players) {
      const u = [...(unknownById[p.id] || [])];
      for (const gi of unknownGames) {
        if (p.g.some((r) => r[0] === gi)) continue;
        const near = [...p.g].reverse().find((r) => r[0] < gi) || p.g.find((r) => r[0] > gi);
        if (!near) continue;
        const then = near[1] === 1 ? games[near[0]].home : games[near[0]].away;
        if (games[gi].home === then || games[gi].away === then) u.push(gi);
      }
      if (u.length) { p.u = u.sort((a, b) => a - b); unknownPlayerGames += u.length; }
    }
  }
  const participation = nfl ? {
    v: 2, games: games.length, confirmed: games.length - unknownGames.length, unknown: unknownGames.map((gi) => games[gi].id),
    zeroRows, unknownPlayerGames, missing,
    note: unknownGames.length || missing.length
      ? `${unknownGames.length} game(s) have no readable game roster: there, a player without a box-score line is "unknown" (kept out of hit rates, counted in each player's u list), not a zero and not a did-not-play.${missing.length ? ` ${missing.length} finished game(s) have no box score yet.` : ''}`
      : null,
  } : { v: 2, games: games.length, confirmed: games.length, unknown: [], zeroRows: 0, unknownPlayerGames: 0, missing, note: missing.length ? `${missing.length} finished game(s) have no box score yet.` : null };

  return {
    league: leagueKey, season: season.label, state: season.state, generatedAt: new Date().toISOString(),
    teams, games: outGames, groups, dvp, dvpTeams: abbrs.length, participation,
  };
}
