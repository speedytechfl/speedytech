// Free sportsbook prop lines: ESPN's core API republishes DraftKings player
// props (current line, opening line and, for the NBA, prices and alt ladders).
import { join } from 'node:path';
import { getJson, pool, readJson, writeJson, parseAmerican } from './http.mjs';

const CORE = 'https://sports.core.api.espn.com/v2/sports';
const PATHS = { nba: 'basketball/leagues/nba', nfl: 'football/leagues/nfl' };
const DK = '100'; // DraftKings provider id on ESPN

// Over/under markets: ESPN prop type name -> our market key.
const OU = {
  nba: { 'Total Points': 'pts', 'Total Rebounds': 'reb', 'Total Assists': 'ast', 'Total 3-Point Field Goals': 'fg3m', 'Total Points and Rebounds': 'pr', 'Total Points and Assists': 'pa', 'Total Assists and Rebounds': 'ra', 'Total Points, Rebounds, and Assists': 'pra', 'Total Steals': 'stl', 'Total Blocks': 'blk', 'Total Turnovers': 'tov', 'Total Steals and Blocks': 'stocks' },
  nfl: { 'Total Passing Yards': 'passYds', 'Total Pass Completions': 'passCmp', 'Total Passing Touchdowns': 'passTD', 'Total Passing Attempts': 'passAtt', 'Total Passing Interceptions': 'passInt', 'Total Carries': 'rushAtt', 'Total Rushing Yards': 'rushYds', 'Total Receiving Yards': 'recYds', 'Total Receptions': 'rec', 'Longest Reception': 'recLong', 'Longest Rush': 'rushLong', 'Total Passing Plus Rushing Yards': 'passRushYds', 'Total Rushing Plus Receiving Yards': 'rushRecYds', 'Total Tackles Plus Assists': 'tackles', 'Total Sacks': 'sacks', 'Total Kicking Points': 'kickPts', 'Total Field Goals Made': 'fgm' },
};
// "N+" ladders (alternate lines, one-sided "over N-0.5" prices).
const LADDER = {
  nba: { 'Points Milestones': 'pts', 'Rebounds Milestones': 'reb', 'Assists Milestones': 'ast', '3-Point Field Goals Milestones': 'fg3m', 'Points + Rebounds Milestones': 'pr', 'Points + Assists Milestones': 'pa', 'Rebounds + Assists Milestones': 'ra', 'Points + Assists + Rebounds Milestones': 'pra' },
  nfl: { 'Passing Yards Milestones': 'passYds', 'Rushing Yards Milestones': 'rushYds', 'Receiving Yards Milestones': 'recYds', 'Receptions Milestones': 'rec', 'Rushing + Receiving Yards Milestones': 'rushRecYds', 'Passing Attempts Milestones': 'passAtt', 'Rushing Attempts Milestones': 'rushAtt', 'Passing Touchdown Milestones': 'passTD', 'Tackles + Assists Milestones': 'tackles', 'Kicking Points Milestones': 'kickPts', 'Field Goals Made Milestones': 'fgm', 'Interceptions Thrown Milestones': 'passInt' },
};

const clean = (name) => String(name || '').replace(/\s*\(incl\. overtime\)\s*$/i, '').trim();
const athleteId = (item) => item.athlete?.$ref?.match(/\/athletes\/(\d+)/)?.[1] || null;
const target = (x) => (Number.isFinite(x?.target?.value) ? x.target.value : null);

const implied = (american) => (american > 0 ? 100 / (american + 100) : -american / (-american + 100));

/**
 * Pure parser (unit tested). items = the propBets `items` array for one game.
 *
 * ESPN lists each over/under market as two consecutive entries with no side
 * label; the first is the over. That was verified against live data: the
 * "N+" ladder price tracks the over (N-0.5) price, and across every pair whose
 * two prices are clearly different the ladder sat next to the first entry.
 * The ladder is priced separately (it is close to, not identical to, the
 * over), so it is used here only as a running sanity check, never to reorder:
 * `check.disagree` should stay at 0 and the pipeline warns if it does not.
 */
