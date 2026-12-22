#!/usr/bin/env node
// Fetches public data and (re)builds site/data. Safe to run as often as you like:
// finished games are cached, so a normal run only downloads what changed.
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEAGUES } from '../site/lib/markets.js';
import { pool, readJson, writeJson, etDate, normName, redact, stats as httpStats } from './lib/http.mjs';
import * as espn from './lib/espn.mjs';
import * as mlb from './lib/mlb.mjs';
import { buildHistory } from './lib/build.mjs';
import { updateLines, loadBudget, dayAllowance } from './lib/oddsapi.mjs';
import { updateEspnProps, mergeLines } from './lib/espnprops.mjs';
import { loadHist, saveHist, recordBookLines, recordAppLines, attachHistory, compactHist } from './lib/linehist.mjs';
import { appendFile } from 'node:fs/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = resolve(process.env.CACHE_DIR || join(ROOT, '.cache'));
const OUT = resolve(process.env.OUT_DIR || join(ROOT, 'site', 'data'));
// Order matters only for The Odds API budget: the first league gets first call on the day's credits.
const ONLY = (process.env.LEAGUES || 'nfl,nba,mlb').split(',').map((s) => s.trim()).filter((k) => LEAGUES[k]);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Download any finished game we do not have yet (or that may have had stat corrections). */
async function loadGames(league, seasonYear, list, fetchOne) {
  const dir = join(CACHE, league, String(seasonYear), 'games');
  const now = Date.now();
  let fetched = 0, failed = 0;
  const games = await pool(list, 8, async (g) => {
    const path = join(dir, `${g.id}.json`);
    const cached = await readJson(path);
    // Stat corrections can land days later: recheck every 6h for 3 days, then daily until day 10.
    const age = now - Date.parse(g.date), since = cached ? now - cached.fetchedAt : 0;
    const recheck = age < 3 * 86400000 ? since > 6 * 3600000 : age < 10 * 86400000 ? since > 24 * 3600000 : false;
    if (cached && !recheck) return cached;
    try {
      const fresh = await fetchOne(g);
      if (!fresh.rows.length) { if (cached) return cached; failed++; log(`  ! ${league} game ${g.id} (${g.away}@${g.home}) has no box score yet`); return null; }
      // A re-check whose roster request failed must not throw away a participation record we already hold.
      if (cached && espn.partOk(cached.part) && !espn.partOk(fresh.part)) { fresh.part = cached.part; fresh.partAt = cached.partAt; }
      // Same for team totals: a re-check that came back without them keeps the ones we hold.
      if (cached) for (const k of ['tp', 'pl']) if (cached[k] && !fresh[k]) fresh[k] = cached[k];
      await writeJson(path, fresh);
      fetched++;
      return fresh;
    } catch (err) {
      if (cached) return cached;
      failed++; log(`  ! ${league} game ${g.id}: ${err.message}`);
      return null;
    }
  });
  return { games: games.filter(Boolean), fetched, failed };
}

/**
 * NFL: every finished game needs its game roster (who played, who did not), because the box
 * score lists only players with a stat. One request per team per game, kept with the game for
 * good once it succeeds. A failed request leaves the game "unknown" (never guessed) and is tried
 * again later: hourly for three days, then once a day.
 */
async function ensureParticipation(league, seasonYear, games, teams) {
  if (league !== 'nfl') return { fetched: 0, unknown: [] };
  const dir = join(CACHE, league, String(seasonYear), 'games');
  const now = Date.now();
  const due = games.filter((g) => {
    if (espn.partOk(g.part)) return false;
    if (!g.partAt || g.part) return true; // never tried, or an older record shape: once, now
    return now - g.partAt > (now - Date.parse(g.date) < 3 * 86400000 ? 3600000 : 86400000);
  });
  let fetched = 0;
  await pool(due, 4, async (g) => {
    const comps = [g.home, g.away].map((abbr) => ({ id: teams[abbr]?.id, abbr }));
    g.part = comps.every((c) => c.id) ? await espn.fetchParticipation(league, g.id, comps) : null;
    g.partAt = now;
    if (g.part) fetched++;
    await writeJson(join(dir, `${g.id}.json`), g);
  });
  const unknown = games.filter((g) => !espn.partOk(g.part)).map((g) => g.id);
  if (due.length) log(`  ${league} game rosters: ${fetched} of ${due.length} downloaded${unknown.length ? `; ${unknown.length} game(s) still without one (participation unknown there)` : ''}`);
  return { fetched, unknown };
}

