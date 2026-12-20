// OPTIONAL: pick'em app and sportsbook prop lines from The Odds API (the-odds-api.com).
// Only pulls when ODDS_API_KEY is set. Every game pulled costs credits
// (markets x regions), so pulls are paced by a budget that cannot run the month dry.
// See "Credit budget" below for the arithmetic.
import { join } from 'node:path';
import { getJson, readJson, writeJson, normName, etDate, redact } from './http.mjs';

const BASE = 'https://api.the-odds-api.com/v4';
const SPORT = { nba: 'basketball_nba', nfl: 'americanfootball_nfl', mlb: 'baseball_mlb' };

// Odds API market key -> [our group, our market key]
export const MARKET_MAP = {
  nba: { player_points: ['all', 'pts'], player_rebounds: ['all', 'reb'], player_assists: ['all', 'ast'], player_threes: ['all', 'fg3m'], player_points_rebounds_assists: ['all', 'pra'], player_points_rebounds: ['all', 'pr'], player_points_assists: ['all', 'pa'], player_rebounds_assists: ['all', 'ra'], player_steals: ['all', 'stl'], player_blocks: ['all', 'blk'], player_blocks_steals: ['all', 'stocks'], player_turnovers: ['all', 'tov'] },
  nfl: { player_pass_yds: ['all', 'passYds'], player_pass_tds: ['all', 'passTD'], player_pass_completions: ['all', 'passCmp'], player_pass_attempts: ['all', 'passAtt'], player_pass_interceptions: ['all', 'passInt'], player_rush_yds: ['all', 'rushYds'], player_rush_attempts: ['all', 'rushAtt'], player_reception_yds: ['all', 'recYds'], player_receptions: ['all', 'rec'], player_rush_reception_yds: ['all', 'rushRecYds'], player_tackles_assists: ['all', 'tackles'], player_sacks: ['all', 'sacks'], player_field_goals: ['all', 'fgm'], player_kicking_points: ['all', 'kickPts'], player_reception_longest: ['all', 'recLong'], player_rush_longest: ['all', 'rushLong'] },
  mlb: { batter_hits: ['bat', 'h'], batter_total_bases: ['bat', 'tb'], batter_hits_runs_rbis: ['bat', 'hrr'], batter_home_runs: ['bat', 'hr'], batter_rbis: ['bat', 'rbi'], batter_runs_scored: ['bat', 'r'], batter_walks: ['bat', 'bb'], batter_strikeouts: ['bat', 'k'], batter_stolen_bases: ['bat', 'sb'], pitcher_strikeouts: ['pit', 'pk'], pitcher_outs: ['pit', 'pouts'], pitcher_hits_allowed: ['pit', 'ph'], pitcher_earned_runs: ['pit', 'per'], pitcher_walks: ['pit', 'pbb'] },
};
const DEFAULT_MARKETS = {
  nba: 'player_points,player_rebounds,player_assists,player_threes',
  nfl: 'player_pass_yds,player_rush_yds,player_reception_yds,player_receptions',
  mlb: 'batter_hits,batter_total_bases,pitcher_strikeouts',
};

// Pick'em / daily-fantasy apps. Their "prices" are placeholders, not real odds,
// so they are kept apart from sportsbook lines and never used for EV or arbitrage.
const DFS_RE = /prizepicks|underdog|pick6|parlayplay|betr|sleeper|dabble|chalkboard|fliff|dfs/i;
export const isDfsBook = (bk) => DFS_RE.test(`${bk.key || ''} ${bk.title || ''}`);

/**
 * One event's odds payload -> the lines each pick'em app is showing.
 * Pure function (unit tested). An app can hang several lines for one player
 * and stat (discounted / boosted picks); all are kept, lowest first.
 */
export function parseEventDfs(league, event, findPlayer) {
  const map = MARKET_MAP[league];
  const byKey = new Map();
  let unmatched = 0;
  for (const bk of event.bookmakers || []) {
    if (!isDfsBook(bk)) continue;
    for (const mk of bk.markets || []) {
      const target = map[mk.key];
      if (!target) continue;
      for (const o of mk.outcomes || []) {
        if (!/^over$/i.test(o.name) || !Number.isFinite(o.point)) continue;
        const pid = findPlayer(o.description, target[0]);
        if (!pid) { unmatched++; continue; }
        const key = `${target[0]}|${pid}|${target[1]}`;
        let rec = byKey.get(key);
        if (!rec) { rec = { g: target[0], pid, m: target[1], apps: new Map() }; byKey.set(key, rec); }
        const pts = rec.apps.get(bk.title) || new Set();
        pts.add(o.point);
        rec.apps.set(bk.title, pts);
      }
    }
  }
  const dfs = [...byKey.values()].map((r) => ({ ...r, apps: [...r.apps.entries()].map(([app, pts]) => ({ app, lines: [...pts].sort((a, b) => a - b) })) }));
  return { dfs, unmatched };
}

