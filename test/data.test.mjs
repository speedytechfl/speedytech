// The "why" engine on a tiny hand-built league: no network, no real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAGUES, statIndexOf } from '../site/lib/markets.js';
import * as D from '../site/lib/data.js';

const STATS = LEAGUES.nfl.groups.all.stats;
/** Build an NFL history object the way loadHistory does, from { name: { pos, team, games: [{ gi, ...stats }] } }. */
function league(nGames, players) {
  const games = Array.from({ length: nGames }, (_, i) => ({ id: `g${i}`, d: `2026-09-${String(i + 1).padStart(2, '0')}T17:00Z`, t: 2, h: i % 2 ? 'OPP' : 'AAA', a: i % 2 ? 'AAA' : 'OPP', hs: 20, as: 17 }));
  const grp = { stats: STATS, players: Object.entries(players).map(([n, p], k) => ({ id: String(k + 1), n, t: p.team || 'AAA', p: p.pos, g: p.games.map((g) => [g.gi, g.gi % 2 ? 0 : 1, 1, ...STATS.map((s) => g[s] || 0)]) })) };
  const h = { league: 'nfl', games, groups: { all: grp }, dvp: {}, dvpTeams: 32, teams: {}, cfg: LEAGUES.nfl };
  h.marketByKey = Object.fromEntries(h.cfg.markets.map((m) => [m.key, m]));
  grp.idx = statIndexOf(grp);
  h.players = { all: new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: 'all', _series: {} })])) };
  h.teamLast = { AAA: nGames - 1, OPP: nGames - 1 };
  return h;
}
const liveOf = (o = {}) => ({ slate: [], injuries: [], lines: { lines: [] }, injuryById: new Map(), gameById: new Map(), linesByPlayer: new Map(), ...o });
const byName = (h, n) => [...h.players.all.values()].find((p) => p.n === n);
const reason = (row, key) => row.why.list.find((x) => x.key === key || x.key.startsWith(`${key}:`));

test('low-usage games are flagged and left out of the record the lean uses', () => {
  const att = [0, 30, 28, 33, 25, 31, 29, 35, 27, 30];
  const h = league(10, { QB1: { pos: 'QB', games: att.map((a, gi) => ({ gi, passAtt: a, passTD: gi === 5 ? 2 : a ? 1 : 0 })) } });
  const p = byName(h, 'QB1');
  assert.deepEqual([...D.lowUsageGames(h, p).keys()], [0]);
  const row = D.buildRow(h, liveOf(), p, 'passTD', 1.5, null, null);
  assert.equal(row.season.hits + row.season.misses, 10); // the raw column keeps every game
  assert.equal(row.rec.hits + row.rec.misses, 9); // the record behind the lean does not
  assert.equal(row.lowN, 1);
  assert.match(reason(row, 'season').text, /1 of 9 full games/);
  assert.match(reason(row, 'low').text, /no pass attempts/);
  assert.match(reason(row, 'low').text, /1 of 10/);
  assert.equal(row.lean, row.why.verdict);
  assert.equal(row.lean, 'under');
});

test('line movement is context, never a reason for a side', () => {
  const h = league(10, { WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: gi < 7 ? 6 : 3 })) } });
  const p = byName(h, 'WR1');
  const down = D.buildRow(h, liveOf(), p, 'rec', 4.5, { books: [], open: { line: 5.5 } }, null);
  const flat = D.buildRow(h, liveOf(), p, 'rec', 4.5, { books: [], open: { line: 4.5 } }, null);
  assert.equal(reason(down, 'move').dir, 0);
  assert.equal(reason(down, 'move').label, 'Sharp line move');
  assert.equal(reason(flat, 'move'), undefined);
  assert.equal(down.why.score, flat.why.score);
  assert.equal(down.move.sharp, true);
});

test('game total counts for touchdowns only', () => {
  const h = league(10, { WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: 5, recTD: gi % 2 })) } });
  const p = byName(h, 'WR1');
  const game = { id: 'next', home: 'AAA', away: 'OPP', date: '2026-12-20T18:00Z', odds: { spread: -3, total: 30 } }; // league average here is 37
  const rec = D.buildRow(h, liveOf(), p, 'rec', 4.5, null, game), td = D.buildRow(h, liveOf(), p, 'anyTD', 0.5, null, game);
  assert.equal(reason(rec, 'total').dir, 0);
  assert.equal(reason(td, 'total').dir, -1);
});

test('a teammate being out only counts when the games without him back it up', () => {
  // WR1 does less without QB1 (trend down) but still clears 2.5 in all 4 games without him.
  const mk = (wo) => league(10, {
    WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: gi >= 6 ? wo : 8 })) },
    QB1: { pos: 'QB', games: Array.from({ length: 6 }, (_, gi) => ({ gi, passAtt: 30 })) },
  });
  const live = (h) => liveOf({ injuries: [{ id: byName(h, 'QB1').id, team: 'AAA', status: 'Injured Reserve', note: '' }] });
  let h = mk(4);
  let row = D.buildRow(h, live(h), byName(h, 'WR1'), 'rec', 2.5, null, null);
  assert.equal(reason(row, 'out').dir, 0);
  assert.match(reason(row, 'out').text, /4 games without QB1/);
  assert.match(reason(row, 'out').text, /not counted as a reason for the under/);
  h = mk(1); // without him he is under the line every time: now it counts
  row = D.buildRow(h, live(h), byName(h, 'WR1'), 'rec', 2.5, null, null);
  assert.equal(reason(row, 'out').dir, -1);
});

test('"without him" wording matches the sample that exists', () => {
  const h = league(10, {
    BACKUP: { pos: 'QB', games: [6, 7, 8, 9].map((gi) => ({ gi, passAtt: 30, passYds: 220 })) },
    STAR: { pos: 'QB', games: [0, 1, 2, 3, 4, 5].map((gi) => ({ gi, passAtt: 32, passYds: 260 })) },
    WR1: { pos: 'WR', games: [0, 1, 2, 3, 4, 5].map((gi) => ({ gi, targets: 8, rec: 6 })) },
  });
  const live = liveOf({ injuries: [{ id: byName(h, 'STAR').id, team: 'AAA', status: 'Out', note: '' }] });
  // The backup has only ever played with the star out: say so, do not claim there is no sample.
  const b = D.buildRow(h, live, byName(h, 'BACKUP'), 'passYds', 210.5, null, null);
  assert.match(reason(b, 'out').text, /All 4 of his games for AAA this season came with STAR out/);
  // The receiver has only played with the star: there really is no "without him" sample.
  const w = D.buildRow(h, live, byName(h, 'WR1'), 'rec', 4.5, null, null);
  assert.match(reason(w, 'out').text, /played in every one of this player's 6 games/);
  assert.match(reason(w, 'out').text, /different quarterback/);
});

test('top plays never headline longest-play props', () => {
  const row = (id, marketKey, score) => ({ player: { id }, marketKey, why: { verdict: 'over', score }, bet: null });
  const top = D.topPlays([row('a', 'recLong', 9), row('b', 'rushLong', 8), row('c', 'recYds', 2)]);
  assert.deepEqual(top.rows.map((r) => r.player.id), ['c']);
});
