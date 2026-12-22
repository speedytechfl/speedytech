// NFL team totals: time of possession and offensive plays, from ESPN's summary to the history file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { clockSeconds, nflTeamTotals, fetchTeamTotals, teamTotalsDue, TOTALS_PER_RUN } from '../scripts/lib/espn.mjs';
import { buildHistory } from '../scripts/lib/build.mjs';
import { checkLeague } from '../scripts/lib/ledger.mjs';
import { LEAGUES } from '../site/lib/markets.js';

// NE at SEA, 2026-09-10 (event 401872656), trimmed to the header's teams and boxscore.teams.
const summary = JSON.parse(await readFile(new URL('./fixtures/espn-nfl-summary-teams.json', import.meta.url), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

test('clockSeconds: minutes:seconds only', () => {
  assert.equal(clockSeconds('34:17'), 2057);
  assert.equal(clockSeconds('25:43'), 1543);
  assert.equal(clockSeconds('0:59'), 59);
  assert.equal(clockSeconds('36:51'), 2211);
  for (const bad of ['', null, undefined, '34', '34:7', '34:61', '-', 'abc', '1:02:03', 2057]) assert.equal(clockSeconds(bad), null);
});

test('nflTeamTotals: a recorded summary gives [home, away] seconds of possession and plays', () => {
  assert.deepEqual(nflTeamTotals(summary.boxscore), { tp: [1543, 2057], pl: [48, 67] }); // SEA (home) 25:43, 48 plays; NE 34:17, 67 plays
});

test('nflTeamTotals: the home side is taken from the header when the box score does not say', () => {
  const box = clone(summary.boxscore);
  for (const t of box.teams) delete t.homeAway;
  assert.deepEqual(nflTeamTotals(box, { SEA: 1, NE: 0 }), { tp: [1543, 2057], pl: [48, 67] });
  assert.deepEqual(nflTeamTotals(box), {}); // no way to tell the sides: nothing, not a guess
});

test('nflTeamTotals: a figure missing for one team leaves the whole pair out; the other pair is kept', () => {
  const box = clone(summary.boxscore);
  box.teams[0].statistics = box.teams[0].statistics.filter((s) => s.name !== 'possessionTime');
  assert.deepEqual(nflTeamTotals(box), { pl: [48, 67] });
  const odd = clone(summary.boxscore);
  odd.teams[1].statistics.find((s) => s.name === 'possessionTime').displayValue = '-';
  odd.teams[1].statistics.find((s) => s.name === 'possessionTime').value = '-';
  odd.teams[1].statistics.find((s) => s.name === 'totalOffensivePlays').displayValue = '';
  odd.teams[1].statistics.find((s) => s.name === 'totalOffensivePlays').value = '-';
  assert.deepEqual(nflTeamTotals(odd), {});
  for (const empty of [null, undefined, {}, { teams: [] }, { teams: [{ homeAway: 'home' }] }]) assert.deepEqual(nflTeamTotals(empty), {});
});

test('nflTeamTotals: the numeric value is used when the display text is not a clock', () => {
  const box = clone(summary.boxscore);
  for (const t of box.teams) t.statistics.find((s) => s.name === 'possessionTime').displayValue = '';
  assert.deepEqual(nflTeamTotals(box).tp, [1543, 2057]);
});

test('fetchTeamTotals: one summary request per game; a failed request throws (the caller tries again later)', async () => {
  const urls = [];
  const t = await fetchTeamTotals('nfl', '401872656', async (url) => { urls.push(url); return summary; });
  assert.deepEqual(t, { tp: [1543, 2057], pl: [48, 67] });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /football\/nfl\/summary\?event=401872656$/);
  await assert.rejects(fetchTeamTotals('nfl', '1', async () => { throw new Error('HTTP 503'); }));
  assert.deepEqual(await fetchTeamTotals('nfl', '1', async () => ({})), {});
});

test('teamTotalsDue: only games without the field, newest first, capped per run, and not asked again for six hours', () => {
  const now = Date.parse('2026-12-22T00:00:00Z'), H = 3600000;
  const games = Array.from({ length: 224 }, (_, i) => ({ id: String(1000 + i), date: new Date(now - (224 - i) * 12 * H).toISOString() }));
  assert.equal(TOTALS_PER_RUN, 40);
  let due = teamTotalsDue(games, now);
  assert.equal(due.length, 40);
  assert.equal(due[0].id, '1223'); // the most recent game first
  // Six runs fill a warm cache of 224 games; the seventh has nothing to do.
  let runs = 0;
  while ((due = teamTotalsDue(games, now)).length) { for (const g of due) { g.tp = [1800, 1800]; g.ttAt = now; } runs++; }
  assert.equal(runs, 6);
  assert.equal(games.filter((g) => g.tp).length, 224);
  // A game that was asked and had nothing waits six hours; a failed burst does not block the games behind it.
  const stuck = [{ id: '1', date: '2026-12-01T18:00Z', ttAt: now - H }, { id: '2', date: '2026-12-02T18:00Z', ttAt: now - 7 * H }, { id: '3', date: '2026-12-03T18:00Z' }, { id: '4', date: '2026-12-04T18:00Z', tp: [1700, 1900] }];
  assert.deepEqual(teamTotalsDue(stuck, now).map((g) => g.id), ['3', '2']);
  assert.deepEqual(teamTotalsDue(stuck, now, 1).map((g) => g.id), ['3']);
  assert.deepEqual(teamTotalsDue(stuck, now, 0), []);
});

test('buildHistory: tp and pl go on the NFL game record when both numbers are there, and are left out otherwise', () => {
  const teams = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`T${i}`, { id: String(i), abbr: `T${i}`, name: `Team ${i}` }]));
  const s = Object.fromEntries(LEAGUES.nfl.groups.all.stats.map((k) => [k, 0]));
  const row = (id, team, side) => ({ g: 'all', id, name: `P${id}`, team, side, pos: 'WR', st: 0, s: { ...s, rec: 3, recYds: 40, targets: 5 } });
  const game = (id, extra) => ({ id, date: `2026-09-1${id}T17:00Z`, type: 2, home: 'T0', away: 'T1', hs: 20, as: 17, rows: [row('1', 'T0', 1), row('2', 'T1', 0)], part: null, ...extra });
  const h = buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams, games: [
    game('1', { tp: [1543, 2057], pl: [48, 67], ttAt: 5 }),
    game('2', {}),
    game('3', { tp: [1543, null], pl: [48] }),
    game('4', { tp: [1800, 1800] }),
    game('5', { tp: ['25:43', '34:17'], pl: [0, 67] }),
  ] });
  assert.deepEqual(h.games[0].tp, [1543, 2057]);
  assert.deepEqual(h.games[0].pl, [48, 67]);
  assert.equal('ttAt' in h.games[0], false); // cache bookkeeping stays in the cache
  for (const i of [1, 2, 4]) { assert.equal('tp' in h.games[i], false); assert.equal('pl' in h.games[i], false); }
  assert.deepEqual(h.games[3].tp, [1800, 1800]);
  assert.equal('pl' in h.games[3], false);
  // The pre-publish check takes the file with the new fields.
  assert.deepEqual(checkLeague('nfl', h, { slate: [], injuries: [], lines: { lines: [], dfs: [] } }), []);
  // Other leagues never carry them.
  const nba = buildHistory('nba', { season: { label: '2026-27', state: 'in-season' }, teams, games: [{ id: '9', date: '2026-12-01T00:00Z', type: 2, home: 'T0', away: 'T1', hs: 100, as: 90, rows: [], tp: [1, 2], pl: [3, 4] }] });
  assert.equal('tp' in nba.games[0], false);
});