export function parsePropBets(league, items) {
  const ou = OU[league] || {}, ladder = LADDER[league] || {};
  const pairs = new Map(), rungs = new Map();
  for (const it of items || []) {
    const pid = athleteId(it);
    if (!pid) continue;
    const name = clean(it.type?.name);
    const price = parseAmerican(it.odds?.american?.value);
    if (ou[name]) {
      const line = target(it.current);
      if (line === null) continue;
      const key = `${pid}|${ou[name]}`;
      if (!pairs.has(key)) pairs.set(key, { pid, m: ou[name], entries: [] });
      pairs.get(key).entries.push({ line, price, openLine: target(it.open), openPrice: parseAmerican(it.odds?.american?.open), updated: it.lastUpdated || null });
    } else if (ladder[name]) {
      const t = target(it.current);
      if (t === null || price === null) continue;
      const key = `${pid}|${ladder[name]}`;
      if (!rungs.has(key)) rungs.set(key, new Map());
      rungs.get(key).set(t, price);
    }
  }
  const lines = [];
  const check = { pairs: 0, agree: 0, disagree: 0, skipped: 0 };
  for (const [key, p] of pairs) {
    // Exactly two entries on the same line, or we do not trust it.
    if (p.entries.length !== 2 || p.entries[0].line !== p.entries[1].line) { check.skipped++; continue; }
    const [over, under] = p.entries;
    check.pairs++;
    const rung = rungs.get(key)?.get(over.line + 0.5);
    if (rung !== undefined && over.price !== null && under.price !== null && Math.abs(implied(over.price) - implied(under.price)) >= 0.04) {
      if (Math.abs(implied(rung) - implied(over.price)) < Math.abs(implied(rung) - implied(under.price))) check.agree++;
      else check.disagree++;
    }
    lines.push({
      g: 'all', pid: p.pid, m: p.m, line: over.line, main: true,
      books: [{ b: 'DraftKings', o: over.price, u: under.price }],
      open: { line: over.openLine, o: over.openPrice, u: under.openPrice },
      updated: over.updated,
    });
    // Alternate lines from the ladder ("25+" = over 24.5). One-sided prices.
    for (const [t, price] of rungs.get(key) || []) {
      const alt = t - 0.5;
      if (alt === over.line) continue;
      lines.push({ g: 'all', pid: p.pid, m: p.m, line: alt, main: false, books: [{ b: 'DraftKings', o: price, u: null }] });
    }
  }
  return { lines, check };
}

async function fetchEventProps(league, gameId) {
  const base = `${CORE}/${PATHS[league]}/events/${gameId}/competitions/${gameId}/odds/${DK}/propBets?limit=1000`;
  const first = await getJson(base);
  const items = [...(first.items || [])];
  for (let page = 2; page <= Math.min(first.pageCount || 1, 6); page++) items.push(...((await getJson(`${base}&page=${page}`)).items || []));
  return items;
}

/**
 * Lines for every game on the slate. Pre-game lines are fetched fresh; once a
 * game starts we keep the last pre-game snapshot so results can be graded.
 */
export async function updateEspnProps(league, slate, cacheDir) {
  if (!PATHS[league]) return { lines: [], check: null, games: 0, errors: 0 };
  const total = { pairs: 0, agree: 0, disagree: 0, skipped: 0 };
  let errors = 0, games = 0;
  const perGame = await pool(slate, 4, async (g) => {
    const path = join(cacheDir, 'props', league, `${g.id}.json`);
    if (g.state === 'pre') {
      try {
        const { lines, check } = parsePropBets(league, await fetchEventProps(league, g.id));
        for (const k of Object.keys(total)) total[k] += check[k];
        if (lines.length) { await writeJson(path, { at: Date.now(), lines }); games++; }
        return lines.map((l) => ({ ...l, gid: g.id, start: g.date, live: false }));
      } catch (err) {
        if (err.status !== 404) errors++;
      }
    }
    const snap = await readJson(path);
    return (snap?.lines || []).map((l) => ({ ...l, gid: g.id, start: g.date, live: g.state !== 'pre', snapshotAt: snap.at }));
  });
  return { lines: perGame.flat(), check: total, games, errors };
}

/** Combine line sources. Same player/market/line -> one record, books de-duplicated by name. */
export function mergeLines(...sources) {
  const byKey = new Map();
  for (const lines of sources) {
    for (const l of lines || []) {
      const key = `${l.g}|${l.pid}|${l.m}|${l.line}`;
      const have = byKey.get(key);
      if (!have) { byKey.set(key, { ...l, books: [...l.books] }); continue; }
      for (const b of l.books) if (!have.books.some((x) => x.b.toLowerCase() === b.b.toLowerCase())) have.books.push(b);
      have.main = have.main || l.main;
      have.open ||= l.open; have.gid ||= l.gid; have.start ||= l.start;
    }
  }
  return [...byKey.values()];
}
