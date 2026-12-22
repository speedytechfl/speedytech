// The schedule past the slate ("upcoming"): the pipeline that lists it, from recorded ESPN
// scoreboard answers, and the page code that falls back to it for a team's next game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeEvent, upcomingUnits, upcomingList, fetchUpcoming } from '../scripts/lib/espn.mjs';
import * as mlb from '../scripts/lib/mlb.mjs';
import { checkLeague } from '../scripts/lib/ledger.mjs';
import { LEAGUES, statIndexOf } from '../site/lib/markets.js';
import * as D from '../site/lib/data.js';
import * as R from '../site/lib/recap.js';
import * as A from '../site/lib/account.js';

const REC = JSON.parse(await readFile(new URL('./fixtures/espn-upcoming.json', import.meta.url), 'utf8'));
const NOW = Date.parse(REC.recordedAt); // Tue 2026-12-22 00:35 ET: Monday night is over, ESPN still shows week 15
const DAY = 86400000;
/** abbr -> { id }, from every team that appears in a league's recorded answers. */
const teamsOf = (lg) => Object.fromEntries(Object.values(REC[lg]).flatMap((b) => b.events).flatMap((e) => e.competitions[0].competitors).map((c) => [c.team.abbreviation, { id: String(c.team.id), abbr: c.team.abbreviation }]));
const slateOf = (lg, teams) => REC[lg].current.events.map((e) => normalizeEvent(e, teams));
/** A stand-in for getJson: answers a scoreboard query from the recording and counts the calls. */
function recorded(lg, { fail = () => false } = {}) {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (fail(url)) throw new Error('HTTP 503');
    const week = url.match(/dates=(\d{4})&seasontype=(\d)&week=(\d+)/), day = url.match(/dates=(\d{8})&/);
    return REC[lg][week ? `${week[1]}-${week[2]}-${week[3]}` : day[1]] || { events: [] };
  };
  return { calls, fetchJson };
}
const cacheDir = () => mkdtemp(join(tmpdir(), 'ssp-upc-'));

test('upcomingUnits (NFL): the weeks past the one ESPN shows that fall inside the next 10 days', () => {
  const cur = REC.nfl.current;
  assert.equal(cur.week.number, 15);
  // Week 15 is the slate (already in hand); weeks 16 and 17 overlap Dec 22 - Jan 1.
  assert.deepEqual(upcomingUnits('nfl', cur, NOW, 10).map((u) => u.key), ['2026-2-16', '2026-2-17']);
  assert.equal(upcomingUnits('nfl', cur, NOW, 10)[0].query, 'scoreboard?dates=2026&seasontype=2&week=16&limit=200');
  // Once ESPN has turned to week 16, only week 17 is left to ask for: one request.
  const rolled = { ...cur, week: { number: 16 } };
  assert.deepEqual(upcomingUnits('nfl', rolled, NOW + 2 * DAY, 10).map((u) => u.key), ['2026-2-17']);
  // The last regular-season week reaches into the postseason calendar.
  assert.deepEqual(upcomingUnits('nfl', { ...cur, week: { number: 18 } }, Date.parse('2027-01-08T12:00Z'), 10).map((u) => u.key), ['2026-3-1']);
  // Off season, or an answer without a calendar: nothing to ask for.
  assert.deepEqual(upcomingUnits('nfl', cur, Date.parse('2027-04-01T12:00Z'), 10), []);
  assert.deepEqual(upcomingUnits('nfl', {}, NOW, 10), []);
  assert.deepEqual(upcomingUnits('nfl', null, NOW, 10), []);
});

test('upcomingUnits (NBA): the days after the slate, without the days the calendar has no games on', () => {
  const keys = upcomingUnits('nba', REC.nba.current, NOW, 10).map((u) => u.key);
  // The slate covers Dec 21-24 (ET days -1..2). Dec 24 has no games, and it is not asked for either way.
  assert.deepEqual(keys, ['20261225', '20261226', '20261227', '20261228', '20261229', '20261230', '20261231', '20270101']);
  assert.equal(upcomingUnits('nba', REC.nba.current, NOW, 10)[0].query, 'scoreboard?dates=20261225&limit=200');
  assert.deepEqual(upcomingUnits('nba', REC.nba.current, NOW - 3 * DAY, 10).map((u) => u.key).includes('20261224'), false);
});

