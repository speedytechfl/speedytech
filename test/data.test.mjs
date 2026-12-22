// The "why" engine on a tiny hand-built league: no network, no real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAGUES, statIndexOf } from '../site/lib/markets.js';
import * as D from '../site/lib/data.js';
import { dvpApplies } from '../site/lib/markets.js';
import { rateGame } from '../site/lib/gamerate.js';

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

// ---------------------------------------------------------------------------
// Launch audit: reasons that must be literally true for the row they sit on.
// ---------------------------------------------------------------------------
const NBA_STATS = LEAGUES.nba.groups.all.stats;
/** An NBA history from explicit games [{ d, h, a }] and players { name: { team, pos, games: [{ gi, ...stats }] } }. */
function nba(games, players) {
  const gs = games.map((g, i) => ({ id: `n${i}`, t: 2, hs: 110, as: 104, ...g }));
  const grp = { stats: NBA_STATS, players: Object.entries(players).map(([n, p], k) => ({ id: String(k + 1), n, t: p.team, p: p.pos || 'G', g: p.games.map((g) => [g.gi, gs[g.gi].h === p.team ? 1 : 0, 1, ...NBA_STATS.map((s) => g[s] || 0)]) })) };
  const h = { league: 'nba', games: gs, groups: { all: grp }, dvp: {}, dvpTeams: 30, teams: {}, cfg: LEAGUES.nba };
  h.marketByKey = Object.fromEntries(h.cfg.markets.map((m) => [m.key, m]));
  grp.idx = statIndexOf(grp);
  h.players = { all: new Map(grp.players.map((p) => [p.id, Object.assign(p, { group: 'all', _series: {} })])) };
  h.teamLast = {}; gs.forEach((g, i) => { h.teamLast[g.h] = i; h.teamLast[g.a] = i; });
  return h;
}
const tenGames = (last) => [...Array.from({ length: 9 }, (_, i) => ({ d: `2026-11-${String(i + 1).padStart(2, '0')}T00:00Z`, h: i % 2 ? 'BBB' : 'AAA', a: i % 2 ? 'AAA' : 'BBB' })), last];
const guard = { G1: { team: 'AAA', pos: 'G', games: Array.from({ length: 10 }, (_, gi) => ({ gi, min: 30, pts: 20 })) } };