/**
 * One event's odds payload -> prop lines.
 * Pure function (unit tested): groups each player/market/point across books.
 */
export function parseEventOdds(league, event, findPlayer) {
  const map = MARKET_MAP[league];
  const byKey = new Map();
  let unmatched = 0;
  for (const bk of event.bookmakers || []) {
    if (isDfsBook(bk)) continue;
    for (const mk of bk.markets || []) {
      const target = map[mk.key];
      if (!target) continue;
      for (const o of mk.outcomes || []) {
        const side = /^over$/i.test(o.name) ? 'o' : /^under$/i.test(o.name) ? 'u' : null;
        if (!side || !Number.isFinite(o.point) || !Number.isFinite(o.price)) continue;
        const pid = findPlayer(o.description, target[0]);
        if (!pid) { unmatched++; continue; }
        const key = `${target[0]}|${pid}|${target[1]}|${o.point}`;
        let rec = byKey.get(key);
        if (!rec) { rec = { g: target[0], pid, m: target[1], line: o.point, books: new Map() }; byKey.set(key, rec); }
        const b = rec.books.get(bk.title) || { b: bk.title, o: null, u: null };
        b[side] = o.price;
        rec.books.set(bk.title, b);
      }
    }
  }
  const lines = [...byKey.values()].map((r) => ({ ...r, books: [...r.books.values()] }));
  // Mark the consensus ("main") line per player/market: the point most books hang.
  const best = new Map();
  for (const l of lines) { const k = `${l.g}|${l.pid}|${l.m}`; if (!best.has(k) || l.books.length > best.get(k).books.length) best.set(k, l); }
  for (const l of lines) l.main = best.get(`${l.g}|${l.pid}|${l.m}`) === l;
  return { lines, unmatched };
}

export function makePlayerFinder(history, teamAbbrs) {
  const local = new Map(), global = new Map();
  for (const [g, grp] of Object.entries(history.groups)) {
    for (const p of grp.players) {
      const k = `${g}|${normName(p.n)}`;
      if (teamAbbrs.includes(p.t)) local.set(k, p.id);
      global.set(k, global.has(k) ? null : p.id); // null = ambiguous name
    }
  }
  return (name, group) => local.get(`${group}|${normName(name)}`) || global.get(`${group}|${normName(name)}`) || null;
}

// ---------------------------------------------------------------------------
// Credit budget
//
// The free plan is 500 credits a month and resets on the 1st (UTC). One game costs
// markets x regions credits: 4 markets x 1 region (us_dfs) = 4 by default.
//
//  - Each league is pulled at most ONCE per US Eastern day, on the first run at or after
//    ODDS_API_PULL_HOUR_ET (9 am), for games starting in the next ODDS_API_LOOKAHEAD_HOURS (18).
//    So every game is pulled once, on the day it is played. How often the workflow runs
//    does not matter: the other runs that day spend nothing.
//  - A day may spend at most
//        floor((credits left at the start of the day - reserve) x weight(today) / sum of weights of the days left this month)
//    with reserve = 20 and weights Sun 5, Thu 2, other days 1 (NFL days get more).
//    The fraction is at most 1, so the reserve is never touched and the month cannot run out;
//    a normal week spends about (500 - 20) x 12 / 53 = 109 credits = 27 games: roughly 11 on
//    Sunday, 4 on Thursday, 2 on each other day. Soonest games first; the rest are skipped
//    and the page says so.
//  - "Credits left" is the number the API reports (x-requests-remaining), not a local guess,
//    so a lost cache, a second copy of the site or manual use of the key cannot fool it.
//    When it is unknown (first run, new month) one game is pulled to learn it.
//  - ODDS_API_FORCE=1 (the "refresh app lines now" box on a manual run) skips the once-a-day
//    and per-day rules, but never the reserve.
// ---------------------------------------------------------------------------
export const DAY_WEIGHTS = [5, 1, 1, 1, 2, 1, 1]; // Sunday..Saturday (UTC)
export const RESERVE = 20;
const utcDay = (now) => new Date(now).toISOString().slice(0, 10);
const etHour = (now) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(now)));

