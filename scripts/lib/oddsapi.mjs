// OPTIONAL: multi-sportsbook player prop lines from The Odds API (the-odds-api.com).
// Only runs when ODDS_API_KEY is set. Every pull costs credits
// (markets x regions per game), so pulls are throttled and budget-checked.
import { join } from 'node:path';
import { getJson, readJson, writeJson, normName } from './http.mjs';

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

export async function updateLines(league, history, cacheDir, env = process.env) {
  const key = env.ODDS_API_KEY;
  const statePath = join(cacheDir, 'oddsapi', `${league}.json`);
  const state = (await readJson(statePath)) || { fetchedAt: 0, lines: [], remaining: null };
  const now = Date.now();
  // Lines for games that have started are no longer bettable: drop them.
  state.lines = (state.lines || []).filter((l) => Date.parse(l.start) > now);
  state.dfs = (state.dfs || []).filter((l) => Date.parse(l.start) > now);
  const result = () => ({ source: key ? 'The Odds API' : null, updatedAt: state.fetchedAt ? new Date(state.fetchedAt).toISOString() : null, remaining: state.remaining, lines: state.lines, dfs: state.dfs || [], note: state.note || null });
  if (!key) return { source: null, updatedAt: null, remaining: null, lines: [], dfs: [], note: null };

  const refreshMs = Number(env.ODDS_API_REFRESH_MINUTES || 1440) * 60000;
  if (now - state.fetchedAt < refreshMs) return result();
  const markets = (env[`ODDS_API_MARKETS_${league.toUpperCase()}`] || DEFAULT_MARKETS[league]).split(',').map((s) => s.trim()).filter((s) => MARKET_MAP[league][s]);
  const hours = Number(env.ODDS_API_LOOKAHEAD_HOURS || (league === 'nfl' ? 96 : 30));
  const reserve = Number(env.ODDS_API_RESERVE || 10);
  // us_dfs = pick'em apps (PrizePicks, Underdog, Pick6...); us = sportsbooks. Each region costs credits.
  const regions = (env.ODDS_API_REGIONS || 'us_dfs').split(',').map((s) => s.trim()).filter(Boolean);
  const cost = markets.length * regions.length;
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
  try {
    // The events list is free (no credits).
    const events = await getJson(`${BASE}/sports/${SPORT[league]}/events?apiKey=${key}&commenceTimeFrom=${iso(now)}&commenceTimeTo=${iso(now + hours * 3600000)}`);
    const nameToAbbr = Object.fromEntries(Object.values(history.teams).map((t) => [normName(t.name), t.abbr]));
    const fresh = [], freshDfs = [];
    let unmatched = 0, skipped = 0;
    for (const ev of events.sort((a, b) => a.commence_time.localeCompare(b.commence_time))) {
      if (state.remaining !== null && state.remaining - cost < reserve) { skipped++; continue; }
      const { json, headers } = await getJson(`${BASE}/sports/${SPORT[league]}/events/${ev.id}/odds?apiKey=${key}&regions=${regions.join(',')}&oddsFormat=american&markets=${markets.join(',')}`, { wantHeaders: true });
      const rem = Number(headers.get('x-requests-remaining'));
      if (Number.isFinite(rem)) state.remaining = rem;
      const abbrs = [nameToAbbr[normName(json.home_team)], nameToAbbr[normName(json.away_team)]].filter(Boolean);
      const parsed = parseEventOdds(league, json, makePlayerFinder(history, abbrs));
      unmatched += parsed.unmatched;
      for (const l of parsed.lines) fresh.push({ ...l, start: json.commence_time });
      const d = parseEventDfs(league, json, makePlayerFinder(history, abbrs));
      unmatched += d.unmatched;
      for (const l of d.dfs) freshDfs.push({ ...l, start: json.commence_time, teams: abbrs });
    }
    state.lines = fresh; state.dfs = freshDfs; state.fetchedAt = now;
    state.note = skipped ? `Credit budget reached: ${skipped} game(s) skipped.` : unmatched ? `${unmatched} outcomes could not be matched to a player.` : null;
  } catch (err) {
    state.note = `Odds API error: ${err.message}`;
    state.fetchedAt = now - refreshMs + 30 * 60000; // retry in 30 minutes, not every run
  }
  await writeJson(statePath, state);
  return result();
}