test('back-to-back: counted by the calendar, and when the night-before game is still unplayed', () => {
  // 1 PM ET on the 19th, then 7:30 PM ET on the 20th: 30.5 hours apart and still a back-to-back.
  let h = nba(tenGames({ d: '2026-12-19T18:00Z', h: 'AAA', a: 'BBB' }), guard);
  const next = { id: 'x', home: 'AAA', away: 'CCC', date: '2026-12-21T00:30Z', odds: null };
  let row = D.buildRow(h, liveOf({ slate: [next] }), byName(h, 'G1'), 'pts', 19.5, null, next);
  assert.equal(reason(row, 'rest').dir, -1);
  assert.match(reason(row, 'rest').text, /AAA also played the night before/);
  assert.deepEqual(D.nightBefore(h, liveOf(), 'AAA', next), { date: '2026-12-19T18:00Z', played: true });

  // Last finished game three days back, but a game tonight on the slate that has not been played yet.
  h = nba(tenGames({ d: '2026-12-17T00:00Z', h: 'AAA', a: 'BBB' }), guard);
  const tonight = { id: 't', home: 'DDD', away: 'AAA', date: '2026-12-20T00:00Z', state: 'pre', statusName: 'STATUS_SCHEDULED' };
  const tomorrow = { id: 'x', home: 'AAA', away: 'CCC', date: '2026-12-21T00:00Z', state: 'pre', odds: null };
  const live = liveOf({ slate: [tonight, tomorrow] });
  row = D.buildRow(h, live, byName(h, 'G1'), 'pts', 19.5, null, tomorrow);
  assert.match(reason(row, 'rest').text, /AAA also plays the night before/);
  // ...and tonight's game itself is not a back-to-back.
  assert.equal(reason(D.buildRow(h, live, byName(h, 'G1'), 'pts', 19.5, null, tonight), 'rest'), undefined);
  // A postponed game the night before was never played.
  assert.equal(D.nightBefore(h, liveOf({ slate: [{ ...tonight, state: 'post', statusName: 'STATUS_POSTPONED' }, tomorrow] }), 'AAA', tomorrow), null);

  // Both nights lie past the slate (All Players, days ahead): the schedule list answers.
  const far = [{ id: 'u1', home: 'DDD', away: 'AAA', date: '2026-12-27T00:00Z' }, { id: 'u2', home: 'AAA', away: 'CCC', date: '2026-12-28T00:00Z' }, { id: 'u3', home: 'AAA', away: 'EEE', date: '2026-12-31T00:00Z' }];
  assert.deepEqual(D.nightBefore(h, liveOf({ upcoming: far }), 'AAA', { ...far[1], state: 'pre', upcoming: true }), { date: far[0].date, played: false });
  assert.equal(D.nightBefore(h, liveOf({ upcoming: far }), 'AAA', { ...far[2], state: 'pre', upcoming: true }), null);
  assert.equal(D.nightBefore(h, liveOf({ upcoming: far }), 'AAA', { ...far[0], state: 'pre', upcoming: true }), null, 'a game is not its own night before');

  // 10:30 PM ET, then noon ET two days later: a day off in between.
  h = nba(tenGames({ d: '2026-12-19T03:30Z', h: 'AAA', a: 'BBB' }), guard);
  assert.equal(D.nightBefore(h, liveOf(), 'AAA', { id: 'x', home: 'AAA', away: 'CCC', date: '2026-12-20T17:00Z' }), null);
});

test('rateGame flags the second night when the first is still on the slate', () => {
  const h = nba(tenGames({ d: '2026-12-17T00:00Z', h: 'AAA', a: 'BBB' }), guard);
  const tonight = { id: 't', home: 'DDD', away: 'AAA', date: '2026-12-20T00:00Z', state: 'pre' };
  const tomorrow = { id: 'x', home: 'AAA', away: 'CCC', date: '2026-12-21T00:30Z', state: 'pre', odds: { spread: -6, total: 224, open: { spread: -6, total: 224 } } };
  const r = rateGame(h, liveOf({ slate: [tonight, tomorrow] }), tomorrow);
  assert.ok(r.reasons.some((x) => /AAA is on the second night of a back-to-back/.test(x.text) && x.pts === -1));
  assert.ok(!r.reasons.some((x) => /CCC/.test(x.text)));
});

test('defense-vs-position is only used where it means something', () => {
  const wr = { p: 'WR' }, mk = (k) => LEAGUES.nfl.markets.find((m) => m.key === k), nb = (k) => LEAGUES.nba.markets.find((m) => m.key === k);
  assert.equal(dvpApplies('nfl', wr, mk('recYds')), true);
  assert.equal(dvpApplies('nfl', wr, mk('tackles')), false); // two-way player: a receiver bucket says nothing about tackles
  assert.equal(dvpApplies('nfl', wr, mk('recLong')), false); // several players' longest catches added up
  assert.equal(dvpApplies('nfl', { p: 'QB' }, mk('passYds')), true);
  assert.equal(dvpApplies('nfl', { p: 'QB' }, mk('recYds')), false);
  assert.equal(dvpApplies('nba', { p: 'G' }, nb('pts')), true);
  assert.equal(dvpApplies('nba', { p: 'G' }, nb('min')), false);

  const h = league(10, { WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: 5, recYds: 60, recLong: 20, tackles: 2 })) } });
  h.dvp = { OPP: { b: { WR: { recYds: [250, 32], tackles: [3, 32], recLong: [80, 32] } } } };
  const game = { id: 'next', home: 'AAA', away: 'OPP', date: '2026-12-20T18:00Z', odds: null };
  const row = (m, line) => D.buildRow(h, liveOf(), byName(h, 'WR1'), m, line, null, game);
  assert.equal(reason(row('recYds', 50.5), 'matchup').dir, 1);
  assert.equal(reason(row('tackles', 1.5), 'matchup'), undefined);
  assert.equal(row('tackles', 1.5).dvp, null);
  assert.equal(reason(row('recLong', 18.5), 'matchup'), undefined);
});