test('fetchUpcoming (NFL, the Tuesday after Monday night): next week\'s games, two requests, then none', async () => {
  const teams = teamsOf('nfl'), slate = slateOf('nfl', teams), dir = await cacheDir();
  assert.ok(slate.length === 16 && slate.every((g) => g.state === 'post'), 'the slate is the week that just ended');
  const season = { currentScoreboard: REC.nfl.current };
  const net = recorded('nfl');
  const r = await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW, fetchJson: net.fetchJson });
  assert.equal(net.calls.length, 2);
  assert.deepEqual([r.requests, r.failed, r.pending], [2, 0, 0]);
  // All 16 games of week 16, and the week 17 games that start within 10 days.
  const w16 = REC.nfl['2026-2-16'].events.map((e) => e.id), w17 = REC.nfl['2026-2-17'].events.filter((e) => Date.parse(e.date) <= NOW + 10 * DAY).map((e) => e.id);
  assert.equal(w16.length, 16);
  assert.deepEqual(r.games.map((g) => g.id).sort(), [...w16, ...w17].sort());
  for (const g of r.games) {
    assert.deepEqual(Object.keys(g), ['id', 'date', 'home', 'away']);
    assert.ok(typeof g.id === 'string' && teams[g.home] && teams[g.away] && Date.parse(g.date) > NOW && Date.parse(g.date) <= NOW + 10 * DAY);
    assert.ok(!slate.some((s) => s.id === g.id), 'none of them is on the slate');
  }
  assert.deepEqual(r.games.map((g) => g.date), r.games.map((g) => g.date).sort(), 'soonest first');
  assert.deepEqual(r.games[0], { id: '401873140', date: '2026-12-25T01:15Z', home: 'PHI', away: 'HOU' });
  assert.ok(r.games.some((g) => g.home === 'KC' && g.away === 'SF' && g.date === '2026-12-27T21:25Z'));
  // Every team has a next game again.
  for (const t of Object.keys(teams)) assert.ok(r.games.some((g) => g.home === t || g.away === t), `${t} has a game`);

  // The next run, inside six hours: the cache answers, no request.
  const again = await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW + 3600000, fetchJson: net.fetchJson });
  assert.equal(net.calls.length, 2);
  assert.equal(again.requests, 0);
  assert.deepEqual(again.games, r.games);
  // Six hours on: both weeks are asked for again.
  await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW + 7 * 3600000, fetchJson: net.fetchJson });
  assert.equal(net.calls.length, 4);
});

test('fetchUpcoming: ESPN down means an empty list (or the cached one), never an error', async () => {
  const teams = teamsOf('nfl'), slate = slateOf('nfl', teams), season = { currentScoreboard: REC.nfl.current };
  const down = recorded('nfl', { fail: () => true });
  const cold = await fetchUpcoming('nfl', season, teams, slate, await cacheDir(), { now: NOW, fetchJson: down.fetchJson });
  assert.deepEqual(cold, { games: [], requests: 2, failed: 2, pending: 2 });
  // With a cache from an earlier run, a failed refresh keeps what it holds.
  const dir = await cacheDir();
  const ok = await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW, fetchJson: recorded('nfl').fetchJson });
  const later = await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW + 7 * 3600000, fetchJson: down.fetchJson });
  assert.equal(later.failed, 2);
  assert.deepEqual(later.games, ok.games.filter((g) => Date.parse(g.date) > NOW + 7 * 3600000));
  // One week failing does not lose the other.
  const half = await fetchUpcoming('nfl', season, teams, slate, await cacheDir(), { now: NOW, fetchJson: recorded('nfl', { fail: (u) => u.includes('week=17') }).fetchJson });
  assert.deepEqual([half.failed, half.pending, half.games.length], [1, 1, 16]);
  // A blank answer does not wipe a week we already hold.
  const blank = await fetchUpcoming('nfl', season, teams, slate, dir, { now: NOW + 8 * 3600000, fetchJson: async () => ({ events: [] }) });
  assert.equal(blank.games.length, ok.games.length);
  // No season object at all (a caller that could not resolve it): still a list.
  assert.deepEqual((await fetchUpcoming('nfl', null, teams, slate, await cacheDir(), { now: NOW, fetchJson: down.fetchJson })).games, []);
});