/** Credits one UTC day may spend, given what was left when the day began. */
export function dayAllowance(leftAtDayStart, now, { reserve = RESERVE, weights = DAY_WEIGHTS } = {}) {
  const d = new Date(now), y = d.getUTCFullYear(), m = d.getUTCMonth();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  let sum = 0;
  for (let day = d.getUTCDate(); day <= last; day++) sum += weights[new Date(Date.UTC(y, m, day)).getUTCDay()] || 0;
  const w = weights[d.getUTCDay()] || 0;
  if (!sum || !Number.isFinite(leftAtDayStart)) return 0;
  return Math.max(0, Math.floor(((leftAtDayStart - reserve) * w) / sum));
}

/** Roll a stored budget forward to `now`: a new day clears the day's spend, a new month forgets the credit count. */
export function rollBudget(b, now) {
  const out = { day: utcDay(now), spent: 0, remaining: null, remainingAt: 0, pulled: {}, ...(b || {}) };
  if (out.day !== utcDay(now)) { out.day = utcDay(now); out.spent = 0; }
  if (out.remaining !== null && utcDay(out.remainingAt || 0).slice(0, 7) !== utcDay(now).slice(0, 7)) out.remaining = null;
  out.pulled = { ...(out.pulled || {}) };
  return out;
}

/** Two copies of the budget (cache file, published meta.json): never forget a spend or a pull. */
export function mergeBudgets(a, b, now) {
  const x = rollBudget(a, now), y = rollBudget(b, now);
  const newer = (y.remainingAt || 0) > (x.remainingAt || 0) ? y : x;
  const pulled = { ...x.pulled };
  for (const [k, v] of Object.entries(y.pulled)) if (!pulled[k] || v > pulled[k]) pulled[k] = v;
  return { day: x.day, spent: Math.max(x.spent, y.spent), remaining: newer.remaining, remainingAt: newer.remainingAt || 0, pulled };
}

/** May this run spend `cost` credits now? */
export function canSpend(b, cost, now, { reserve = RESERVE, weights = DAY_WEIGHTS, force = false } = {}) {
  if (b.remaining === null) return b.spent < cost; // unknown: one game, to learn the real number
  if (b.remaining - cost < reserve) return false;
  if (force) return true;
  return b.spent + cost <= dayAllowance(b.remaining + b.spent, now, { reserve, weights });
}

const budgetPath = (cacheDir) => join(cacheDir, 'oddsapi', 'budget.json');
/**
 * Team name from another feed -> our abbreviation. Feeds disagree on city spellings
 * ("LA Clippers" vs "Los Angeles Clippers", "Athletics" vs "Oakland Athletics"), so after an
 * exact match this tries the city alias and then the nickname alone (only if exactly one team has it).
 */
export function makeTeamMatcher(teams) {
  const canon = (s) => normName(s).replace(/^losangeles/, 'la').replace(/^newyork/, 'ny').replace(/^saint/, 'st');
  const list = Object.values(teams || {});
  const exact = new Map(), nick = new Map();
  for (const t of list) {
    exact.set(canon(t.name), t.abbr);
    const k = normName(t.short || '');
    if (k) nick.set(k, nick.has(k) ? null : t.abbr); // null = two teams share the nickname
  }
  return (name) => {
    const c = canon(name);
    if (!c) return null;
    if (exact.has(c)) return exact.get(c);
    const hits = [...nick.entries()].filter(([k, abbr]) => abbr && k.length >= 3 && c.endsWith(k));
    const best = hits.sort((a, b) => b[0].length - a[0].length)[0]; // "Red Sox" before "Sox"
    return best && hits.filter((h) => h[0].length === best[0].length).length === 1 ? best[1] : null;
  };
}

/** playerId -> the team he is on now, per the history file ("g:id" keys). */
export function makeTeamOf(history) {
  const m = new Map();
  for (const [g, grp] of Object.entries(history.groups || {})) for (const p of grp.players || []) m.set(`${g}:${p.id}`, p.t);
  return (g, pid) => m.get(`${g}:${pid}`) || null;
}

/**
 * Clean stored pick'em entries before they are shown:
 *  - an entry whose game is known (two teams) but whose player is on neither team is dropped:
 *    the app line and the roster disagree, and a contradicted line is not shown as if it were sound;
 *  - an entry that lost one of its teams (older pulls could not match "LA Clippers") gets it
 *    back from the players listed in the same game, when that is unambiguous.
 */