test('an injured teammate on offense is not a reason for a defender\'s tackles', () => {
  const h = league(10, {
    LB1: { pos: 'LB', games: Array.from({ length: 10 }, (_, gi) => ({ gi, tackles: gi >= 6 ? 10 : 4 })) },
    QB1: { pos: 'QB', games: Array.from({ length: 6 }, (_, gi) => ({ gi, passAtt: 30 })) },
    WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: gi >= 6 ? 1 : 8 })) },
  });
  const live = liveOf({ injuries: [{ id: byName(h, 'QB1').id, team: 'AAA', status: 'Out', note: '' }] });
  assert.equal(reason(D.buildRow(h, live, byName(h, 'LB1'), 'tackles', 6.5, null, null), 'out'), undefined);
  assert.equal(reason(D.buildRow(h, live, byName(h, 'WR1'), 'rec', 4.5, null, null), 'out').dir, -1);
});

test('"with him" only counts games the teammate played for this team', () => {
  // STAR played games 0-3 for OPP (against AAA), then joined AAA for games 4-5 and is now out.
  const h = league(10, {
    WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: 5 })) },
    STAR: { pos: 'WR', games: [0, 1, 2, 3, 4, 5].map((gi) => ({ gi, targets: 9, rec: 6 })) },
  });
  const star = byName(h, 'STAR');
  for (const r of star.g) if (r[0] < 4) r[1] = r[1] ? 0 : 1; // on the other side in those games
  const live = liveOf({ injuries: [{ id: star.id, team: 'AAA', status: 'Out', note: '' }] });
  const t = D.keyTeammatesOut(h, live, byName(h, 'WR1'))[0];
  assert.deepEqual([...t.played], [4, 5]);
  assert.match(reason(D.buildRow(h, live, byName(h, 'WR1'), 'rec', 4.5, null, null), 'out').text, /In 8 games without STAR .* in 2 with him/);
});

test('a lean needs enough games and more than one thin reason', () => {
  // Exactly one counted reason (a soft matchup); the record against the line is 5 of 10.
  const over = new Set([0, 1, 4, 5, 8]);
  const mk = (n) => {
    const h = league(n, { WR1: { pos: 'WR', games: Array.from({ length: n }, (_, gi) => ({ gi, targets: 8, rec: over.has(gi) ? 6 : 3 })) } });
    h.dvp = { OPP: { b: { WR: { rec: [20, 32] } } } };
    return D.buildRow(h, liveOf(), byName(h, 'WR1'), 'rec', 4.5, null, { id: 'next', home: 'AAA', away: 'OPP', date: '2026-12-20T18:00Z', odds: null });
  };
  const row = mk(10);
  assert.deepEqual(row.why.list.filter((x) => x.dir && x.weight > 0).map((x) => x.key), ['matchup']);
  assert.equal(row.why.raw, 'over'); // the score alone clears the threshold...
  assert.equal(row.why.verdict, 'none'); // ...but one reason is not a pick
  assert.equal(row.lean, 'none');
  assert.match(row.why.held, /Only one reason points to the over \(Matchup vs OPP\)/);
  assert.equal(row.why.list.at(-1).key, 'thin');
  assert.equal(row.why.list.at(-1).dir, 0);
});

