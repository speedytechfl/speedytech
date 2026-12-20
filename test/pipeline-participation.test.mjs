// Who played: ESPN game rosters -> explicit zero rows in the NFL game logs, five-way
// participation, and the same question for NBA box scores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRoster, fetchParticipation, partOk, nbaRows, nflRows, PART_VERSION } from '../scripts/lib/espn.mjs';
import { buildHistory, PART_DAYS } from '../scripts/lib/build.mjs';
import { LEAGUES } from '../site/lib/markets.js';

const entry = (playerId, o = {}) => ({ playerId, didNotPlay: false, valid: true, starter: false, ...o });
/** A full game roster: four named entries plus filler so that it passes the "full roster" size check. */
const roster = (named) => [...named, ...Array.from({ length: 44 }, (_, i) => entry(9000 + i, { didNotPlay: true }))];

test('classifyRoster: played needs BOTH flags; reserve-list entries are did-not-play; contradictions are unknown', () => {
  const r = classifyRoster(roster([
    entry(1, { starter: true }), // started
    entry(2), // played off the bench
    entry(3, { didNotPlay: true }), // inactive
    entry(4, { valid: false }), // "did not play: false" but not valid and no statistics: reserve / practice squad (1,018 in 2026, none in a box score)
    entry(5, { valid: false, statistics: { $ref: 'x' } }), // not valid but has a statistics record: cannot tell
    entry(6, { didNotPlay: undefined }), // flag missing: cannot tell
    { playerId: 0, didNotPlay: false, valid: true }, // a placeholder, not a player
  ]));
  assert.deepEqual(r.p, ['1', '2']);
  assert.deepEqual(r.s, ['1']);
  assert.deepEqual(r.x.slice(0, 2), ['3', '4']);
  assert.equal(r.x.length, 2 + 44);
  assert.deepEqual(r.u, ['5', '6']); // unknown: never "played", never "did not play"
  // Not a full, flagged roster: no answer at all rather than a guess.
  assert.equal(classifyRoster([entry(1), entry(2)]), null);
  assert.equal(classifyRoster(Array.from({ length: 50 }, (_, i) => ({ playerId: i + 1 }))), null);
  assert.equal(classifyRoster(null), null);
  assert.equal(classifyRoster({ entries: [] }), null);
});

test('fetchParticipation: both team rosters or nothing; a failed fetch is "unknown", never half an answer', async () => {
  const teams = [{ id: '10', abbr: 'AAA' }, { id: '20', abbr: 'BBB' }];
  const urls = [];
  const ok = async (url) => { urls.push(url); return { entries: roster([entry(url.includes('/10/') ? 1 : 2, { starter: true })]) }; };
  const part = await fetchParticipation('nfl', '401', teams, ok);
  assert.equal(part.v, PART_VERSION);
  assert.deepEqual([part.teams.AAA.p, part.teams.BBB.p, part.teams.AAA.s], [['1'], ['2'], ['1']]);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /sports\.core\.api\.espn\.com.*\/events\/401\/competitions\/401\/competitors\/10\/roster/);
  assert.equal(partOk(part), true);
  // One roster fails, comes back short, or the network is down.
  assert.equal(await fetchParticipation('nfl', '401', teams, async (url) => { if (url.includes('/20/')) throw new Error('503'); return ok(url); }), null);
  assert.equal(await fetchParticipation('nfl', '401', teams, async () => ({ entries: [entry(1)] })), null);
  assert.equal(await fetchParticipation('nfl', '401', teams, async () => { throw new Error('down'); }), null);
  // Only the NFL needs it.
  assert.equal(await fetchParticipation('nba', '401', teams, ok), null);
  assert.equal(await fetchParticipation('nfl', '401', [], ok), null);
  // The older record shape, which counted reserve-list players as having played, is not trusted.
  assert.equal(partOk({ zero: ['1'], dnp: ['2'] }), false);
  assert.equal(partOk({ v: PART_VERSION, teams: { AAA: {} } }), false);
  assert.equal(partOk(null), false);
});