/**
 * NFL: time of possession and offensive plays per team (`tp`, `pl`, [home, away]). New downloads
 * carry them already; games cached before the fields existed are filled in here, one summary
 * request each, at most TOTALS_PER_RUN per run and the newest first, so a warm cache catches up
 * over a few runs without a burst. A failed request (or a game ESPN has no figure for) is left
 * without the fields and asked again six hours later. Once every game has them this does nothing.
 */
async function ensureTeamTotals(league, seasonYear, games) {
  if (league !== 'nfl') return { fetched: 0, left: 0 };
  const dir = join(CACHE, league, String(seasonYear), 'games');
  const now = Date.now();
  const due = espn.teamTotalsDue(games, now);
  if (!due.length) return { fetched: 0, left: 0 };
  let fetched = 0;
  await pool(due, 4, async (g) => {
    try {
      const t = await espn.fetchTeamTotals(league, g.id);
      if (t.tp) { g.tp = t.tp; fetched++; }
      if (t.pl) g.pl = t.pl;
    } catch { /* asked again later */ }
    g.ttAt = now;
    await writeJson(join(dir, `${g.id}.json`), g).catch(() => {});
  });
  const left = games.filter((g) => !g.tp).length;
  log(`  ${league} time of possession: ${fetched} of ${due.length} game(s) filled in${left ? `; ${left} still to do (${espn.TOTALS_PER_RUN} per run)` : '; all games have it'}`);
  return { fetched, left };
}

/** Finished games played within the last 10 days, or a game coming up, means the season is live. */
function seasonState(games, slate) {
  const last = games.length ? Date.parse(games.at(-1).date) : 0;
  const soon = slate.some((g) => g.state !== 'post' && g.type !== 1 && Date.parse(g.date) < Date.now() + 10 * 86400000);
  return Date.now() - last < 10 * 86400000 || (soon && games.length) ? 'in-season' : 'offseason';
}

async function runEspnLeague(league) {
  const teams = await espn.fetchTeams(league);
  // Use the season ESPN points at; before its first game is played, fall back to the previous one.
  let season = await espn.resolveSeason(league);
  let list = await espn.listSeasonGames(league, season, teams, CACHE);
  if (!list.length) { season = await espn.resolveSeason(league, 1); list = await espn.listSeasonGames(league, season, teams, CACHE); }
  const statKeys = LEAGUES[league].groups.all.stats;
  const { games, fetched, failed } = await loadGames(league, season.year, list, (g) => espn.fetchGame(league, g, statKeys));
  await ensureParticipation(league, season.year, games, teams);
  await ensureTeamTotals(league, season.year, games).catch((e) => log(`  ! ${league} time of possession: ${e.message}`));
  const missing = list.filter((g) => !games.some((x) => x.id === g.id)).map((g) => ({ id: g.id, d: g.date, h: g.home, a: g.away }));
  const skill = league === 'nfl' ? [...new Set(games.flatMap((g) => g.rows.filter((r) => r.s.passAtt + r.s.rushAtt + r.s.targets > 0).map((r) => r.id)))] : [];
  const rosters = await espn.fetchRosters(league, teams, CACHE, skill);
  const slate = await espn.fetchSlate(league, season, teams);
  season.state = seasonState(games, slate);
  const history = buildHistory(league, { season, teams, games, positions: league === 'nfl' ? rosters.pos : null, currentTeams: rosters.team, rosterStatus: rosters.status, missing });
  const injuries = await espn.fetchInjuries(league).catch((e) => { log(`  ! ${league} injuries: ${e.message}`); return []; });
  // Who plays whom over the next 10 days, past the slate too (the NFL slate is one week). Never fails the run.
  const up = await espn.fetchUpcoming(league, season, teams, slate, CACHE).catch((e) => { log(`  ! ${league} upcoming games: ${e.message}`); return { games: [], requests: 0, failed: 0, pending: 0 }; });
  if (up.failed || up.pending) log(`  ${league} upcoming games: ${up.failed} of ${up.requests} request(s) failed, ${up.pending} schedule unit(s) still to download (two per run)`);
  return { history, live: { slate, upcoming: up.games, next: null, injuries }, fetched, failed, listed: list.length };
}

