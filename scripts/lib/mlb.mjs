// MLB Stats API adapter (official, public): schedule, box scores, probables.
import { getJson, etDate } from './http.mjs';

const BASE = 'https://statsapi.mlb.com/api/v1';
const COUNTED = 'R,F,D,L,W'; // regular season + every postseason round
const TYPE_LABEL = { R: 'Regular Season', F: 'Wild Card', D: 'Division Series', L: 'League Championship', W: 'World Series', S: 'Spring Training', E: 'Exhibition', A: 'All-Star' };
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const isFinal = (g) => g.status?.abstractGameState === 'Final' && !/Postponed|Cancel|Suspended/i.test(g.status?.detailedState || '');

export async function fetchTeams(season) {
  const d = await getJson(`${BASE}/teams?sportId=1&season=${season}`);
  const teams = {};
  for (const t of d.teams) teams[t.abbreviation] = { id: String(t.id), abbr: t.abbreviation, name: t.name, short: t.teamName, color: null, logo: `https://www.mlbstatic.com/team-logos/${t.id}.svg` };
  return teams;
}

async function seasonSchedule(year) {
  const d = await getJson(`${BASE}/schedule?sportId=1&season=${year}&gameType=${COUNTED}&hydrate=team`, { timeoutMs: 60000 });
  return (d.dates || []).flatMap((x) => x.games);
}

export async function resolveSeason() {
  let year = Number(etDate().slice(0, 4));
  let games = await seasonSchedule(year);
  if (!games.some(isFinal)) { year -= 1; games = await seasonSchedule(year); }
  const now = Date.now();
  const finals = games.filter(isFinal);
  const lastFinal = Math.max(0, ...finals.map((g) => Date.parse(g.gameDate)));
  const upcoming = games.some((g) => !isFinal(g) && Date.parse(g.gameDate) > now - 86400000 && Date.parse(g.gameDate) < now + 7 * 86400000);
  const state = upcoming || now - lastFinal < 3 * 86400000 ? 'in-season' : 'offseason';
  return { year, label: String(year), state, games };
}

export function listSeasonGames(season) {
  const seen = new Map();
  for (const g of season.games) {
    if (!isFinal(g)) continue;
    const h = g.teams.home, a = g.teams.away;
    seen.set(String(g.gamePk), {
      id: String(g.gamePk), date: g.gameDate, type: g.gameType === 'R' ? 2 : 3,
      home: h.team.abbreviation, away: a.team.abbreviation, hs: n(h.score), as: n(a.score),
    });
  }
  return [...seen.values()].sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));
}

export async function fetchGame(game) {
  const d = await getJson(`${BASE}/game/${game.id}/boxscore`);
  const rows = [];
  for (const [ha, side] of [['away', 0], ['home', 1]]) {
    const t = d.teams[ha];
    const team = ha === 'home' ? game.home : game.away;
    for (const p of Object.values(t.players || {})) {
      const id = String(p.person.id), name = p.person.fullName;
      const b = p.stats?.batting, pi = p.stats?.pitching;
      if (b && n(b.plateAppearances) > 0) {
        const order = n(p.battingOrder);
        rows.push({ g: 'bat', id, name, team, side, pos: p.position?.abbreviation || null, st: order && order % 100 === 0 ? 1 : 0,
          s: { pa: n(b.plateAppearances), ab: n(b.atBats), h: n(b.hits), r: n(b.runs), rbi: n(b.rbi), hr: n(b.homeRuns), bb: n(b.baseOnBalls), k: n(b.strikeOuts), tb: n(b.totalBases), sb: n(b.stolenBases), b2: n(b.doubles), b3: n(b.triples), slot: order ? Math.floor(order / 100) : 0 } });
      }
      if (pi && (n(pi.battersFaced) > 0 || n(pi.outs) > 0)) {
        rows.push({ g: 'pit', id, name, team, side, pos: n(pi.gamesStarted) ? 'SP' : 'RP', st: n(pi.gamesStarted) ? 1 : 0,
          s: { outs: n(pi.outs), k: n(pi.strikeOuts), h: n(pi.hits), er: n(pi.earnedRuns), bb: n(pi.baseOnBalls), hr: n(pi.homeRuns), pitches: n(pi.numberOfPitches ?? pi.pitchesThrown), bf: n(pi.battersFaced) } });
      }
    }
  }
  return { id: game.id, date: game.date, type: game.type, home: game.home, away: game.away, hs: game.hs, as: game.as, rows, fetchedAt: Date.now() };
}