const betRow = (o = {}) => ({ lineRec: { books: [{ b: 'X', o: -110, u: -110 }] }, rec: { hits: 30, misses: 10 }, base: 0.5, mkt: { over: 0.5, under: 0.5 }, l10: { rate: 0.7 }, why: { list: [], verdict: 'over' }, ...o });
test('a stake needs a real two-sided price, stays within one unit, and never lands on an injured player', () => {
  const ok = D.bestBet(betRow());
  assert.equal(ok.side, 'over'); assert.equal(ok.units, 1); assert.equal(ok.stop, null); // quarter Kelly says 5u; the cap says 1
  assert.equal(D.bestBet(betRow({ lineRec: { books: [{ b: 'X', o: null, u: null }] }, mkt: null })), null); // no price, no bet at all
  assert.equal(D.bestBet(betRow({ lineRec: null, mkt: null })), null); // no sportsbook line on this number
  const oneSided = D.bestBet(betRow({ lineRec: { books: [{ b: 'X', o: 200, u: null }] }, mkt: null }));
  assert.equal(oneSided.units, 0); assert.match(oneSided.stop, /only one side/);
  const hurt = D.bestBet(betRow({ why: { list: [{ key: 'self' }], verdict: 'over' } }));
  assert.equal(hurt.units, 0); assert.match(hurt.stop, /injury report/);
  assert.equal(D.bestBet(betRow({ why: { list: [], verdict: 'none' } })).units, 0);
  // Positive but tiny edge: quarter Kelly rounds to nothing, so it is a pass, not a quarter unit.
  const tiny = D.bestBet(betRow({ rec: { hits: 22, misses: 18 }, l10: { rate: 0.6 } }));
  assert.ok(tiny.ev > 0); assert.equal(tiny.units, 0); assert.match(tiny.stop, /too small/);
});

test('a pick\'em line is tied to the game it was posted for', () => {
  const h = league(10, { WR1: { pos: 'WR', games: Array.from({ length: 10 }, (_, gi) => ({ gi, targets: 8, rec: 5 })) } });
  const p = byName(h, 'WR1'), at = (hrs) => new Date(Date.now() + hrs * 3600000).toISOString();
  const s1 = { id: 's1', home: 'AAA', away: 'OPP', date: at(24), state: 'pre' }, s2 = { id: 's2', home: 'ZZZ', away: 'AAA', date: at(48), state: 'pre' };
  const dfs = (start) => [{ g: 'all', pid: p.id, m: 'rec', apps: [{ app: 'PrizePicks', lines: [4.5] }], start, teams: ['AAA', 'ZZZ'] }];
  const live = (start) => liveOf({ slate: [s1, s2], lines: { lines: [], dfs: dfs(start) } });
  // Posted for the second game: the row must be about ZZZ, not about the earlier game against OPP.
  const rows = D.appRows(h, live(at(48.2)), 'PrizePicks');
  assert.equal(rows.length, 1); assert.equal(rows[0].game.id, 's2'); assert.equal(rows[0].opp, 'ZZZ'); assert.equal(rows[0].line, 4.5);
  // Posted for a time his team does not play at (wrong team on file, or a stale line): not shown.
  assert.equal(D.appRows(h, live(at(96)), 'PrizePicks').length, 0);
  assert.deepEqual(D.appLinesFor(live(at(96)), p, 'rec'), []);
  assert.deepEqual(D.appLinesFor(live(at(24)), p, 'rec'), [{ app: 'PrizePicks', line: 4.5 }]);
});

