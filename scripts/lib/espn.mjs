// ESPN public site API adapter (NBA + NFL): schedule, box scores, odds, injuries.
import { join } from 'node:path';
import { getJson, pool, readJson, writeJson, etDate, parseAmerican, parseLine } from './http.mjs';

const BASE = 'https://site.api.espn.com/apis/site/v2/sports';
const PATHS = { nba: 'basketball/nba', nfl: 'football/nfl', mlb: 'baseball/mlb' };
// Season types that count: 2 regular season, 3 postseason, 5 play-in.
const COUNTED_TYPES = new Set([2, 3, 5]);
const DAY = 86400000;
const CORE = 'https://sports.core.api.espn.com/v2/sports';

const url = (league, path) => `${BASE}/${PATHS[league]}/${path}`;
const num = (v) => { const n = Number(v); return v === '' || v === null || v === undefined || !Number.isFinite(n) ? 0 : n; };
const pair = (v, sep) => { const [a, b] = String(v ?? '').split(sep); return [num(a), num(b)]; };

export async function fetchTeams(league) {
  const d = await getJson(url(league, 'teams?limit=100'));
  const teams = {};
  for (const { team: t } of d.sports[0].leagues[0].teams) {
    teams[t.abbreviation] = { id: String(t.id), abbr: t.abbreviation, name: t.displayName, short: t.shortDisplayName || t.name, color: t.color || null, logo: t.logos?.[0]?.href || null };
  }
  if (Object.keys(teams).length < 28) throw new Error(`${league}: team list has ${Object.keys(teams).length} teams (expected 30+)`);
  return teams;
}

function normalizeOdds(o) {
  if (!o) return null;
  const c = (x) => x?.close ?? x?.current ?? null;
  const out = {
    provider: o.provider?.displayName || o.provider?.name || null,
    details: o.details ?? null,
    spread: parseLine(c(o.pointSpread?.home)?.line), // home team's spread
    homeSpreadOdds: parseAmerican(c(o.pointSpread?.home)?.odds),
    awaySpreadOdds: parseAmerican(c(o.pointSpread?.away)?.odds),
    total: parseLine(c(o.total?.over)?.line) ?? (Number.isFinite(o.overUnder) ? o.overUnder : null),
    overOdds: parseAmerican(c(o.total?.over)?.odds),
    underOdds: parseAmerican(c(o.total?.under)?.odds),
    homeML: parseAmerican(c(o.moneyline?.home)?.odds),
    awayML: parseAmerican(c(o.moneyline?.away)?.odds),
    open: {
      spread: parseLine(o.pointSpread?.home?.open?.line),
      total: parseLine(o.total?.over?.open?.line),
      homeML: parseAmerican(o.moneyline?.home?.open?.odds),
      awayML: parseAmerican(o.moneyline?.away?.open?.odds),
    },
  };
  // Older payload shape: only `spread` relative to the favourite in `details`.
  if (out.spread === null && Number.isFinite(o.spread) && o.homeTeamOdds && o.awayTeamOdds) {
    const abs = Math.abs(o.spread);
    out.spread = o.homeTeamOdds.favorite ? -abs : o.awayTeamOdds.favorite ? abs : null;
  }
  const hasAny = [out.spread, out.total, out.homeML, out.awayML].some((v) => v !== null);
  return hasAny ? out : null;
}

/** Scoreboard event -> compact game descriptor. Returns null for exhibitions. */
export function normalizeEvent(ev, teams) {
  const comp = ev.competitions?.[0];
  if (!comp) return null;
  const home = comp.competitors.find((c) => c.homeAway === 'home');
  const away = comp.competitors.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;
  const h = home.team.abbreviation, a = away.team.abbreviation;
  // All-Star / Pro Bowl teams are not real franchises.
  if (teams && (!teams[h] || !teams[a] || teams[h].id !== String(home.team.id) || teams[a].id !== String(away.team.id))) return null;
  // The NBA Cup final is tagged regular season but does not count in standings or stats.
  if (comp.type?.abbreviation === 'CC' || /cup championship/i.test(comp.notes?.[0]?.headline || '')) return null;
  const st = ev.status?.type || comp.status?.type || {};
  const rec = (c) => c.records?.find((r) => r.type === 'total')?.summary ?? null;
  return {
    id: String(ev.id),
    date: ev.date,
    type: Number(ev.season?.type ?? 0),
    week: ev.week?.number ?? null,
    state: st.state || 'pre', // pre | in | post
    final: st.completed === true && /^STATUS_FINAL/.test(st.name || ''),
    status: st.shortDetail || st.detail || st.description || '',
    statusName: st.name || '',
    home: h, away: a,
    hs: home.score !== undefined && home.score !== '' ? num(home.score?.value ?? home.score) : null,
    as: away.score !== undefined && away.score !== '' ? num(away.score?.value ?? away.score) : null,
    homeRecord: rec(home), awayRecord: rec(away),
    venue: comp.venue?.fullName || null,
    indoor: comp.venue?.indoor ?? null,
    weather: ev.weather ? { text: ev.weather.displayValue || null, temp: ev.weather.temperature ?? ev.weather.highTemperature ?? null } : null,
    tv: comp.broadcasts?.flatMap((b) => b.names || []).join(', ') || null,
    odds: normalizeOdds(comp.odds?.[0]),
    note: comp.notes?.[0]?.headline || null,
  };
}