// ---------------------------------------------------------------------------
// buildHistory
// ---------------------------------------------------------------------------
const NOW = Date.parse('2026-12-21T12:00:00Z');
const boxRow = (id, s, o = {}) => ({ g: 'all', id, name: `Player ${id}`, team: 'AAA', side: 1, pos: null, st: 0, s, ...o });
const partOf = (aaa) => ({ v: 2, at: 1, teams: { AAA: { p: [], x: [], s: [], u: [], ...aaa }, BBB: { p: [], x: [], s: [], u: [] } } });
const game = (id, date, rows, part) => ({ id, date, type: 2, home: 'AAA', away: 'BBB', hs: 21, as: 14, rows, part });
const POSITIONS = { Q: 'QB', B: 'QB', W: 'WR', T: 'TE' };
function season(extra = {}) {
  return buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams: { AAA: {}, BBB: {} }, positions: POSITIONS, now: NOW, ...extra, games: [
    // g1: everybody has a line.
    game('g1', '2026-12-06T18:00Z', [boxRow('Q', { passAtt: 30, passYds: 200 }), boxRow('B', { passAtt: 1, passYds: 5 }), boxRow('W', { rec: 5, targets: 7 }), boxRow('T', { rec: 2, targets: 3 })], partOf({ p: ['Q', 'B', 'W', 'T'], s: ['Q', 'W'], x: ['X'] })),
    // g2: only the quarterback has a line. W played off the bench, T started, B (backup QB) is flagged as played,
    //     N has never had a line all season, U has contradictory flags, X was inactive.
    game('g2', '2026-12-13T18:00Z', [boxRow('Q', { passAtt: 28, passYds: 180 })], partOf({ p: ['Q', 'W', 'T', 'B', 'N'], s: ['Q', 'T'], x: ['X'], u: ['U'] })),
    // g3: the roster could not be read.
    game('g3', '2026-12-20T18:00Z', [boxRow('Q', { passAtt: 31, passYds: 240 })], null),
    ...(extra.more || []),
  ] });
}
const playerOf = (h, id) => h.groups.all.players.find((p) => p.id === id);
const STATS = LEAGUES.nfl.groups.all.stats;

test('buildHistory: a rostered player who played with no box-score line gets an explicit all-zero row; did-not-play stays out', () => {
  const h = season();
  const w = playerOf(h, 'W'), t = playerOf(h, 'T'), q = playerOf(h, 'Q');
  assert.deepEqual(w.g.map((r) => r[0]), [0, 1]); // g1 with a line, g2 as a zero row; nothing for g3
  assert.deepEqual(w.g[1], [1, 1, 0, ...STATS.map(() => 0)]); // [game, home side, did not start, every stat 0]
  assert.deepEqual(t.g[1].slice(0, 3), [1, 1, 1]); // T started g2 per the roster
  assert.ok(t.g[1].slice(3).every((v) => v === 0));
  assert.deepEqual(q.g.map((r) => r[2]), [1, 1, 0]); // the starter flag comes from the roster where one was read
  assert.equal(playerOf(h, 'X'), undefined); // inactive both games: no rows at all
  assert.equal(playerOf(h, 'N'), undefined); // never in a box score: no game log to add a zero to
  assert.equal(h.participation.zeroRows, 2);
  // Positions and current team survive the zero row (it carries neither).
  assert.deepEqual([w.p, w.t, w.n], ['WR', 'AAA', 'Player W']);
});