test('opponent report lists what the position did against that defense, game by game', () => {
  const tds = [1, 3, 0, 2, 2];
  const h = league(5, {
    QB1: { pos: 'QB', games: tds.map((t, gi) => ({ gi, passAtt: 30, passTD: t })) },
    QB2: { pos: 'QB', games: [{ gi: 1, passAtt: 4, passTD: 1 }] },
    WR1: { pos: 'WR', games: tds.map((t, gi) => ({ gi, rec: 5, passTD: 9 })) },
    Me: { pos: 'QB', team: 'ZZZ', games: [] },
  });
  h.dvp = { OPP: { b: { QB: { passTD: [1.8, 20] } } } };
  const r = D.opponentReport(h, byName(h, 'Me'), 'passTD', 'OPP', 1.5);
  assert.equal(r.games.length, 5);
  assert.deepEqual(r.games.map((g) => g.gi), [4, 3, 2, 1, 0]); // most recent first
  assert.deepEqual(r.games[3].top.map((t) => [t.name, t.v]), [['QB1', 3], ['QB2', 1]]); // same position only, best first
  assert.equal(r.games[3].total, 4);
  assert.equal(r.games[3].vs, 'AAA');
  assert.deepEqual([r.over, r.of], [3, 5]); // the leading quarterback beat 1.5 in three of five
  assert.deepEqual([r.allowed, r.rank, r.teams], [1.8, 20, 32]);
  assert.equal(D.opponentReport(h, byName(h, 'Me'), 'passTD', null, 1.5), null);
  assert.equal(D.opponentReport(h, byName(h, 'Me'), 'tackles', 'OPP', 1.5), null); // not a quarterback stat
});

// ---------------------------------------------------------------------------
// Games played with no stat line (explicit all-zero rows from the game roster)
// ---------------------------------------------------------------------------
const rostered = (h) => { for (const g of h.games) g.rc = 1; return h; };
const setStart = (p, gi, st) => { p.g.find((r) => r[0] === gi)[2] = st; };

test('a genuine zero in a normal role counts against the over; a game he barely played stays low-usage', () => {
  // A receiver who usually sees about 7 targets. Game 8: he started and was never thrown to. Game 9: dressed, did not start, never used.
  const games = [...Array.from({ length: 8 }, (_, gi) => ({ gi, targets: 7, rec: 5 })), { gi: 8 }, { gi: 9 }];
  const h = rostered(league(10, { WR1: { pos: 'WR', games } }));
  const p = byName(h, 'WR1');
  setStart(p, 9, 0);
  assert.deepEqual([...D.lowUsageGames(h, p).keys()], [9]);
  assert.match(D.lowUsageGames(h, p).get(9), /no targets or carries \(he usually gets about 7\)/);
  const row = D.buildRow(h, liveOf(), p, 'rec', 3.5, null, null);
  assert.deepEqual([row.season.hits, row.season.misses], [8, 2]); // the raw column keeps every game he played: 80%, not 100%
  assert.deepEqual([row.rec.hits, row.rec.misses, row.lowN], [8, 1, 1]); // the lean's record keeps the genuine zero, drops the idle game
  assert.equal(D.participationOf(h, p, 8), 'zero');
  assert.equal(D.participationOf(h, p, 0), 'line');
});

test('a backup who became the starter: his idle games do not set his "usual" workload', () => {
  // Six games dressed and unused, then four starts with eight targets each.
  const games = [...Array.from({ length: 6 }, (_, gi) => ({ gi })), ...Array.from({ length: 4 }, (_, i) => ({ gi: 6 + i, targets: 8, rec: 6 }))];
  const h = rostered(league(10, { WR2: { pos: 'WR', games } }));
  const p = byName(h, 'WR2');
  for (let gi = 0; gi < 6; gi++) setStart(p, gi, 0);
  assert.deepEqual([...D.lowUsageGames(h, p).keys()], [0, 1, 2, 3, 4, 5]); // judged against the games he was used in (8), not against zero
  const row = D.buildRow(h, liveOf(), p, 'rec', 3.5, null, null);
  assert.deepEqual([row.season.hits, row.season.misses], [4, 6]);
  assert.deepEqual([row.rec.hits, row.rec.misses, row.lowN], [4, 0, 6]);
  // A player who has never been used has no usual workload: nothing is flagged, his zeros are his record.
  const h2 = rostered(league(5, { LS: { pos: 'TE', games: Array.from({ length: 5 }, (_, gi) => ({ gi })) } }));
  const ls = byName(h2, 'LS');
  for (let gi = 0; gi < 5; gi++) setStart(ls, gi, 0);
  assert.equal(D.lowUsageGames(h2, ls).size, 0);
  // Without a roster for the game the starter flag means nothing: an unused game is low-usage as before.
  const h3 = league(10, { WR3: { pos: 'WR', games: [...Array.from({ length: 9 }, (_, gi) => ({ gi, targets: 7, rec: 5 })), { gi: 9 }] } });
  assert.deepEqual([...D.lowUsageGames(h3, byName(h3, 'WR3')).keys()], [9]);
});