/**
 * The season ESPN currently points at, or (with yearsBack) an earlier one.
 * The caller falls back a year when the current one has no finished games yet
 * (preseason), so nothing here depends on ESPN's season-type flag.
 */
export async function resolveSeason(league, yearsBack = 0) {
  const cur = await getJson(url(league, 'scoreboard'));
  let lg = cur.leagues[0];
  const year = lg.season.year - yearsBack;
  if (yearsBack) {
    const probe = league === 'nfl' ? `scoreboard?dates=${year}&seasontype=2&week=1` : `scoreboard?dates=${year}0115`;
    lg = (await getJson(url(league, probe))).leagues[0];
    if (lg.season.year !== year) throw new Error(`${league}: asked for season ${year}, ESPN answered ${lg.season.year}`);
  }
  const label = league === 'nba' ? `${year - 1}-${String(year).slice(2)}` : String(year);
  return { year, label, state: 'in-season', calendar: lg.calendar, calendarType: lg.calendarType, currentScoreboard: cur };
}

/** Every counted game of the season up to now. Past days/weeks are cached. */
export async function listSeasonGames(league, season, teams, cacheDir) {
  const idxPath = join(cacheDir, league, String(season.year), 'schedule-v2.json');
  const idx = (await readJson(idxPath)) || {};
  const now = Date.now();
  const units = []; // { key, query, endsAt }
  if (season.calendarType === 'day') {
    for (const iso of season.calendar) {
      const key = iso.slice(0, 10).replace(/-/g, '');
      if (key > etDate().replace(/-/g, '')) continue;
      units.push({ key, query: `scoreboard?dates=${key}&limit=200`, endsAt: Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) + 2 * DAY });
    }
  } else {
    for (const block of season.calendar) {
      const t = Number(block.value);
      if (!COUNTED_TYPES.has(t)) continue;
      for (const e of block.entries || []) {
        if (Date.parse(e.startDate) > now) continue;
        units.push({ key: `${t}-${e.value}`, query: `scoreboard?dates=${season.year}&seasontype=${t}&week=${e.value}&limit=200`, endsAt: Date.parse(e.endDate) + DAY });
      }
    }
  }
  const stale = units.filter((u) => !idx[u.key]?.complete);
  await pool(stale, 6, async (u) => {
    const d = await getJson(url(league, u.query));
    const events = (d.events || []).map((ev) => normalizeEvent(ev, teams)).filter((g) => g && COUNTED_TYPES.has(g.type));
    // A unit is settled once its window has passed and nothing is still pending.
    // An empty answer is never trusted as final: a transient blank response must not erase a day.
    const complete = now > u.endsAt && (d.events || []).length > 0 && events.every((g) => g.state === 'post');
    idx[u.key] = { complete, events: events.map(({ odds, ...g }) => g) };
  });
  if (stale.length) await writeJson(idxPath, idx);
  const seen = new Map();
  for (const u of units) for (const g of idx[u.key]?.events || []) if (g.final) seen.set(g.id, g);
  return [...seen.values()].sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));
}

// ---- box scores -----------------------------------------------------------

function nbaRows(box, sideOf) {
  const rows = [];
  for (const tp of box.players || []) {
    const team = tp.team.abbreviation;
    const st = tp.statistics?.[0];
    if (!st) continue;
    const k = Object.fromEntries(st.keys.map((key, i) => [key, i]));
    for (const a of st.athletes || []) {
      if (a.didNotPlay || !a.stats?.length) continue;
      const g = (key) => a.stats[k[key]];
      const min = num(g('minutes'));
      // Unused bench players arrive as all zeros; a few seconds of real play can round to 0 minutes.
      if (min <= 0 && !a.stats.some((v) => /[1-9]/.test(String(v)))) continue;
      const [fgm, fga] = pair(g('fieldGoalsMade-fieldGoalsAttempted'), '-');
      const [fg3m, fg3a] = pair(g('threePointFieldGoalsMade-threePointFieldGoalsAttempted'), '-');
      const [ftm, fta] = pair(g('freeThrowsMade-freeThrowsAttempted'), '-');
      rows.push({
        g: 'all', id: String(a.athlete.id), name: a.athlete.displayName, team, side: sideOf[team],
        pos: a.athlete.position?.abbreviation || null, st: a.starter ? 1 : 0,
        s: { min, pts: num(g('points')), reb: num(g('rebounds')), ast: num(g('assists')), fg3m, stl: num(g('steals')), blk: num(g('blocks')), tov: num(g('turnovers')), fgm, fga, fg3a, ftm, fta, oreb: num(g('offensiveRebounds')), dreb: num(g('defensiveRebounds')), pf: num(g('fouls')) },
      });
    }
  }
  return rows;
}

