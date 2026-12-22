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

export function nbaRows(box, sideOf) {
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
      // Did-not-play is explicit in NBA box scores (didNotPlay, no stats). Checked on 80 games of 2026-27:
      // an unused bench player can also arrive as 0 minutes and all zeros (coach's decision): not a game played.
      // Minutes above 0 with nothing else is a game played (zeros count); 0 minutes with a real stat
      // (a few seconds of play rounds down) is a game played too.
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

export function nflRows(box, sideOf, statKeys) {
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

// ---- team totals (NFL): time of possession and offensive plays -------------

/** "34:17" -> 2057 seconds. Anything that is not minutes:seconds -> null. */
export function clockSeconds(v) {
  const m = /^(\d{1,3}):([0-5]\d)$/.exec(String(v ?? '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Team totals from an NFL summary's boxscore.teams[].statistics: { tp: [homeSeconds, awaySeconds],
 * pl: [homePlays, awayPlays] }. A pair is left out unless both teams have a usable figure, so a
 * half-filled box score is never stored. Pure (unit tested against a recorded summary).
 */
export function nflTeamTotals(box, sideOf = {}) {
  const tp = [null, null], pl = [null, null];
  for (const t of box?.teams || []) {
    const side = t.homeAway === 'home' ? 0 : t.homeAway === 'away' ? 1 : sideOf[t.team?.abbreviation] === 1 ? 0 : sideOf[t.team?.abbreviation] === 0 ? 1 : null;
    if (side === null) continue;
    const stat = (name) => (t.statistics || []).find((s) => s.name === name);
    const pos = stat('possessionTime');
    const secs = clockSeconds(pos?.displayValue) ?? (Number.isInteger(pos?.value) ? pos.value : null);
    if (secs > 0) tp[side] = secs;
    const plays = stat('totalOffensivePlays');
    const n = /^\d+$/.test(String(plays?.displayValue ?? '')) ? Number(plays.displayValue) : Number.isInteger(plays?.value) ? plays.value : null;
    if (n > 0) pl[side] = n;
  }
  const out = {};
  if (tp[0] !== null && tp[1] !== null) out.tp = tp;
  if (pl[0] !== null && pl[1] !== null) out.pl = pl;
  return out;
}

/** Team totals for one finished NFL game (one summary request). Throws when the request fails. */
export async function fetchTeamTotals(league, gameId, fetchJson = getJson) {
  const d = await fetchJson(url(league, `summary?event=${gameId}`), { retries: 1 });
  return nflTeamTotals(d?.boxscore || {});
}

/** How many games one run back-fills with team totals (one request each; the server runs every 10 minutes). */
export const TOTALS_PER_RUN = 40;

/**
 * Cached NFL games still without time of possession, newest first, at most `max`. A game that was
 * asked and had none (or whose request failed) is asked again after `retryMs`, not on every run.
 */
export function teamTotalsDue(games, now = Date.now(), max = TOTALS_PER_RUN, retryMs = 6 * 3600000) {
  return games.filter((g) => !g.tp && !(g.ttAt && now - g.ttAt < retryMs))
    .sort((x, y) => String(y.date).localeCompare(String(x.date)) || String(y.id).localeCompare(String(x.id)))
    .slice(0, Math.max(0, max));
}

/** Participation records are rebuilt when this changes (older ones counted not-dressed players as "played"). */
export const PART_VERSION = 2;

/**
 * Sort one team's ESPN game roster into who played, who did not, who started and who cannot be told.
 * Pure (unit tested). Checked against all 211 games of the 2026 season:
 *  - played: didNotPlay === false AND valid === true (every box-score line belongs to such an entry);
 *  - did not play: didNotPlay === true, or not flagged but not valid and without a statistics record
 *    (reserve lists and practice squad: 1,018 such entries in the season, none of them in a box score);
 *  - unknown: anything else (contradictory or missing flags). Unknown is never turned into
 *    "played" or "did not play".
 * Returns null when the answer is not a full, flagged game roster.
 */
export function classifyRoster(entries) {
  if (!Array.isArray(entries) || entries.length < 30) return null; // not a full game roster
  if (!entries.some((e) => typeof e.didNotPlay === 'boolean')) return null; // field gone: do not guess
  const out = { p: [], x: [], s: [], u: [] };
  for (const e of entries) {
    const id = String(e.playerId ?? '');
    if (!id || id === '0') continue;
    if (e.didNotPlay === false && e.valid === true) { out.p.push(id); if (e.starter === true) out.s.push(id); }
    else if (e.didNotPlay === true || (e.didNotPlay === false && e.valid === false && !e.statistics)) out.x.push(id);
    else out.u.push(id);
  }
  return out;
}

/**
 * Who took the field (NFL). The box score lists only players who recorded a stat, so a
 * missing line can mean "inactive" or "played and did nothing". ESPN's game roster says which.
 * Returns { v, at, teams: { ABBR: { p: [played], x: [did not play], s: [started], u: [unknown] } } },
 * or null when either roster could not be read (callers then say "unknown" instead of guessing).
 */
export async function fetchParticipation(league, gameId, competitors, fetchJson = getJson) {
  if (league !== 'nfl' || !competitors?.length) return null;
  try {
    const teams = {};
    for (const c of competitors) {
      const r = await fetchJson(`${CORE}/football/leagues/nfl/events/${gameId}/competitions/${gameId}/competitors/${c.id}/roster?limit=200`, { retries: 2 });
      const one = classifyRoster(r?.entries);
      if (!one) return null;
      teams[c.abbr] = one;
    }
    return Object.keys(teams).length === 2 ? { v: PART_VERSION, at: Date.now(), teams } : null;
  } catch { return null; }
}

/** Older cache shape ({ zero, dnp }) and anything unreadable count as "no participation record". */
export const partOk = (part) => Boolean(part && part.v === PART_VERSION && part.teams && Object.keys(part.teams).length === 2);

export async function fetchGame(league, game, statKeys) {
  const d = await getJson(url(league, `summary?event=${game.id}`));
  const comp = d.header?.competitions?.[0];
  const sideOf = {};
  for (const c of comp?.competitors || []) sideOf[c.team.abbreviation] = c.homeAway === 'home' ? 1 : 0;
  const rows = league === 'nba' ? nbaRows(d.boxscore || {}, sideOf) : nflRows(d.boxscore || {}, sideOf, statKeys);
  const score = (ha) => { const c = comp?.competitors.find((x) => x.homeAway === ha); return c ? num(c.score) : null; };
  const part = rows.length ? await fetchParticipation(league, game.id, (comp?.competitors || []).map((c) => ({ id: c.team.id, abbr: c.team.abbreviation }))) : null;
  const totals = league === 'nfl' ? { ...nflTeamTotals(d.boxscore || {}, sideOf), ttAt: Date.now() } : {};
  return { id: game.id, date: game.date, type: game.type, week: game.week, home: game.home, away: game.away, hs: score('home') ?? game.hs, as: score('away') ?? game.as, rows, part, partAt: Date.now(), fetchedAt: Date.now(), ...totals };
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

// ---- upcoming schedule (beyond the slate) ----------------------------------

/**
 * The schedule units past the slate that overlap now..now+days: NFL weeks other than the one the
 * current scoreboard shows, NBA days after the slate's last day. ESPN's scoreboard refuses a
 * date range here ("dates=A-B" answers 400), so the units are the ones the rest of this file asks for.
 */
export function upcomingUnits(league, cur, now = Date.now(), days = 10) {
  const lg = cur?.leagues?.[0];
  if (!lg) return [];
  const units = [];
  if (lg.calendarType === 'day') {
    const listed = new Set((Array.isArray(lg.calendar) ? lg.calendar : []).map((iso) => String(iso).slice(0, 10)));
    for (let o = 3; o <= days; o++) { // the slate already covers days -1..2
      const iso = etDate(new Date(now), o), key = iso.replace(/-/g, '');
      if (listed.size && !listed.has(iso)) continue; // no games that day
      units.push({ key, query: `scoreboard?dates=${key}&limit=200` });
    }
  } else {
    const year = lg.season?.year, curType = Number(cur.season?.type), curWeek = Number(cur.week?.number);
    for (const block of Array.isArray(lg.calendar) ? lg.calendar : []) {
      const t = Number(block.value);
      if (!COUNTED_TYPES.has(t)) continue;
      for (const e of block.entries || []) {
        if (Date.parse(e.endDate) <= now || Date.parse(e.startDate) > now + days * DAY) continue;
        if (t === curType && Number(e.value) === curWeek) continue; // that week is the slate
        units.push({ key: `${year}-${t}-${e.value}`, query: `scoreboard?dates=${year}&seasontype=${t}&week=${e.value}&limit=200` });
      }
    }
  }
  return units;
}

/**
 * Every scheduled game that has not started, from now through `days` days ahead: [{ id, date, home, away }],
 * soonest first, same ids and team abbreviations as the slate. The slate's own games cost nothing;
 * what lies past it (the NFL's next week while ESPN still shows the one that just ended, NBA days 3+)
 * is kept in <cache>/<league>/upcoming-v1.json and refreshed at most `maxFetch` units per run, the
 * missing and the oldest first, each one every `maxAgeMs`. A failed request keeps what the cache holds.
 * Returns { games, requests, failed, pending } (pending: units not downloaded yet, e.g. after a lost cache).
 */
export async function fetchUpcoming(league, season, teams, slate, cacheDir, { days = 10, now = Date.now(), maxFetch = 2, maxAgeMs = 6 * 3600 * 1000, fetchJson = getJson } = {}) {
  const path = join(cacheDir, league, 'upcoming-v1.json');
  const cache = (await readJson(path)) || {};
  const units = upcomingUnits(league, season?.currentScoreboard, now, days);
  const at = (u) => cache[u.key]?.at || 0;
  const due = units.filter((u) => now - at(u) > maxAgeMs).map((u, i) => [u, i]).sort((x, y) => at(x[0]) - at(y[0]) || x[1] - y[1]).map((x) => x[0]).slice(0, Math.max(0, maxFetch));
  let requests = 0, failed = 0, dirty = false;
  await pool(due, 2, async (u) => {
    requests++;
    try {
      const d = await fetchJson(url(league, u.query), { retries: 1 });
      const events = (d.events || []).map((ev) => normalizeEvent(ev, teams)).filter(Boolean).map((g) => ({ id: g.id, date: g.date, home: g.home, away: g.away, state: g.state, type: g.type, statusName: g.statusName }));
      // An empty answer is not trusted over a list we already hold: ask again in half the usual time.
      cache[u.key] = !events.length && cache[u.key]?.events?.length ? { ...cache[u.key], at: now - maxAgeMs / 2 } : { at: now, events };
      dirty = true;
    } catch { failed++; }
  });
  const wanted = new Set(units.map((u) => u.key));
  for (const k of Object.keys(cache)) if (!wanted.has(k)) { delete cache[k]; dirty = true; }
  if (dirty) await writeJson(path, cache);
  const games = upcomingList([...(slate || []), ...units.flatMap((u) => cache[u.key]?.events || [])], now, days);
  return { games, requests, failed, pending: units.filter((u) => !cache[u.key]).length };
}

/**
 * Normalized games -> the published list: not started, counted, inside the window. One entry per id,
 * and the first mention decides (the slate goes first: a game it shows as started is not listed
 * from an older cached copy that still calls it scheduled).
 */
export function upcomingList(games, now = Date.now(), days = 10) {
  const seen = new Map();
  for (const g of games) {
    if (!g || seen.has(String(g.id))) continue;
    const t = Date.parse(g.date);
    const ok = g.state === 'pre' && COUNTED_TYPES.has(Number(g.type)) && !/postpon|cancel/i.test(g.statusName || '') && t > now && t <= now + days * DAY && g.home && g.away;
    seen.set(String(g.id), ok ? { id: String(g.id), date: g.date, home: g.home, away: g.away } : null);
  }
  return [...seen.values()].filter(Boolean).sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));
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