test('participation is five-way and unknown is never merged into zero or did-not-play', () => {
  const h = league(5, { WR4: { pos: 'WR', games: [{ gi: 0, targets: 6, rec: 4 }, { gi: 1 }] } });
  const p = byName(h, 'WR4');
  h.games[0].rc = 1; h.games[1].rc = 1; h.games[2].rc = 1; // game 3: no roster; game 4: roster read but could not settle him
  h.games[4].rc = 1; h.games[4].pu = [p.id];
  p.u = [3, 4];
  assert.equal(D.participationOf(h, p, 0), 'line');
  assert.equal(D.participationOf(h, p, 1), 'zero'); // confirmed played, recorded nothing
  assert.equal(D.participationOf(h, p, 2), 'dnp'); // roster read, he is not among those who played
  assert.equal(D.participationOf(h, p, 3), 'unknown'); // roster unavailable
  assert.equal(D.participationOf(h, p, 4), 'unknown'); // roster contradictory for him
  assert.equal(D.participationOf(h, p, 99), 'missing'); // no such game in the data
  assert.equal(D.unknownGames(p), 2);
  const row = D.buildRow(h, liveOf(), p, 'rec', 3.5, null, null);
  assert.equal(row.unknownN, 2); // counted and exposed...
  assert.equal(row.season.hits + row.season.misses, 2); // ...and in no hit rate
  // An all-zero row in a game whose roster was NOT read is just a line (nothing is claimed about it).
  h.games[1].rc = undefined;
  assert.equal(D.participationOf(h, p, 1), 'line');
  // NBA and MLB box scores state did-not-play themselves.
  const b = nba([{ d: '2026-11-01T00:00Z', h: 'AAA', a: 'BBB' }, { d: '2026-11-02T00:00Z', h: 'AAA', a: 'BBB' }], { G1: { team: 'AAA', pos: 'G', games: [{ gi: 0, min: 30, pts: 20 }] } });
  const g1 = [...b.players.all.values()][0];
  assert.deepEqual([D.participationOf(b, g1, 0), D.participationOf(b, g1, 1), D.unknownGames(g1)], ['line', 'dnp', 0]);
});

test('isInactive: off-roster, ruled-out and long-absent unlined players are inactive; questionable players are not', () => {
  const p = { id: '1', n: 'A', t: 'AAA' };
  assert.equal(D.isInactive({ player: p, injury: null, lineRec: { books: [] }, teamGamesMissed: 0 }), false);
  assert.equal(D.isInactive({ player: { ...p, rs: 'Practice Squad' }, injury: null, lineRec: null }), true);
  assert.equal(D.isInactive({ player: { ...p, rs: 'Practice Squad' }, injury: null, lineRec: { books: [] } }), false);
  assert.equal(D.isInactive({ player: { ...p, rs: 'Day-To-Day' }, injury: null, lineRec: null, teamGamesMissed: 0 }), false);
  for (const status of ['Out', 'Injured Reserve', 'Suspension']) assert.equal(D.isInactive({ player: p, injury: { status }, lineRec: { books: [] } }), true, status);
  for (const status of ['Questionable', 'Doubtful', 'Day-To-Day', 'Probable']) assert.equal(D.isInactive({ player: p, injury: { status }, lineRec: { books: [] } }), false, status);
  assert.equal(D.isInactive({ player: p, injury: null, lineRec: null, teamGamesMissed: 5 }), true);
  assert.equal(D.isInactive({ player: p, injury: null, lineRec: { books: [] }, teamGamesMissed: 5 }), false);
  assert.equal(D.isInactive({ player: p, injury: null, lineRec: null, teamGamesMissed: 4 }), false);
});