async function runMlb() {
  const season = await mlb.resolveSeason();
  const teams = await mlb.fetchTeams(season.year);
  const list = mlb.listSeasonGames(season).filter((g) => teams[g.home] && teams[g.away]);
  const { games, fetched, failed } = await loadGames('mlb', season.year, list, (g) => mlb.fetchGame(g));
  const currentTeams = await mlb.fetchCurrentTeams(season.year, teams).catch(() => null);
  const history = buildHistory('mlb', { season, teams, games, currentTeams });
  const { games: slate, next } = await mlb.fetchSlate();
  // Game odds come from ESPN and are attached only on an exact team-name + day match.
  const upcoming = slate.filter((g) => g.state !== 'post');
  if (upcoming.length) {
    const days = [...new Set(upcoming.map((g) => etDate(new Date(g.date))))];
    const odds = await espn.fetchOddsByTeamNames('mlb', days).catch(() => []);
    for (const g of upcoming) {
      const hit = odds.filter((o) => normName(o.home) === normName(g.homeName) && normName(o.away) === normName(g.awayName) && Math.abs(Date.parse(o.date) - Date.parse(g.date)) < 6 * 3600000);
      if (hit.length === 1) g.odds = hit[0].odds;
    }
  }
  // Injuries come from ESPN; attach MLB ids by exact normalized name + team.
  const injuries = await espn.fetchInjuries('mlb').catch((e) => { log(`  ! mlb injuries: ${e.message}`); return []; });
  const nameToAbbr = Object.fromEntries(Object.values(teams).map((t) => [normName(t.name), t.abbr]));
  const idByName = new Map();
  for (const grp of Object.values(history.groups)) for (const p of grp.players) idByName.set(`${p.t}|${normName(p.n)}`, p.id);
  for (const i of injuries) { i.team = nameToAbbr[normName(i.teamName)] || null; i.id = idByName.get(`${i.team}|${normName(i.name)}`) || null; }
  const ahead = await mlb.fetchUpcoming(teams).catch((e) => { log(`  ! mlb upcoming games: ${e.message}`); return []; });
  return { history, live: { slate, upcoming: ahead, next, injuries }, fetched, failed, listed: list.length };
}

/** The slate game these teams play at (about) this time: its id, or null. */
function slateGameId(slate, teams, start) {
  const at = Date.parse(start);
  let best = null, gap = Infinity;
  for (const g of slate || []) {
    if (!teams.length || !teams.every((t) => t === g.home || t === g.away)) continue;
    const d = Math.abs(Date.parse(g.date) - at);
    if (d <= 3 * 3600000 && d < gap) { best = g; gap = d; }
  }
  return best ? best.id : null;
}