export function sanitizeDfs(entries, teamOf) {
  const other = new Map(); // "start|knownTeam" -> set of other teams seen among that game's players
  for (const d of entries) {
    if (d.teams?.length !== 1) continue;
    const t = teamOf(d.g, d.pid);
    if (!t || t === d.teams[0]) continue;
    const k = `${d.start}|${d.teams[0]}`;
    if (!other.has(k)) other.set(k, new Map());
    other.get(k).set(t, (other.get(k).get(t) || 0) + 1);
  }
  const out = [];
  let dropped = 0;
  for (const d of entries) {
    let teams = d.teams || [];
    if (teams.length === 1) {
      const seen = [...(other.get(`${d.start}|${teams[0]}`) || new Map()).entries()].sort((a, b) => b[1] - a[1]);
      // The opponent is the team most of the game's other players are on (at least three, and a clear majority).
      if (seen.length && seen[0][1] >= 3 && (seen.length === 1 || seen[0][1] >= 3 * seen[1][1])) teams = [teams[0], seen[0][0]];
    }
    const t = teamOf(d.g, d.pid);
    if (teams.length === 2 && t && !teams.includes(t)) { dropped++; continue; }
    out.push(teams === d.teams ? d : { ...d, teams });
  }
  return { dfs: out, dropped };
}

export async function loadBudget(cacheDir, now = Date.now(), mirror = null) {
  return mergeBudgets(await readJson(budgetPath(cacheDir)), mirror, now);
}

const usage = (headers, name) => { const v = headers?.get?.(name); const n = Number(v); return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : null; };

/**
 * Lines for one league. Without a key (or outside the pull window, or over budget) this
 * serves the last pull for games that have not started, so the page keeps its app lines
 * and labels their age; it never invents or wipes them.
 */