export async function fetchSlate() {
  const start = etDate(new Date(), -1), end = etDate(new Date(), 2);
  const d = await getJson(`${BASE}/schedule?sportId=1&startDate=${start}&endDate=${end}&hydrate=probablePitcher,team,linescore,broadcasts(all)`);
  let games = (d.dates || []).flatMap((x) => x.games);
  let next = null;
  if (!games.some((g) => Date.parse(g.gameDate) > Date.now() - 6 * 3600000)) {
    const far = await getJson(`${BASE}/schedule?sportId=1&startDate=${etDate()}&endDate=${etDate(new Date(), 200)}&hydrate=team`);
    const g = (far.dates || []).flatMap((x) => x.games)[0];
    if (g) next = { date: g.gameDate, label: TYPE_LABEL[g.gameType] || g.gameType, matchup: `${g.teams.away.team.name} @ ${g.teams.home.team.name}` };
  }
  const seen = new Map();
  for (const g of games) {
    const st = g.status || {};
    const state = st.abstractGameState === 'Final' ? 'post' : st.abstractGameState === 'Live' ? 'in' : 'pre';
    const ls = g.linescore;
    const status = state === 'in' && ls?.currentInningOrdinal ? `${ls.inningHalf || ''} ${ls.currentInningOrdinal}`.trim() : st.detailedState || '';
    const pp = (t) => (t.probablePitcher ? { id: String(t.probablePitcher.id), name: t.probablePitcher.fullName } : null);
    seen.set(`${g.gamePk}-${g.officialDate}`, {
      id: String(g.gamePk), date: g.gameDate, type: g.gameType === 'R' ? 2 : 'FDLW'.includes(g.gameType) ? 3 : 1,
      typeLabel: TYPE_LABEL[g.gameType] || g.gameType, week: null, state, final: isFinal(g), status, statusName: st.detailedState || '',
      home: g.teams.home.team.abbreviation, away: g.teams.away.team.abbreviation,
      homeName: g.teams.home.team.name, awayName: g.teams.away.team.name,
      hs: g.teams.home.score ?? null, as: g.teams.away.score ?? null,
      homeRecord: g.teams.home.leagueRecord ? `${g.teams.home.leagueRecord.wins}-${g.teams.home.leagueRecord.losses}` : null,
      awayRecord: g.teams.away.leagueRecord ? `${g.teams.away.leagueRecord.wins}-${g.teams.away.leagueRecord.losses}` : null,
      venue: g.venue?.name || null, tv: null, odds: null, note: g.seriesDescription && g.gameType !== 'R' ? g.seriesDescription : null,
      probables: { home: pp(g.teams.home), away: pp(g.teams.away) },
    });
  }
  return { games: [...seen.values()].sort((x, y) => x.date.localeCompare(y.date)), next };
}

/**
 * Every scheduled game that has not started, from now through `days` days ahead:
 * [{ id, date, home, away }], soonest first, same ids and abbreviations as the slate. One request.
 */
export async function fetchUpcoming(teams, { days = 10, now = Date.now(), fetchJson = getJson } = {}) {
  const d = await fetchJson(`${BASE}/schedule?sportId=1&startDate=${etDate(new Date(now))}&endDate=${etDate(new Date(now), days)}&hydrate=team`, { retries: 1 });
  const seen = new Map();
  for (const g of (d.dates || []).flatMap((x) => x.games || [])) {
    const t = Date.parse(g.gameDate), home = g.teams?.home?.team?.abbreviation, away = g.teams?.away?.team?.abbreviation;
    if (g.status?.abstractGameState !== 'Preview' || /postpon|cancel/i.test(g.status?.detailedState || '') || !'RFDLW'.includes(g.gameType)) continue;
    if (!(t > now && t <= now + days * 86400000) || !teams[home] || !teams[away]) continue;
    seen.set(String(g.gamePk), { id: String(g.gamePk), date: g.gameDate, home, away });
  }
  return [...seen.values()].sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));
}

/** playerId -> current MLB team abbreviation (trades and signings since his last game). */
export async function fetchCurrentTeams(season, teams) {
  const byId = Object.fromEntries(Object.values(teams).map((t) => [t.id, t.abbr]));
  const out = {};
  for (const yr of [season, season + 1]) {
    const d = await getJson(`${BASE}/sports/1/players?season=${yr}`, { timeoutMs: 60000 }).catch(() => null);
    for (const p of d?.people || []) { const abbr = byId[String(p.currentTeam?.id)]; if (abbr) out[String(p.id)] = abbr; }
  }
  return out;
}