const NFL_MAP = {
  passing: { 'completions/passingAttempts': ['passCmp', 'passAtt', '/'], passingYards: 'passYds', passingTouchdowns: 'passTD', interceptions: 'passInt' },
  rushing: { rushingAttempts: 'rushAtt', rushingYards: 'rushYds', rushingTouchdowns: 'rushTD', longRushing: 'rushLong' },
  receiving: { receptions: 'rec', receivingYards: 'recYds', receivingTouchdowns: 'recTD', longReception: 'recLong', receivingTargets: 'targets' },
  defensive: { totalTackles: 'tackles', soloTackles: 'soloTackles', sacks: 'sacks' },
  interceptions: { interceptions: 'defInt' },
  kicking: { 'fieldGoalsMade/fieldGoalAttempts': ['fgm', 'fga', '/'], 'extraPointsMade/extraPointAttempts': ['xpm', null, '/'], totalKickingPoints: 'kickPts' },
  fumbles: { fumblesLost: 'fumLost' },
};

function nflRows(box, sideOf, statKeys) {
  const byId = new Map();
  for (const tp of box.players || []) {
    const team = tp.team.abbreviation;
    for (const cat of tp.statistics || []) {
      const map = NFL_MAP[cat.name];
      if (!map) continue;
      for (const a of cat.athletes || []) {
        const id = String(a.athlete.id);
        let row = byId.get(id);
        if (!row) {
          row = { g: 'all', id, name: a.athlete.displayName, team, side: sideOf[team], pos: null, st: 0, s: Object.fromEntries(statKeys.map((key) => [key, 0])) };
          byId.set(id, row);
        }
        cat.keys.forEach((key, i) => {
          const target = map[key];
          if (!target) return;
          if (Array.isArray(target)) {
            const [x, y] = pair(a.stats[i], target[2]);
            row.s[target[0]] = x;
            if (target[1]) row.s[target[1]] = y;
          } else row.s[target] = num(a.stats[i]);
        });
      }
    }
  }
  return [...byId.values()];
}

/**
 * Who took the field (NFL). The box score lists only players who recorded a stat, so a
 * missing line can mean "inactive" or "played and did nothing". ESPN's game roster says
 * which: `didNotPlay` is set for inactives and for players who dressed but never entered.
 * Returns { zero: [ids who played without a stat line], dnp: [ids who did not play] },
 * or null when the roster could not be read (the grader then says so instead of guessing).
 */
export async function fetchParticipation(league, gameId, competitors, rowIds) {
  if (league !== 'nfl' || !competitors?.length) return null;
  try {
    const zero = [], dnp = [];
    for (const c of competitors) {
      const r = await getJson(`${CORE}/football/leagues/nfl/events/${gameId}/competitions/${gameId}/competitors/${c.team.id}/roster?limit=200`, { retries: 2 });
      if (!Array.isArray(r.entries) || r.entries.length < 30) return null; // not a full game roster
      if (!r.entries.some((e) => typeof e.didNotPlay === 'boolean')) return null; // field gone: do not guess
      for (const e of r.entries) {
        const id = String(e.playerId ?? '');
        if (!id) continue;
        if (e.didNotPlay === true) dnp.push(id);
        else if (e.didNotPlay === false && !rowIds.has(id)) zero.push(id);
      }
    }
    return { zero, dnp };
  } catch { return null; }
}

export async function fetchGame(league, game, statKeys) {
  const d = await getJson(url(league, `summary?event=${game.id}`));
  const comp = d.header?.competitions?.[0];
  const sideOf = {};
  for (const c of comp?.competitors || []) sideOf[c.team.abbreviation] = c.homeAway === 'home' ? 1 : 0;
  const rows = league === 'nba' ? nbaRows(d.boxscore || {}, sideOf) : nflRows(d.boxscore || {}, sideOf, statKeys);
  const score = (ha) => { const c = comp?.competitors.find((x) => x.homeAway === ha); return c ? num(c.score) : null; };
  const part = rows.length ? await fetchParticipation(league, game.id, comp?.competitors, new Set(rows.map((r) => r.id))) : null;
  return { id: game.id, date: game.date, type: game.type, week: game.week, home: game.home, away: game.away, hs: score('home') ?? game.hs, as: score('away') ?? game.as, rows, part, fetchedAt: Date.now() };
}