test('fetchUpcoming (NBA): the slate\'s own games cost nothing; days past it arrive two per run, nearest first', async () => {
  const teams = teamsOf('nba'), dir = await cacheDir(), season = { currentScoreboard: REC.nba.current };
  // A slate the way fetchSlate builds it, with Christmas Day standing in for a day it covers.
  const tip = (id, date, home, away, state = 'pre') => ({ id, date, type: 2, state, statusName: state === 'pre' ? 'STATUS_SCHEDULED' : 'STATUS_FINAL', home, away });
  const [a, b, c, d] = Object.keys(teams);
  const slate = [tip('s1', '2026-12-21T00:00Z', a, b, 'post'), tip('s2', '2026-12-23T00:00Z', a, c), tip('s3', '2026-12-24T00:30Z', b, d)];
  const net = recorded('nba');
  const r1 = await fetchUpcoming('nba', season, teams, slate, dir, { now: NOW, fetchJson: net.fetchJson });
  assert.deepEqual(net.calls.map((u) => u.match(/dates=(\d+)/)[1]), ['20261225', '20261226']);
  assert.deepEqual([r1.requests, r1.pending], [2, 6]);
  assert.deepEqual(r1.games.slice(0, 2).map((g) => g.id), ['s2', 's3'], 'unstarted slate games lead the list; the finished one is left out');
  assert.equal(r1.games.length, 2 + REC.nba[20261225].events.length + REC.nba[20261226].events.length);
  const r2 = await fetchUpcoming('nba', season, teams, slate, dir, { now: NOW + 600000, fetchJson: net.fetchJson });
  assert.deepEqual(net.calls.slice(2).map((u) => u.match(/dates=(\d+)/)[1]), ['20261227', '20261228']);
  assert.equal(r2.pending, 4);
  for (let i = 0; i < 2; i++) await fetchUpcoming('nba', season, teams, slate, dir, { now: NOW + 600000 * (i + 2), fetchJson: net.fetchJson });
  const r5 = await fetchUpcoming('nba', season, teams, slate, dir, { now: NOW + 3000000, fetchJson: net.fetchJson });
  assert.deepEqual([net.calls.length, r5.requests, r5.pending], [8, 0, 0], 'four runs fill a lost cache, then it is quiet');
  // A larger allowance is there for a caller that wants the whole window at once.
  const all = recorded('nba');
  await fetchUpcoming('nba', season, teams, slate, await cacheDir(), { now: NOW, fetchJson: all.fetchJson, maxFetch: 20 });
  assert.equal(all.calls.length, 8);
});

test('upcomingList: only scheduled, counted games inside the window; the first mention of a game decides', () => {
  const g = (id, date, o = {}) => ({ id, date, type: 2, state: 'pre', statusName: 'STATUS_SCHEDULED', home: 'AAA', away: 'BBB', odds: { total: 44.5 }, venue: 'Somewhere', ...o });
  const iso = (days) => new Date(NOW + days * DAY).toISOString();
  const out = upcomingList([
    g('live', iso(-0.05), { state: 'in' }), g('done', iso(-1), { state: 'post' }), g('late', iso(11)), g('edge', iso(10)),
    g('ppd', iso(2), { statusName: 'STATUS_POSTPONED' }), g('pre', iso(3), { type: 1 }), g('b', iso(4)), g('a', iso(4)), g('soon', iso(1)),
    g('started', iso(1), { state: 'in' }), g('started', iso(1)), // the slate says it has started; an older cached copy disagrees
    g('soon', iso(5)), // a second copy of a listed game is ignored
    g('past', iso(-0.01)), // scheduled, but its start time has passed
  ], NOW, 10);
  assert.deepEqual(out.map((x) => x.id), ['soon', 'a', 'b', 'edge']);
  assert.deepEqual(out[0], { id: 'soon', date: iso(1), home: 'AAA', away: 'BBB' }, 'four fields: no odds, venue or state');
  assert.deepEqual(upcomingList([], NOW), []);
});