test('buildHistory: games carry rc / np / pu, players carry their unknown games, and the file says what is unknown', () => {
  const h = season({ missing: ['g9'] });
  const [g1, g2, g3] = h.games;
  assert.deepEqual([g1.rc, g2.rc, g3.rc], [1, 1, undefined]);
  assert.deepEqual(g1.np, { z: [], x: ['X'] });
  assert.deepEqual(g2.np, { z: ['W', 'T', 'N'], x: ['X'] }); // played without a line / did not play (N included: the grader may meet him)
  assert.deepEqual(g2.pu, ['U', 'B']); // contradictory flags, and a quarterback with no line: unknown, never a zero
  assert.equal(g3.np, undefined);
  // A quarterback the roster marks as played but who has no pass and no run is not given a zero game.
  const b = playerOf(h, 'B');
  assert.deepEqual(b.g.map((r) => r[0]), [0]);
  assert.deepEqual(b.u, [1, 2]); // unknown in g2 (roster cannot settle him) and in g3 (no roster)
  assert.deepEqual(playerOf(h, 'W').u, [2]);
  assert.deepEqual(playerOf(h, 'T').u, [2]);
  assert.equal(playerOf(h, 'Q').u, undefined);
  assert.deepEqual(h.participation, {
    v: 2, games: 3, confirmed: 2, unknown: ['g3'], zeroRows: 2, unknownPlayerGames: 4, missing: ['g9'],
    note: '1 game(s) have no readable game roster: there, a player without a box-score line is "unknown" (kept out of hit rates, counted in each player\'s u list), not a zero and not a did-not-play. 1 finished game(s) have no box score yet.',
  });
});

test('buildHistory: a failed roster fetch degrades to the old behaviour (no zero rows for that game) and is recorded', () => {
  const failed = buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams: { AAA: {}, BBB: {} }, positions: POSITIONS, now: NOW, games: [
    game('g1', '2026-12-06T18:00Z', [boxRow('Q', { passYds: 200 }), boxRow('W', { rec: 5 })], null),
    game('g2', '2026-12-13T18:00Z', [boxRow('Q', { passYds: 180 })], null),
  ] });
  assert.deepEqual(playerOf(failed, 'W').g.map((r) => r[0]), [0]); // exactly the rows the box scores gave
  assert.deepEqual(playerOf(failed, 'W').u, [1]);
  assert.deepEqual([failed.participation.confirmed, failed.participation.unknown, failed.participation.zeroRows, failed.participation.unknownPlayerGames], [0, ['g1', 'g2'], 0, 1]);
  assert.match(failed.participation.note, /2 game\(s\) have no readable game roster/);
  // Everything confirmed: no note.
  const fine = buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams: { AAA: {}, BBB: {} }, positions: POSITIONS, now: NOW, games: [game('g1', '2026-12-06T18:00Z', [boxRow('Q', { passYds: 200 })], partOf({ p: ['Q'], s: ['Q'] }))] });
  assert.deepEqual([fine.participation.note, fine.participation.unknown, fine.games[0].pu], [null, [], undefined]);
});

test('buildHistory: who-played lists are kept for recent games only; a traded player is unknown only for his own team\'s games', () => {
  const old = new Date(NOW - (PART_DAYS + 1) * 86400000).toISOString();
  const h = buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams: { AAA: {}, BBB: {}, CCC: {}, DDD: {} }, positions: POSITIONS, now: NOW, games: [
    game('old', old, [boxRow('Q', { passYds: 200 }), boxRow('W', { rec: 4 })], partOf({ p: ['Q', 'W'], x: ['X'] })),
    { id: 'other', date: '2026-12-13T18:00Z', type: 2, home: 'CCC', away: 'DDD', hs: 1, as: 0, rows: [], part: null }, // another pair of teams, no roster
    game('new', '2026-12-20T18:00Z', [boxRow('Q', { passYds: 210 })], null),
  ] });
  assert.deepEqual([h.games[0].rc, h.games[0].np], [1, undefined]); // old game: roster read, lists not carried
  assert.deepEqual(playerOf(h, 'W').u, [2]); // not the CCC-DDD game he had nothing to do with
  assert.equal(h.participation.unknownPlayerGames, 1);
});

