// Turns normalized games into the files the dashboard reads.
import { LEAGUES, marketValue, statIndexOf } from '../../site/lib/markets.js';

export function bucketOf(league, row, pos) {
  if (league === 'nba') { const c = (pos || '').slice(-1); return 'GFC'.includes(c) && c ? c : null; }
  if (league === 'nfl') { const p = pos === 'FB' ? 'RB' : pos; return ['QB', 'RB', 'WR', 'TE'].includes(p) ? p : null; }
  if (league === 'mlb') return row.g === 'bat' ? 'BAT' : row.st ? 'SP' : null;
  return null;
}

/** Competition ranking: 1 = allows the least. Ties share a rank. */
export function rankAscending(entries) {
  const sorted = [...entries].sort((a, b) => a[1] - b[1]);
  const ranks = {};
  sorted.forEach(([key, v], i) => { ranks[key] = i > 0 && v === sorted[i - 1][1] ? ranks[sorted[i - 1][0]] : i + 1; });
  return ranks;
}

export function buildHistory(leagueKey, { season, teams, games, positions = null }) {
  const cfg = LEAGUES[leagueKey];
  const idx = Object.fromEntries(Object.entries(cfg.groups).map(([g, def]) => [g, statIndexOf(def)]));
  const players = new Map();
  const teamGames = {};
  const allowed = {}; // defense -> bucket -> market -> total
  const posOf = (row) => (positions ? positions[row.id] ?? row.pos : row.pos);

  const outGames = games.map((g, gi) => {
    for (const t of [g.home, g.away]) teamGames[t] = (teamGames[t] || 0) + 1;
    for (const row of g.rows) {
      const def = cfg.groups[row.g];
      if (!def) continue;
      const key = `${row.g}:${row.id}`;
      let p = players.get(key);
      if (!p) { p = { id: row.id, n: row.name, t: row.team, p: null, g: [], pc: {} }; players.set(key, p); }
      const statRow = def.stats.map((k) => row.s[k] ?? 0);
      p.g.push([gi, row.side, row.st, ...statRow]);
      p.n = row.name; p.t = row.team; p.p = posOf(row) ?? p.p; // most recent game wins
      if (row.pos) p.pc[row.pos] = (p.pc[row.pos] || 0) + 1;
      const bucket = bucketOf(leagueKey, row, posOf(row));
      if (!bucket) continue;
      const defense = row.side === 1 ? g.away : g.home;
      const slot = ((allowed[defense] ||= {})[bucket] ||= {});
      for (const m of cfg.markets) {
        if (m.group !== row.g) continue;
        slot[m.key] = (slot[m.key] || 0) + (marketValue(m, idx[row.g], statRow) ?? 0);
      }
    }
    return { id: g.id, d: g.date, t: g.type, h: g.home, a: g.away, hs: g.hs, as: g.as };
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
    groups[key.split(':')[0]].players.push(p);
  }
  for (const g of Object.values(groups)) g.players.sort((a, b) => a.n.localeCompare(b.n));

  return {
    league: leagueKey, season: season.label, state: season.state, generatedAt: new Date().toISOString(),
    teams, games: outGames, groups, dvp, dvpTeams: abbrs.length,
  };
}
