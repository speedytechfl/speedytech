// The hit-rate ladder helpers: display only, built on the numbers a row already has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAGUES, statIndexOf } from '../site/lib/markets.js';
import * as D from '../site/lib/data.js';

const STATS = LEAGUES.nfl.groups.all.stats;
function league(nGames, recs) {
  const games = Array.from({ length: nGames }, (_, i) => ({ id: `g${i}`, d: `2026-09-${String(i + 1).padStart(2, '0')}T17:00Z`, t: 2, h: i % 2 ? 'OPP' : 'AAA', a: i % 2 ? 'AAA' : 'OPP', hs: 20, as: 17 }));
  const grp = { stats: STATS, players: [{ id: '1', n: 'WR1', t: 'AAA', p: 'WR', g: recs.map((rec, gi) => [gi, gi % 2 ? 0 : 1, 1, ...STATS.map((s) => (s === 'rec' ? rec : s === 'tgt' ? rec + 2 : 0))]) }] };
  const h = { league: 'nfl', games, groups: { all: grp }, dvp: {}, dvpTeams: 32, teams: {}, cfg: LEAGUES.nfl };
  h.marketByKey = Object.fromEntries(h.cfg.markets.map((m) => [m.key, m]));
  grp.idx = statIndexOf(grp);
  h.players = { all: new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: 'all', _series: {} })])) };
  h.teamLast = { AAA: nGames - 1, OPP: nGames - 1 };
  return h;
}
const live = { slate: [], injuries: [], lines: { lines: [] }, injuryById: new Map(), gameById: new Map(), linesByPlayer: new Map() };
const st = (hits, misses) => ({ hits, misses, pushes: 0, rate: hits + misses ? hits / (hits + misses) : null });

test('heatStep: five steps on the percent that is shown, nothing under three games', () => {
  assert.equal(D.heatStep(st(7, 3)), 2);
  assert.equal(D.heatStep(st(139, 61)), 2); // 69.5% is shown as 70%
  assert.equal(D.heatStep(st(69, 31)), 1);
  assert.equal(D.heatStep(st(6, 4)), 1);
  assert.equal(D.heatStep(st(59, 41)), 0);
  assert.equal(D.heatStep(st(45, 55)), 0);
  assert.equal(D.heatStep(st(44, 56)), -1);
  assert.equal(D.heatStep(st(31, 69)), -1);
  assert.equal(D.heatStep(st(3, 7)), -2);
  assert.equal(D.heatStep(st(0, 5)), -2);
  assert.equal(D.heatStep(st(2, 0)), null);
  assert.equal(D.heatStep(st(0, 0)), null);
  assert.equal(D.heatStep(null), null);
});

test('rateLadder hands back the row\'s own windows, in board order', () => {
  const recs = [6, 2, 7, 1, 8, 3, 9, 2, 6, 7, 1, 8]; // oldest first
  const h = league(12, recs), p = h.players.all.get('1');
  const game = { id: 'n1', home: 'AAA', away: 'OPP', date: '2026-10-01T17:00Z', state: 'pre' };
  const row = D.buildRow(h, live, p, 'rec', 4.5, null, game);
  const lad = D.rateLadder(row);
  assert.deepEqual(lad.map((x) => x.key), ['l5', 'l10', 'l20', 'season', 'vs', 'split']);
  assert.equal(lad[0].stats, row.l5);
  assert.equal(lad[1].stats, row.l10);
  assert.equal(lad[3].stats, row.season);
  assert.equal(lad[4].stats, row.vsOpp);
  assert.equal(lad[5].stats, row.split);
  assert.equal(lad[4].label, 'vs OPP');
  assert.equal(lad[5].label, 'Home');
  // 12 games: the last 5 and last 10 say something the season does not, the last 20 does not.
  assert.deepEqual(lad.map((x) => x.repeats), [false, false, true, false, false, false]);
  const noGame = D.rateLadder(D.buildRow(h, live, p, 'rec', 4.5, null, null));
  assert.equal(noGame[4].stats, null);
  assert.equal(noGame[4].label, 'vs Opp');
  assert.equal(noGame[5].short, 'H/A');
});

test('ladderFor matches the row at the same line and only lists windows shorter than the season', () => {
  const recs = [6, 2, 7, 1, 8, 3, 9, 2, 6, 7, 1, 8];
  const h = league(12, recs), p = h.players.all.get('1');
  const game = { id: 'n1', home: 'AAA', away: 'OPP', date: '2026-10-01T17:00Z', state: 'pre' };
  const row = D.buildRow(h, live, p, 'rec', 4.5, null, game);
  const games = D.relevantGames(h, p, 'rec');
  const lad = D.ladderFor(games, 4.5, { opp: 'OPP' });
  assert.deepEqual(lad.map((x) => x.key), ['l5', 'l10', 'l20', 'season', 'vs', 'home', 'away']);
  const by = Object.fromEntries(lad.map((x) => [x.key, x.stats]));
  for (const [k, s] of [['l5', row.l5], ['l10', row.l10], ['season', row.season], ['vs', row.vsOpp], ['home', row.split]]) {
    assert.equal(by[k].hits, s.hits, k); assert.equal(by[k].misses, s.misses, k);
  }
  assert.equal(by.home.hits + by.home.misses + by.away.hits + by.away.misses, by.season.hits + by.season.misses);
  // A five-game season: only the last 5 and the season, and no head-to-head without an opponent.
  assert.deepEqual(D.ladderFor(games.slice(0, 5), 4.5).map((x) => x.key), ['l5', 'season', 'home', 'away']);
  assert.deepEqual(D.ladderFor(games.slice(0, 8), 4.5).map((x) => x.key), ['l5', 'l10', 'season', 'home', 'away']);
});

test('consistency states the last-10 record for the lean side and never predicts', async () => {
  const { consistency, steadyScore } = await import('../site/lib/data.js');
  const st = (hits, misses, pushes = 0) => ({ hits, misses, pushes, rate: hits + misses ? hits / (hits + misses) : null });
  const over = { lean: 'over', games: 20, l10: st(8, 2), l5: st(4, 1), season: st(13, 7), streak: { side: 'over', length: 5 } };
  assert.deepEqual(consistency(over), { side: 'over', hits: 8, n: 10, run: 5, text: 'Over in 8 of last 10', runText: '5 straight' });
  const under = { lean: 'under', games: 9, l10: st(3, 6), l5: st(1, 4), season: st(3, 6), streak: { side: 'under', length: 2 } };
  assert.equal(consistency(under).text, 'Under in 6 of last 9');
  assert.equal(consistency(under).runText, '');
  assert.equal(consistency({ lean: 'none', l10: st(3, 6, 1), streak: { side: 'over', length: 4 } }).text, 'Under in 6 of last 10');
  assert.equal(consistency({ lean: 'none', l10: st(0, 0) }), null);
  assert.doesNotMatch(consistency(over).text + consistency(under).text, /will|should|likely/i);
  // order: last 10 first, then last 5, then the season; no lean or under 8 games is left out
  assert.ok(steadyScore(over) > steadyScore({ ...over, l10: st(7, 3), l5: st(5, 0) }));
  assert.ok(steadyScore(over) > steadyScore({ ...over, l5: st(3, 2), season: st(20, 0) }));
  assert.ok(steadyScore(over) > steadyScore({ ...over, season: st(12, 8) }));
  assert.ok(steadyScore(under) > steadyScore({ ...under, l10: st(5, 4) }));
  assert.equal(steadyScore({ ...over, lean: 'none' }), null);
  assert.equal(steadyScore({ ...over, games: 7 }), null);
});