const summaryLine = async (line) => { if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`).catch(() => {}); };

async function main() {
  const started = Date.now();
  // Loaded lazily so that a broken archive module can never stop the public update when the archive is off.
  let archive = null, archiveCfg = { mode: 'off', why: 'research archive not configured' };
  try { archive = await import('./lib/archive.mjs'); archiveCfg = archive.archiveConfig(process.env, ROOT); } catch (err) { log(`archive: module failed to load (${err.message}); treated as not configured`); }
  // Fail closed: with the archive configured, keep the published data folder as it stands until the archive write succeeds.
  const guard = archive ? await archive.beginPublish(archiveCfg, OUT) : null;
  const meta = (await readJson(join(OUT, 'meta.json'))) || { leagues: {} };
  const lineHist = await loadHist(OUT);
  meta.generatedAt = new Date().toISOString();
  let okCount = 0;
  for (const league of ONLY) {
    const t0 = Date.now();
    try {
      const r = league === 'mlb' ? await runMlb() : await runEspnLeague(league);
      if (!r.history.games.length) throw new Error('no finished games found for the season');
      // A feed that suddenly returns far less than last time has changed shape or is half down:
      // keep the previous good files rather than publish a hollow board.
      const prev = meta.leagues[league];
      const players = Object.values(r.history.groups).reduce((s, g) => s + g.players.length, 0);
      if (!process.env.ALLOW_SHRINK && prev?.season === r.history.season && prev.games && r.history.games.length < prev.games * 0.9) throw new Error(`only ${r.history.games.length} finished games, was ${prev.games}: refusing to replace good data`);
      if (!process.env.ALLOW_SHRINK && prev?.season === r.history.season && prev.players && players < prev.players * 0.7) throw new Error(`only ${players} players, was ${prev.players}: refusing to replace good data`);
      // Prop lines: DraftKings via ESPN (free) plus, if a key is set, more books via The Odds API.
      const dk = await updateEspnProps(league, r.live.slate, CACHE).catch((e) => { log(`  ! ${league} props: ${e.message}`); return { lines: [], check: null, games: 0, errors: 1 }; });
      const extra = await updateLines(league, r.history, CACHE, process.env, { budgetMirror: meta.oddsBudget || null }).catch((e) => { log(`  ! ${league} app lines: ${redact(e.message)}`); return { source: null, updatedAt: null, remaining: null, lines: [], dfs: [], note: null }; });
      const sources = [dk.lines.length ? 'DraftKings (via ESPN)' : null, extra.lines.length ? extra.source : null, (extra.dfs || []).length ? `pick'em apps (${[...new Set(extra.dfs.flatMap((d) => d.apps.map((a) => a.app)))].join(', ')})` : null].filter(Boolean);
      const lines = { sources, updatedAt: new Date().toISOString(), oddsApi: { enabled: Boolean(process.env.ODDS_API_KEY), updatedAt: extra.updatedAt, remaining: extra.remaining, note: extra.note ? redact(extra.note) : null }, check: dk.check, dfs: extra.dfs || [], lines: mergeLines(dk.lines, extra.lines) };
      // Line history: what each book and app hangs, stored only when it changes (closing line = last seen before the start).
      const teamOf = new Map(Object.entries(r.history.groups).flatMap(([g, grp]) => grp.players.map((p) => [`${g}:${p.id}`, p.t])));
      const gidOf = (x) => x.gid || slateGameId(r.live.slate, x.teams?.length ? x.teams : [teamOf.get(`${x.g}:${x.pid}`)].filter(Boolean), x.start);
      const apiAt = Date.parse(extra.updatedAt || '');
      const lh = recordBookLines(lineHist, league, dk.lines, Date.now());
      if (Number.isFinite(apiAt)) {
        recordBookLines(lineHist, league, extra.lines.map((l) => ({ ...l, gid: gidOf(l) })), apiAt);
        recordAppLines(lineHist, league, extra.dfs || [], apiAt, gidOf);
      }
      attachHistory(lineHist, league, lines.lines, lines.dfs, gidOf);
      if (lh.seen) log(`  ${league} line history: ${lh.seen} lines seen, ${lh.changes} new or changed`);
      if (dk.check) log(`  ${league} DraftKings props: ${dk.games} games, ${dk.lines.length} lines (over/under order check: ${dk.check.agree} agree, ${dk.check.disagree} disagree of ${dk.check.pairs} pairs; errors ${dk.errors})`);
      if (dk.check && dk.check.disagree > Math.max(2, dk.check.agree * 0.05)) log(`  !! ${league}: over/under order check is failing — prices may be on the wrong side`);
      const last = r.history.games.at(-1);
      await writeJson(join(OUT, `${league}.json`), r.history);
      await writeJson(join(OUT, `${league}-live.json`), { league, generatedAt: new Date().toISOString(), state: r.history.state, season: r.history.season, ...r.live, lines });
      meta.leagues[league] = {
        ok: true, error: null, updatedAt: new Date().toISOString(), season: r.history.season, state: r.history.state,
        games: r.history.games.length, gamesListed: r.listed, gamesMissing: r.failed,
        players,
        lastGame: last.d, slate: r.live.slate.length, injuries: r.live.injuries.length, propLines: lines.lines.length,
      };
      okCount++;
      log(`${league}: ${r.history.games.length}/${r.listed} games (${r.fetched} downloaded, ${r.failed} missing), ${meta.leagues[league].players} players, slate ${r.live.slate.length}, upcoming ${r.live.upcoming.length}, injuries ${r.live.injuries.length}, lines ${lines.lines.length} — ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (err) {
      // Keep the previous good files for this league; just record the failure.
      meta.leagues[league] = { ...(meta.leagues[league] || {}), ok: false, error: redact(String(err.message || err)), failedAt: new Date().toISOString() };
      log(`${league}: FAILED (previous files kept) — ${redact(err.stack || err)}`);
    }
  }
  meta.oddsApi = Boolean(process.env.ODDS_API_KEY);
  // The Odds API budget is mirrored here (and so on the published site) so that a lost cache
  // cannot make a later run forget what was already spent or pulled today.
  const budget = await loadBudget(CACHE, Date.now(), meta.oddsBudget || null);
  meta.oddsBudget = budget;
  if (meta.oddsApi) log(`odds api: ${budget.remaining ?? '?'} credits left, ${budget.spent} spent today (day allowance ${budget.remaining === null ? '?' : dayAllowance(budget.remaining + budget.spent, Date.now())}), pulled ${JSON.stringify(budget.pulled)}`);
  await writeJson(join(OUT, 'meta.json'), meta);
  // Track record: record today's suggested plays, grade finished ones. Never fails the update.
  try {
    const { runTrack } = await import('./lib/track.mjs'); // loaded here so a broken tracker cannot stop the update
    const t = await runTrack({ dataDir: OUT, picksDir: join(ROOT, 'picks'), log, lineHist });
    const a = t.out.summary.overall.all;
    log(`track: recorded ${Object.entries(t.recorded).map(([k, v]) => `${k} ${v}`).join(', ')}; ${t.graded} newly graded; all-time ${a.wins}-${a.losses}-${a.pushes}`);
  } catch (err) {
    log(`track: FAILED (update continues) — ${err.stack || err}`);
  }
  // Private research archive (off unless ARCHIVE_REPO + ARCHIVE_TOKEN are set). Counts and a status word only are logged.
  let archiveFailed = false;
  if (!archive) log('research archive not configured');
  else {
    const r = await archive.finishPublish(guard, () => archive.runArchive(archiveCfg, { dataDir: OUT, lineHist, log, budget }), archiveCfg);
    archiveFailed = r.failed;
    if (r.failed) {
      console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARNING: '}Research archive write failed (${r.message}). This run's new picks were NOT published or recorded: the site and track record stay as they were, and the next run tries again.`);
      await summaryLine('archive: FAILED - this run published nothing new; the next run retries');
    } else if (r.result.status !== 'off') {
      meta.archive = { status: r.result.status, records: r.result.records, integrity: r.result.integrity, at: new Date().toISOString() };
      await summaryLine(r.result.status === 'written' ? `archive: written, ${r.result.records} records, integrity ok` : 'archive: nothing new to record, integrity ok');
    } else delete meta.archive;
  }
  if (!archiveFailed) {
    // Housekeeping last, after the track record and the archive have read the full line history.
    const c = compactHist(lineHist);
    await saveHist(OUT, lineHist);
    await writeJson(join(OUT, 'meta.json'), meta);
    if (c.dropped || c.cut) log(`line history: ${c.cut} started game(s) cut to first + closing, ${c.dropped} old game(s) dropped`);
  }
  log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s — ${httpStats.requests} requests, ${(httpStats.bytes / 1e6).toFixed(1)} MB, ${httpStats.retries} retries`);
  if (!okCount) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