test('mlb.fetchUpcoming: one schedule request; exhibitions, postponed and started games are left out', async () => {
  const teams = { NYY: {}, BOS: {}, TOR: {} };
  const gm = (gamePk, gameDate, home, away, o = {}) => ({ gamePk, gameDate, gameType: 'R', status: { abstractGameState: 'Preview', detailedState: 'Scheduled' }, teams: { home: { team: { abbreviation: home } }, away: { team: { abbreviation: away } } }, ...o });
  const now = Date.parse('2026-07-10T12:00Z'), calls = [];
  const fetchJson = async (url) => { calls.push(url); return { dates: [
    { games: [gm(1, '2026-07-10T23:05:00Z', 'NYY', 'BOS'), gm(2, '2026-07-10T11:00:00Z', 'TOR', 'BOS'), gm(3, '2026-07-10T17:00:00Z', 'TOR', 'NYY', { status: { abstractGameState: 'Live', detailedState: 'In Progress' } })] },
    { games: [gm(4, '2026-07-11T23:05:00Z', 'BOS', 'NYY', { status: { abstractGameState: 'Preview', detailedState: 'Postponed' } }), gm(5, '2026-07-14T00:00:00Z', 'AL', 'NL', { gameType: 'A' }), gm(6, '2026-07-12T17:35:00Z', 'TOR', 'XXX'), gm(7, '2026-07-12T17:35:00Z', 'BOS', 'TOR'), gm(1, '2026-07-10T23:05:00Z', 'NYY', 'BOS')] },
  ] }; };
  const out = await mlb.fetchUpcoming(teams, { now, fetchJson });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /schedule\?sportId=1&startDate=2026-07-10&endDate=2026-07-20&hydrate=team$/);
  assert.deepEqual(out, [{ id: '1', date: '2026-07-10T23:05:00Z', home: 'NYY', away: 'BOS' }, { id: '7', date: '2026-07-12T17:35:00Z', home: 'BOS', away: 'TOR' }]);
  assert.deepEqual(await mlb.fetchUpcoming(teams, { now, fetchJson: async () => ({}) }), []); // off season
  await assert.rejects(mlb.fetchUpcoming(teams, { now, fetchJson: async () => { throw new Error('HTTP 503'); } })); // the caller turns this into []
});

test('checkLeague: a live file with or without an upcoming list passes; one that is not a list does not', () => {
  const teams30 = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`T${i}`, { abbr: `T${i}` }]));
  const history = { league: 'nfl', teams: teams30, games: [{ id: '1' }], groups: { all: { stats: [], players: [{ id: '1' }] } } };
  const live = { slate: [], injuries: [], lines: { lines: [], dfs: [] } };
  assert.deepEqual(checkLeague('nfl', history, live), [], 'a file from before the key existed');
  assert.deepEqual(checkLeague('nfl', history, { ...live, upcoming: [] }), []);
  assert.deepEqual(checkLeague('nfl', history, { ...live, upcoming: [{ id: '1', date: '2026-12-25T01:15Z', home: 'PHI', away: 'HOU' }] }), []);
  assert.match(checkLeague('nfl', history, { ...live, upcoming: { 1: {} } })[0], /unreadable upcoming list/);
});

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------
const soon = (h) => new Date(Date.now() + h * 3600000).toISOString();
const liveOf = (o = {}) => ({ slate: [], injuries: [], lines: { lines: [] }, injuryById: new Map(), gameById: new Map((o.slate || []).map((g) => [g.id, g])), linesByPlayer: new Map(), ...o });