test('NBA and MLB histories need no roster: every game is confirmed', () => {
  const stats = Object.fromEntries(LEAGUES.nba.groups.all.stats.map((k) => [k, 1]));
  const h = buildHistory('nba', { season: { label: '2026-27', state: 'in-season' }, teams: { AAA: {}, BBB: {} }, now: NOW, games: [{ id: 'n1', date: '2026-12-20T00:00Z', type: 2, home: 'AAA', away: 'BBB', hs: 100, as: 90, rows: [{ g: 'all', id: '1', name: 'P', team: 'AAA', side: 1, pos: 'G', st: 1, s: stats }] }] });
  assert.deepEqual(h.participation, { v: 2, games: 1, confirmed: 1, unknown: [], zeroRows: 0, unknownPlayerGames: 0, missing: [], note: null });
  assert.equal(h.games[0].rc, undefined);
});

// ---------------------------------------------------------------------------
// NBA box scores: did-not-play is explicit
// ---------------------------------------------------------------------------
test('NBA box score: DNP and unused bench players are not games; minutes with nothing else are (zeros count)', () => {
  const keys = ['minutes', 'points', 'fieldGoalsMade-fieldGoalsAttempted', 'threePointFieldGoalsMade-threePointFieldGoalsAttempted', 'freeThrowsMade-freeThrowsAttempted', 'rebounds', 'assists', 'turnovers', 'steals', 'blocks', 'offensiveRebounds', 'defensiveRebounds', 'fouls'];
  const ath = (id, stats, o = {}) => ({ athlete: { id, displayName: `P${id}`, position: { abbreviation: 'G' } }, starter: false, didNotPlay: false, stats, ...o });
  const box = { players: [{ team: { abbreviation: 'AAA' }, statistics: [{ keys, athletes: [
    ath(1, ['34', '22', '8-15', '3-7', '3-4', '5', '4', '2', '1', '0', '1', '4', '2'], { starter: true }),
    ath(2, [], { didNotPlay: true }), // DNP - injury: no stats
    ath(3, ['0', '0', '0-0', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0']), // dressed, coach's decision, listed with zeros
    ath(4, ['3', '0', '0-1', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0']), // three scoreless minutes: he played
    ath(5, ['0', '2', '1-1', '0-0', '0-0', '0', '0', '0', '0', '0', '0', '0', '0']), // a few seconds, one basket: he played
  ] }] }] };
  const rows = nbaRows(box, { AAA: 1 });
  assert.deepEqual(rows.map((r) => r.id), ['1', '4', '5']);
  assert.deepEqual([rows[0].s.pts, rows[0].s.min, rows[0].s.fg3m, rows[0].st], [22, 34, 3, 1]);
  assert.deepEqual([rows[1].s.min, rows[1].s.pts, rows[1].s.reb], [3, 0, 0]); // an honest zero, counted against the over
  assert.deepEqual([rows[2].s.min, rows[2].s.pts], [0, 2]);
});

test('NFL box score: only players with a stat are listed (which is why the roster is needed)', () => {
  const box = { players: [{ team: { abbreviation: 'AAA' }, statistics: [
    { name: 'receiving', keys: ['receptions', 'receivingYards', 'receivingTouchdowns', 'longReception', 'receivingTargets'], athletes: [{ athlete: { id: 7, displayName: 'Catcher' }, stats: ['4', '51', '1', '22', '6'] }] },
    { name: 'passing', keys: ['completions/passingAttempts', 'passingYards', 'passingTouchdowns', 'interceptions'], athletes: [{ athlete: { id: 8, displayName: 'Thrower' }, stats: ['20/31', '240', '2', '1'] }] },
  ] }] };
  const rows = nflRows(box, { AAA: 1 }, STATS);
  assert.deepEqual(rows.map((r) => [r.id, r.name]), [['7', 'Catcher'], ['8', 'Thrower']]);
  assert.deepEqual([rows[0].s.rec, rows[0].s.recYds, rows[0].s.targets, rows[0].s.passYds], [4, 51, 6, 0]);
  assert.deepEqual([rows[1].s.passCmp, rows[1].s.passAtt, rows[1].s.passYds], [20, 31, 240]);
});