// ---- slate, rosters, injuries --------------------------------------------

export async function fetchSlate(league, season, teams) {
  const out = new Map();
  const add = (d) => { for (const ev of d.events || []) { const g = normalizeEvent(ev, teams); if (g) out.set(g.id, g); } };
  if (league === 'nfl') add(season.currentScoreboard);
  else {
    const days = [-1, 0, 1, 2].map((o) => etDate(new Date(), o).replace(/-/g, ''));
    const boards = await pool(days, 4, (day) => getJson(url(league, `scoreboard?dates=${day}&limit=200`)));
    boards.forEach(add);
  }
  return [...out.values()].sort((x, y) => x.date.localeCompare(y.date));
}

/**
 * Current rosters: athleteId -> position and athleteId -> team.
 * Players who are on no roster (released, retired) keep their last known
 * position, looked up once from ESPN's athlete record so that their stats
 * still count in defense-vs-position.
 */
export async function fetchRosters(league, teams, cacheDir, playedIds = [], maxAgeMs = 6 * 3600 * 1000) {
  const path = join(cacheDir, league, 'rosters-v2.json');
  let c = (await readJson(path)) || { at: 0, pos: {}, team: {}, looked: {} };
  if (Date.now() - c.at >= maxAgeMs) {
    try {
      const team = {}, pos = { ...c.pos }, status = {};
      await pool(Object.values(teams), 6, async (t) => {
        const d = await getJson(url(league, `teams/${t.id}/roster`));
        const list = Array.isArray(d.athletes) && d.athletes[0]?.items ? d.athletes.flatMap((g) => g.items) : d.athletes || [];
        for (const a of list) {
          if (!a?.id) continue;
          team[String(a.id)] = t.abbr;
          if (a.position?.abbreviation) pos[String(a.id)] = a.position.abbreviation;
          // Anything but plainly active (practice squad, injured reserve, suspended...) is worth showing.
          const st = a.status?.name || a.status?.type || '';
          if (st && !/^active$/i.test(st)) status[String(a.id)] = st;
        }
      });
      // An empty answer is a broken feed, not thirty empty teams: keep what we had.
      if (Object.keys(team).length < Object.keys(teams).length * 5) throw new Error('rosters came back nearly empty');
      c = { at: Date.now(), pos, team, status, looked: c.looked || {} };
    } catch (err) {
      if (!c.at) throw err; // nothing cached to fall back on
      console.log(`  ! ${league} rosters: ${err.message} (using the copy from ${new Date(c.at).toISOString()})`);
    }
  }
  const core = { nba: 'basketball/leagues/nba', nfl: 'football/leagues/nfl' }[league];
  const missing = playedIds.filter((id) => !c.pos[id] && !c.looked[id]);
  await pool(missing, 6, async (id) => {
    try {
      const a = await getJson(`https://sports.core.api.espn.com/v2/sports/${core}/athletes/${id}`, { retries: 1 });
      if (a.position?.abbreviation) c.pos[id] = a.position.abbreviation;
      c.looked[id] = 1;
    } catch (err) { if (err.status === 404) c.looked[id] = 1; }
  });
  await writeJson(path, c);
  return { pos: c.pos, team: c.team, status: c.status || {}, at: c.at };
}

export async function fetchInjuries(league) {
  const d = await getJson(url(league, 'injuries'));
  const out = [];
  for (const t of d.injuries || []) {
    for (const i of t.injuries || []) {
      const status = i.status || i.type?.description || '';
      if (!status || /^active$/i.test(status)) continue;
      const href = i.athlete?.links?.find((l) => /\/id\/\d+/.test(l.href || ''))?.href || '';
      out.push({
        id: href.match(/\/id\/(\d+)/)?.[1] || null,
        name: i.athlete?.displayName || '',
        team: i.athlete?.team?.abbreviation || null,
        teamName: t.displayName,
        pos: i.athlete?.position?.abbreviation || null,
        status, date: i.date || null,
        note: i.shortComment || '',
      });
    }
  }
  return out;
}

/** ESPN game odds for any league on given ET days, keyed for name matching. */
export async function fetchOddsByTeamNames(league, days) {
  const boards = await pool(days, 4, (day) => getJson(url(league, `scoreboard?dates=${day.replace(/-/g, '')}&limit=200`)).catch(() => ({ events: [] })));
  const out = [];
  for (const d of boards) for (const ev of d.events || []) {
    const comp = ev.competitions?.[0];
    const home = comp?.competitors.find((c) => c.homeAway === 'home'), away = comp?.competitors.find((c) => c.homeAway === 'away');
    const odds = normalizeOdds(comp?.odds?.[0]);
    if (home && away && odds) out.push({ date: ev.date, home: home.team.displayName, away: away.team.displayName, odds });
  }
  return out;
}