test('nextGameFor: the slate first; with nothing left on the slate, the first game of the schedule past it', () => {
  const upcoming = [
    { id: '901', date: soon(150), home: 'KC', away: 'DEN' }, // a later game listed first: order must not matter
    { id: '900', date: soon(70), home: 'SF', away: 'KC' },
    { id: '902', date: soon(72), home: 'DAL', away: 'NYG' },
    { id: '903', date: soon(-2), home: 'KC', away: 'LV' }, // the file is a little old and this one has started
  ];
  // Monday night is over: the whole slate is final.
  const done = [{ id: '1', date: soon(-30), home: 'KC', away: 'BUF', state: 'post', odds: { spread: -3 }, venue: 'Arrowhead' }];
  const live = liveOf({ slate: done, upcoming });
  assert.deepEqual(D.nextGameFor(live, 'KC'), { id: '900', date: upcoming[1].date, home: 'SF', away: 'KC', state: 'pre', upcoming: true });
  assert.deepEqual(D.nextGameFor(live, 'NYG'), { id: '902', date: upcoming[2].date, home: 'DAL', away: 'NYG', state: 'pre', upcoming: true });
  assert.equal(D.nextGameFor(live, 'BUF'), null, 'no game on either list');
  // A slate game that is not finished always wins, and comes back as the slate's own object.
  const tonight = { id: '2', date: soon(3), home: 'KC', away: 'LAC', state: 'pre', odds: { spread: -7 } };
  assert.equal(D.nextGameFor(liveOf({ slate: [...done, tonight], upcoming }), 'KC'), tonight);
  const playing = { id: '3', date: soon(-1), home: 'LAC', away: 'KC', state: 'in' };
  assert.equal(D.nextGameFor(liveOf({ slate: [playing], upcoming }), 'KC'), playing);
  // A file written before the key existed, and one where the request failed.
  assert.equal(D.nextGameFor(liveOf({ slate: done }), 'KC'), null);
  assert.equal(D.nextGameFor(liveOf({ slate: done, upcoming: [] }), 'KC'), null);
  assert.equal(D.upcomingGameFor(null, 'KC'), null);
});

/** An NFL history the way loadHistory builds it (the helper data.test.mjs uses): AAA plays OPP every week. */
function league(nGames, players) {
  const STATS = LEAGUES.nfl.groups.all.stats;
  const games = Array.from({ length: nGames }, (_, i) => ({ id: `g${i}`, d: `2026-09-${String(i + 1).padStart(2, '0')}T17:00Z`, t: 2, h: i % 2 ? 'OPP' : 'AAA', a: i % 2 ? 'AAA' : 'OPP', hs: 20, as: 17 }));
  const grp = { stats: STATS, players: Object.entries(players).map(([n, p], k) => ({ id: String(k + 1), n, t: 'AAA', p: p.pos, g: p.games.map((g) => [g.gi, g.gi % 2 ? 0 : 1, 1, ...STATS.map((x) => g[x] || 0)]) })) };
  const h = { league: 'nfl', games, groups: { all: grp }, dvp: {}, dvpTeams: 32, teams: {}, cfg: LEAGUES.nfl };
  h.marketByKey = Object.fromEntries(h.cfg.markets.map((m) => [m.key, m]));
  grp.idx = statIndexOf(grp);
  h.players = { all: new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: 'all', _series: {} })])) };
  h.teamLast = { AAA: nGames - 1, OPP: nGames - 1 };
  return h;
}