export async function updateLines(league, history, cacheDir, env = process.env, { now = Date.now(), fetchJson = getJson, budgetMirror = null } = {}) {
  const key = env.ODDS_API_KEY;
  const scrub = (msg) => { const m = redact(msg); return key ? m.split(key).join('***') : m; };
  const statePath = join(cacheDir, 'oddsapi', `${league}.json`);
  const state = (await readJson(statePath)) || { fetchedAt: 0, lines: [], dfs: [] };
  // Lines for games that have started are no longer bettable: drop them.
  state.lines = (state.lines || []).filter((l) => Date.parse(l.start) > now);
  state.dfs = (state.dfs || []).filter((l) => Date.parse(l.start) > now);
  const teamOf = makeTeamOf(history);
  state.dfs = sanitizeDfs(state.dfs, teamOf).dfs;
  const budget = await loadBudget(cacheDir, now, budgetMirror);
  const have = state.lines.length + state.dfs.length > 0;
  const result = (note = state.note || null) => ({
    source: key || have ? 'The Odds API' : null,
    updatedAt: state.fetchedAt && (key || have) ? new Date(state.fetchedAt).toISOString() : null,
    remaining: budget.remaining, lines: state.lines, dfs: state.dfs, note, budget,
  });
  if (!key) return result(have ? 'No Odds API key in this update: showing the last pull.' : null);

  const force = /^(1|true|yes)$/i.test(env.ODDS_API_FORCE || '');
  const today = etDate(new Date(now));
  const pullHour = Number(env.ODDS_API_PULL_HOUR_ET ?? 9);
  const due = force || (budget.pulled[league] !== today && etHour(now) >= pullHour && now >= (state.retryAt || 0));
  if (!due) return result();

  const markets = (env[`ODDS_API_MARKETS_${league.toUpperCase()}`] || DEFAULT_MARKETS[league]).split(',').map((s) => s.trim()).filter((s) => MARKET_MAP[league][s]);
  const hours = Number(env.ODDS_API_LOOKAHEAD_HOURS || 18);
  const reserve = Number(env.ODDS_API_RESERVE || RESERVE);
  const weights = env.ODDS_API_DAY_WEIGHTS ? env.ODDS_API_DAY_WEIGHTS.split(',').map(Number) : DAY_WEIGHTS;
  // us_dfs = pick'em apps (PrizePicks, Underdog, Pick6...); us = sportsbooks. Each region costs credits.
  const regions = (env.ODDS_API_REGIONS || 'us_dfs').split(',').map((s) => s.trim()).filter(Boolean);
  const cost = markets.length * regions.length;
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
  const learn = (headers) => { const rem = usage(headers, 'x-requests-remaining'); if (rem !== null) { budget.remaining = rem; budget.remainingAt = now; } return rem; };
  const save = async () => { await writeJson(budgetPath(cacheDir), { ...budget, savedAt: now }); await writeJson(statePath, { ...state, savedAt: now }); };
  try {
    // The events list is free (no credits).
    const ev = await fetchJson(`${BASE}/sports/${SPORT[league]}/events?apiKey=${key}&commenceTimeFrom=${iso(now)}&commenceTimeTo=${iso(now + hours * 3600000)}`, { wantHeaders: true });
    learn(ev.headers);
    if (!Array.isArray(ev.json)) throw new Error('events list is not a list (the API changed or returned an error)');
    const inWindow = (e) => { const t = Date.parse(e.commence_time); return t > now && t <= now + hours * 3600000; }; // never pay for a game that has started
    const events = ev.json.filter((e) => e && e.id && e.commence_time && inWindow(e)).sort((a, b) => a.commence_time.localeCompare(b.commence_time));
    const teamAbbr = makeTeamMatcher(history.teams);
    const fresh = [], freshDfs = [], pulled = new Set(), pulledStarts = new Set();
    let unmatched = 0, skipped = 0, failed = 0, offTeam = 0, noTeam = 0;
    for (const e of events) {
      if (!canSpend(budget, cost, now, { reserve, weights, force })) { skipped++; continue; }
      let json, headers;
      try {
        ({ json, headers } = await fetchJson(`${BASE}/sports/${SPORT[league]}/events/${e.id}/odds?apiKey=${key}&regions=${regions.join(',')}&oddsFormat=american&markets=${markets.join(',')}`, { wantHeaders: true }));
      } catch (err) {
        if (err.status === 401 || err.status === 403) throw err; // bad key or out of credits: stop
        failed++; // a game that vanished or timed out costs nothing: move on, keep the rest
        if (err.status !== 404) budget.spent += cost; // unknown outcome: count it as spent
        continue;
      }
      const before = budget.remaining;
      const rem = learn(headers);
      const last = usage(headers, 'x-requests-last');
      budget.spent += last ?? (rem !== null && before !== null && before >= rem ? before - rem : cost);
      if (rem === null && before !== null) budget.remaining = Math.max(0, before - cost);
      const abbrs = [teamAbbr(json.home_team), teamAbbr(json.away_team)].filter(Boolean);
      if (abbrs.length !== 2) noTeam++;
      // A line for a player who is on neither team (per current rosters) contradicts our data: not shown.
      const onTeam = (l) => { const t = teamOf(l.g, l.pid); const ok = abbrs.length !== 2 || !t || abbrs.includes(t); if (!ok) offTeam++; return ok; };
      const start = json.commence_time || e.commence_time;
      pulled.add(e.id); pulledStarts.add(start);
      const parsed = parseEventOdds(league, json, makePlayerFinder(history, abbrs));
      unmatched += parsed.unmatched;
      for (const l of parsed.lines.filter(onTeam)) fresh.push({ ...l, start, ev: e.id });
      const d = parseEventDfs(league, json, makePlayerFinder(history, abbrs));
      unmatched += d.unmatched;
      for (const l of d.dfs.filter(onTeam)) freshDfs.push({ ...l, start, teams: abbrs, ev: e.id });
    }
    // Games pulled again are replaced; games not pulled this time (budget) keep their last lines.
    const stale = (l) => (l.ev ? pulled.has(l.ev) : pulledStarts.has(l.start));
    state.lines = [...state.lines.filter((l) => !stale(l)), ...fresh];
    state.dfs = [...state.dfs.filter((l) => !stale(l)), ...freshDfs];
    if (pulled.size) state.fetchedAt = now;
    if (!failed || pulled.size) budget.pulled[league] = today;
    else state.retryAt = now + 30 * 60000;
    state.note = [
      skipped ? `Credit budget: ${pulled.size} of ${events.length} games pulled today, ${skipped} skipped to keep credits for the rest of the month.` : null,
      failed ? `${failed} game(s) could not be pulled.` : null,
      unmatched ? `${unmatched} outcomes could not be matched to a player.` : null,
      offTeam ? `${offTeam} line(s) left out: the player is not on either team in that game per current rosters.` : null,
      noTeam ? `${noTeam} game(s) had a team name that could not be matched.` : null,
    ].filter(Boolean).join(' ') || null;
  } catch (err) {
    const out = /OUT_OF_USAGE_CREDITS|quota/i.test(err.message || '');
    if (out) { budget.remaining = 0; budget.remainingAt = now; }
    state.note = scrub(out ? 'The Odds API credits for this month are used up. Showing the last pull.' : `Odds API error: ${err.message}`);
    state.retryAt = now + (err.status ? 60 : 30) * 60000; // not every run
  }
  if (state.note) state.note = scrub(state.note);
  await save();
  return result();
}