test('a board row on an upcoming game: opponent, home/away and splits, and no reason that needs odds or weather', () => {
  const h = league(10, { WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 9, rec: 6, recYds: 60 + gi * 4 })) } });
  const live = liveOf({ slate: [{ id: 'g9', date: soon(-30), home: 'OPP', away: 'AAA', state: 'post' }], upcoming: [{ id: '77', date: soon(90), home: 'OPP', away: 'AAA' }] });
  const rows = D.referenceRows(h, live, 'recYds');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(row.game, { id: '77', date: live.upcoming[0].date, home: 'OPP', away: 'AAA', state: 'pre', upcoming: true });
  assert.deepEqual([row.opp, row.isHome, row.reference], ['OPP', false, true]);
  assert.equal(row.split.hits + row.split.misses + row.split.pushes, 5, 'the home/away split is his away games');
  assert.equal(row.vsOpp.hits + row.vsOpp.misses + row.vsOpp.pushes, 10);
  for (const key of ['blowout', 'total', 'weather', 'market']) assert.equal(row.why.list.find((x) => x.key === key), undefined, `no "${key}" reason without odds or a forecast`);
  assert.ok(['over', 'under', 'none'].includes(row.lean));
  assert.equal(D.isInactive(row), false);
  // The same player with no game on either list: the row is still built, with no opponent (as before).
  const bare = D.referenceRows(h, liveOf({ slate: live.slate }), 'recYds')[0];
  assert.deepEqual([bare.game, bare.opp, bare.isHome, bare.vsOpp, bare.split], [null, null, null, null, null]);
  // slateOnly keeps its meaning: "has a next game".
  assert.equal(D.referenceRows(h, liveOf({ slate: live.slate }), 'recYds', { slateOnly: true }).length, 0);
  assert.equal(D.referenceRows(h, live, 'recYds', { slateOnly: true }).length, 1);
});

test('recap: the next opponent comes from the schedule past the slate when the slate has none', () => {
  const live = { slate: [{ id: 's0', home: 'AAA', away: 'OPP', date: '2026-12-21T18:00Z', state: 'post' }],
    upcoming: [{ id: 'u2', home: 'ZZZ', away: 'AAA', date: '2027-01-03T18:00Z' }, { id: 'u1', home: 'AAA', away: 'YYY', date: '2026-12-27T18:00Z' }, { id: 'u0', home: 'OPP', away: 'XXX', date: '2026-12-21T17:00Z' }] };
  assert.deepEqual(R.nextOpponent(live, 'AAA', '2026-12-21T18:00Z'), { id: 'u1', opp: 'YYY', home: true, date: '2026-12-27T18:00Z', upcoming: true });
  assert.equal(R.nextOpponent(live, 'OPP', '2026-12-21T18:00Z'), null, 'a listed game that is not after this one is not "next"');
  // The slate's game wins when it has one.
  const both = { slate: [...live.slate, { id: 's1', home: 'QQQ', away: 'AAA', date: '2026-12-24T18:00Z', state: 'pre' }], upcoming: live.upcoming };
  assert.deepEqual(R.nextOpponent(both, 'AAA', '2026-12-21T18:00Z'), { id: 's1', opp: 'QQQ', home: false, date: '2026-12-24T18:00Z' });
});

test('free visitors: a game past the slate is not locked (no lines yet); slate locking is unchanged', () => {
  const slate = [{ id: '1', date: soon(2), state: 'pre', home: 'AAA', away: 'BBB' }, { id: '2', date: soon(5), state: 'pre', home: 'CCC', away: 'DDD' }];
  const upcoming = [{ id: '9', date: soon(80), home: 'EEE', away: 'FFF' }];
  const free = { slate, upcoming, access: { tier: 'free', freeGameIds: ['1'], lockedGameIds: ['2'] } };
  const far = D.nextGameFor(liveOf(free), 'EEE');
  assert.equal(far.upcoming, true);
  assert.equal(A.gameIsLocked(free, far), false);
  assert.equal(A.gameIsLocked(free, slate[0]), false, 'the free game');
  assert.equal(A.gameIsLocked(free, slate[1]), true);
  assert.equal(A.gameIsLocked(free, null), false, 'a row with no next game at all has nothing to lock');
  // The slate's locked set, and so every count and tile built on it, does not grow.
  assert.deepEqual([...A.lockedGames(free)], ['2']);
  assert.deepEqual(A.freeGames(free).map((g) => g.id), ['1']);
  // Premium, and the static site without accounts: nothing is locked.
  assert.equal(A.gameIsLocked({ slate, upcoming, access: { tier: 'premium' } }, far), false);
  assert.equal(A.gameIsLocked({ slate, upcoming }, far), false);
});
