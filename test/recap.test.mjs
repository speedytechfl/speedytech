// Game Recap logic on a tiny hand-built league: no network, no real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAGUES, statIndexOf } from '../site/lib/markets.js';
import * as R from '../site/lib/recap.js';

/**
 * A history object the way loadHistory builds it. Games alternate AAA at home (even) and away (odd)
 * against OPP unless `games` is given. players: { name: { pos, team, id?, games: [{ gi, home?, start?, ...stats }] } }
 */
function league(key, nGames, players, { games = null, dvp = {} } = {}) {
  const cfg = LEAGUES[key], group = Object.keys(cfg.groups)[0], STATS = cfg.groups[group].stats;
  const gs = games || Array.from({ length: nGames }, (_, i) => ({ id: `g${i}`, d: `2026-11-${String(i + 1).padStart(2, '0')}T18:00Z`, t: 2, h: i % 2 ? 'OPP' : 'AAA', a: i % 2 ? 'AAA' : 'OPP', hs: 24, as: 17, ...(key === 'nfl' ? { rc: 1 } : {}) }));
  const grp = { stats: STATS, players: Object.entries(players).map(([n, p], k) => ({ id: p.id || String(k + 1), n, t: p.team || 'AAA', p: p.pos, g: p.games.map((g) => [g.gi, g.home ?? ((p.was || p.team || 'AAA') === gs[g.gi].h ? 1 : 0), g.start ?? 1, ...STATS.map((s) => g[s] || 0)]) })) };
  const h = { league: key, games: gs, groups: { [group]: grp }, dvp, dvpTeams: 32, teams: {}, cfg };
  h.marketByKey = Object.fromEntries(cfg.markets.map((m) => [m.key, m]));
  grp.idx = statIndexOf(grp);
  h.players = { [group]: new Map(grp.players.map((p) => [p.id, Object.assign(p, { group, _series: {} })])) };
  return h;
}
const every = (n, f) => Array.from({ length: n }, (_, gi) => ({ gi, ...f(gi) }));
const play = (o) => ({ league: 'nfl', gameId: 'g9', kind: 'lean', playerId: '1', player: 'QB1', marketKey: 'passYds', market: 'Passing Yards', line: 249.5, side: 'over', result: 'win', actual: 260, ...o });
const leg = (o) => ({ playerId: '1', player: 'QB1', group: 'all', team: 'AAA', gameId: 'g9', marketKey: 'passYds', market: 'Passing Yards', line: 249.5, side: 'over', ...o });

const nfl = () => league('nfl', 10, {
  QB1: { pos: 'QB', games: every(10, (gi) => ({ passAtt: 30, passCmp: 20, passYds: gi === 9 ? 260 : 200, tackles: gi === 9 ? 1 : 0 })) },
  WR1: { pos: 'WR', games: every(10, (gi) => ({ targets: gi === 9 ? 2 : 9, rec: gi === 9 ? 1 : 6, recYds: gi === 9 ? 8 : 80 })) },
  RB1: { pos: 'RB', games: every(9, () => ({ rushAtt: 15, rushYds: 70 })) }, // regular who sat out game 9
  LB1: { pos: 'LB', team: 'OPP', games: every(10, () => ({ tackles: 8, soloTackles: 5 })) },
  QB2: { pos: 'QB', team: 'OPP', games: every(10, () => ({ passAtt: 35, passCmp: 22, passYds: 310 })) },
});

test('recap: a game is found by its id, and one that is not in the data is -1', () => {
  const h = nfl();
  assert.equal(R.gameIndex(h, 'g9'), 9);
  assert.equal(R.gameIndex(h, 'nope'), -1);
});

test('recap: our calls are the stored plays for that game only, strongest first, with the record', () => {
  const track = { plays: [play({}), play({ playerId: '2', player: 'WR1', marketKey: 'rec', market: 'Receptions', line: 5.5, result: 'loss', actual: 1 }), play({ kind: 'top', marketKey: 'passAtt', market: 'Pass Attempts', line: 30, side: 'over', result: 'push', actual: 30 }),
    play({ playerId: '3', player: 'RB1', marketKey: 'rushYds', line: 60.5, result: 'void', actual: undefined }), play({ gameId: 'g8' }), play({ league: 'nba' }), play({ marketKey: 'passCmp', result: 'pending', actual: undefined })] };
  const c = R.callsForGame(track, 'nfl', 'g9');
  assert.equal(c.plays.length, 5);
  assert.equal(c.plays[0].kind, 'top');
  assert.deepEqual(c.record, { wins: 1, losses: 1, pushes: 1, voids: 1, pending: 1 });
  assert.equal(R.recordText(c.record), '1-1-1');
  assert.equal(R.recordText({ wins: 7, losses: 4, pushes: 0 }), '7-4');
  assert.deepEqual(c.strongest, { n: 1, wins: 0, losses: 0 });
  assert.deepEqual(c.plays.map((p) => p.result).sort(), ['loss', 'pending', 'push', 'void', 'win']); // stored results, never regraded
});

test('recap: a game with no picks, or no track record at all, is an empty list and 0-0', () => {
  for (const t of [null, undefined, {}, { plays: [] }, { plays: [play({ gameId: 'g1' })] }]) {
    const c = R.callsForGame(t, 'nfl', 'g9');
    assert.deepEqual(c.plays, []);
    assert.equal(R.recordText(c.record), '0-0');
    assert.equal(R.linesFromCalls(c.plays).size, 0);
  }
});

test('recap: a saved leg is graded from the box score: win, loss, push', () => {
  const h = nfl();
  assert.deepEqual(R.gradeLeg(h, 9, leg({})), { result: 'win', actual: 260, note: null });
  assert.equal(R.gradeLeg(h, 9, leg({ side: 'under' })).result, 'loss');
  assert.equal(R.gradeLeg(h, 9, leg({ line: 260 })).result, 'push');
  assert.equal(R.gradeLeg(h, 9, leg({ line: 260, side: 'under' })).result, 'push');
  assert.equal(R.gradeLeg(h, 9, leg({ marketKey: 'passRushYds', line: 255.5 })).actual, 260); // a combined stat is the sum
  assert.equal(R.gradeValue(3, 2.5, 'under'), 'loss');
});

test('recap: a leg on a player who did not play is void; when the roster could not be read it is unknown, never a zero', () => {
  const h = nfl();
  assert.deepEqual(R.gradeLeg(h, 9, leg({ playerId: '3', marketKey: 'rushYds', line: 60.5 })), { result: 'void', actual: null, note: 'Did not play.' });
  delete h.games[9].rc; // no game roster for this game
  assert.equal(R.gradeLeg(h, 9, leg({ playerId: '3', marketKey: 'rushYds', line: 60.5 })).result, 'unknown');
  h.games[9].rc = 1; h.games[9].pu = ['3'];
  assert.equal(R.gradeLeg(h, 9, leg({ playerId: '3', marketKey: 'rushYds', line: 60.5 })).result, 'unknown');
  assert.equal(R.gradeLeg(h, 9, leg({ playerId: '999' })).result, 'unknown');
  assert.equal(R.gradeLeg(h, 9, leg({ marketKey: 'nope' })).result, 'unknown');
  assert.equal(R.gradeLeg(h, 99, leg({})).result, 'unknown');
  // NBA box scores list everyone who played, so no line there is a did-not-play
  const nba = league('nba', 3, { G1: { pos: 'G', games: [{ gi: 0, min: 30, pts: 20 }, { gi: 1, min: 30, pts: 20 }] } });
  assert.equal(R.gradeLeg(nba, 2, leg({ marketKey: 'pts', line: 15.5 })).result, 'void');
  assert.equal(R.gradeLeg(nba, 2, leg({ playerId: '77', marketKey: 'pts', line: 15.5 })).result, 'void');
});

test('recap: a confirmed "played, no stat" row grades as 0', () => {
  const h = league('nfl', 6, { WR1: { pos: 'WR', games: every(6, (gi) => (gi === 5 ? {} : { targets: 6, rec: 4, recYds: 50 })) } });
  const g = R.gradeLeg(h, 5, leg({ gameId: 'g5', marketKey: 'rec', line: 3.5, side: 'under' }));
  assert.equal(g.result, 'win'); assert.equal(g.actual, 0); assert.match(g.note, /no stat/);
});

test('recap: your picks are only the legs in this game, counted per entry', () => {
  const h = nfl();
  const st = { list: [
    { name: 'A', legs: [leg({}), leg({ playerId: '2', player: 'WR1', marketKey: 'rec', line: 5.5 }), leg({ playerId: '3', marketKey: 'rushYds', line: 60.5 }), leg({ gameId: 'g8' }), leg({ gameId: null, start: '2026-11-10T18:30Z', team: 'OPP', playerId: '5', marketKey: 'passYds', line: 310 })] },
    { name: 'B', legs: [leg({ gameId: 'g2' })] }, { name: 'C', legs: [] }] };
  const mine = R.userPicks(h, 9, st);
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].name, mine[0].size, mine[0].legs.length, mine[0].wins, mine[0].losses, mine[0].pushes, mine[0].voids], ['A', 5, 4, 1, 1, 1, 1]);
  assert.deepEqual(R.userPicks(h, 9, null), []);
  assert.deepEqual(R.userPicks(h, 9, { list: [{ name: 'A', legs: [] }] }), []);
  // a leg saved without a game id belongs to the game its team played at about that time, and no other
  assert.equal(R.legInGame({ gameId: null, start: '2026-11-10T18:30Z', team: 'AAA' }, h.games[9]), true);
  assert.equal(R.legInGame({ gameId: null, start: '2026-11-17T18:00Z', team: 'AAA' }, h.games[9]), false);
  assert.equal(R.legInGame({ gameId: null, start: '2026-11-10T18:30Z', team: 'ZZZ' }, h.games[9]), false);
});

test('recap: the box score lists who logged a stat, in sections that fit the position', () => {
  const h = nfl();
  const box = R.boxScore(h, 9, { lines: new Map([['1|passYds', 249.5], ['1|passAtt', 30], ['2|rec', 5.5]]) });
  assert.deepEqual(box.teams.map((t) => [t.team, t.home]), [['AAA', false], ['OPP', true]]);
  const [aaa, opp] = box.teams, sec = (t, k) => t.sections.find((s) => s.key === k);
  assert.deepEqual(aaa.sections.map((s) => s.key), ['pass', 'rec']); // RB1 did not play; the quarterback's tackle opens no Defense section
  assert.deepEqual(opp.sections.map((s) => s.key), ['pass', 'def']);
  const qb = sec(aaa, 'pass').rows[0], col = (s, k) => s.cols.findIndex((c) => c.key === k);
  assert.equal(qb.cells[col(sec(aaa, 'pass'), 'passYds')].mark.side, 'over');
  assert.equal(qb.cells[col(sec(aaa, 'pass'), 'passAtt')].mark.side, 'push');
  assert.equal(qb.cells[col(sec(aaa, 'pass'), 'passCmp')].mark, null); // no line in the pick log: no mark
  assert.equal(sec(aaa, 'rec').rows[0].cells[col(sec(aaa, 'rec'), 'rec')].mark.side, 'under');
  assert.equal(sec(opp, 'def').rows[0].cells.every((c) => c.mark === null), true);
  assert.equal(R.boxScore(h, 9).teams[0].sections[0].rows[0].cells.every((c) => c.mark === null), true);
  assert.equal(R.boxScore(h, 99), null);
});

test('recap: a traded player is filed under the team he played for that night, and is not counted out for his old team', () => {
  // G1 played games 0-5 for AAA, then was traded to OPP (his team now). Game 2: AAA away at OPP.
  const h = league('nba', 8, {
    G1: { pos: 'G', team: 'OPP', was: 'AAA', games: every(6, () => ({ min: 34, pts: 22, reb: 4, ast: 6 })) },
    G2: { pos: 'G', team: 'AAA', games: every(8, () => ({ min: 30, pts: 15, ast: 5 })) },
    C1: { pos: 'C', team: 'OPP', games: every(8, () => ({ min: 28, pts: 12, reb: 10 })) },
  });
  const box = R.boxScore(h, 2), names = (t) => box.teams.find((x) => x.team === t).sections[0].rows.map((r) => r.player.n);
  assert.deepEqual(names('AAA'), ['G1', 'G2']);
  assert.deepEqual(names('OPP'), ['C1']);
  assert.equal(box.teams[0].sections[0].rows[0].cells.find((c) => c.text.includes('-')).text, '0-0'); // made-attempted cell
  // Game 7, after the trade: he has no line, but he is not AAA's player any more, and has no games yet with OPP
  assert.deepEqual(R.availability(h, { injuryById: new Map() }, 7), []);
  // What AAA's opponent allowed to guards in game 2 counts him, because he wore AAA that night
  h.dvp = { OPP: { b: { G: { pts: [40, 9], ast: [10, 3] } } } };
  assert.deepEqual(R.defenseVsPosition(h, 2).find((d) => d.team === 'OPP').rows.map((r) => [r.marketKey, r.allowed, r.season, r.rank, r.diff]), [['pts', 37, 40, 9, -3], ['ast', 11, 10, 3, 1]]);
});

test('recap: overtime comes only from the slate status; unknown stays unknown', () => {
  assert.deepEqual(R.wentToOvertime({ status: 'Final/OT' }), { periods: 1, label: 'Final/OT' });
  assert.equal(R.wentToOvertime({ status: 'Final/2OT' }).periods, 2);
  assert.equal(R.wentToOvertime({ status: 'Final' }), false);
  assert.equal(R.wentToOvertime(null), null); // the game has left the slate: nothing says either way
  assert.equal(R.wentToOvertime({ status: '8:25 - 2nd' }), null);
});

test('recap: closing spread and total are judged only when the numbers exist', () => {
  const g = { h: 'KC', a: 'NE', hs: 27, as: 20 };
  assert.equal(R.coverFacts(g, null), null);
  assert.equal(R.coverFacts(g, { spread: null, total: null }), null);
  assert.deepEqual(R.coverFacts(g, { spread: -3.5, total: 44.5 }), { spread: { fav: 'KC', dog: 'NE', by: 3.5, margin: 7, result: 'covered' }, total: { line: 44.5, points: 47, result: 'over' } });
  assert.equal(R.coverFacts(g, { spread: -7, total: 47 }).spread.result, 'push');
  assert.equal(R.coverFacts(g, { spread: -7, total: 47 }).total.result, 'push');
  assert.equal(R.coverFacts(g, { spread: -10.5 }).spread.result, 'missed');
  assert.equal(R.coverFacts(g, { spread: -10.5 }).total, null);
  const dog = R.coverFacts(g, { spread: 2.5, total: 50.5 }); // the road team was favoured and lost
  assert.deepEqual([dog.spread.fav, dog.spread.margin, dog.spread.result, dog.total.result], ['NE', -7, 'missed', 'under']);
});

test('recap: next opponent is the next game still to play, and missing when the slate does not have one', () => {
  const live = { slate: [
    { id: 's0', home: 'AAA', away: 'OPP', date: '2026-11-10T18:00Z', state: 'post' },
    { id: 's2', home: 'ZZZ', away: 'AAA', date: '2026-11-24T18:00Z', state: 'pre' },
    { id: 's1', home: 'AAA', away: 'YYY', date: '2026-11-17T18:00Z', state: 'pre' },
    { id: 's3', home: 'AAA', away: 'XXX', date: '2026-11-12T18:00Z', state: 'pre', statusName: 'STATUS_POSTPONED' }] };
  assert.deepEqual(R.nextOpponent(live, 'AAA', '2026-11-10T18:00Z'), { id: 's1', opp: 'YYY', home: true, date: '2026-11-17T18:00Z' });
  assert.equal(R.nextOpponent(live, 'OPP', '2026-11-10T18:00Z'), null);
  assert.equal(R.nextOpponent({ slate: [] }, 'AAA', '2026-11-10T18:00Z'), null);
  assert.equal(R.nextOpponent(null, 'AAA', '2026-11-10T18:00Z'), null);
  const nw = R.nextWeek(nfl(), live, 9);
  assert.deepEqual(nw.next.map((x) => [x.team, x.opp, x.home]), [['AAA', 'YYY', true]]); // OPP has no next game on the slate: left out, not guessed
  assert.deepEqual(R.nextWeek(nfl(), live, 99), { next: [], standouts: { up: [], down: [] }, defense: [], availability: [] });
});

test('recap: standouts are measured against the player\'s own season average', () => {
  const s = R.standouts(nfl(), 9);
  assert.deepEqual(s.up.map((x) => [x.player.n, x.marketKey, x.value, x.avg, x.games]), [['QB1', 'passYds', 260, 206, 10]]);
  assert.equal(s.down.length, 1);
  assert.equal(s.down[0].player.n, 'WR1'); assert.equal(s.down[0].value < s.down[0].avg, true); assert.equal(s.down[0].games, 10);
  assert.equal([...s.up, ...s.down].some((x) => x.player.n === 'QB2' || x.player.n === 'LB1'), false); // right on their average: nothing to say
  // too few games to have an average worth quoting
  const thin = league('nfl', 3, { QB1: { pos: 'QB', games: every(3, (gi) => ({ passAtt: 30, passYds: gi === 2 ? 400 : 200 })) } });
  assert.deepEqual(R.standouts(thin, 2), { up: [], down: [] });
});

test('recap: defense vs position needs a season figure, and says nothing without one', () => {
  const h = nfl();
  assert.deepEqual(R.defenseVsPosition(h, 9), []);
  h.dvp = { OPP: { b: { QB: { passYds: [221.4, 12] }, WR: { recYds: [150, 20] } } }, AAA: { b: { QB: { passYds: [300.2, 30] } } } };
  const d = R.defenseVsPosition(h, 9);
  assert.deepEqual(d.map((x) => [x.team, x.opp, x.rows.map((r) => [r.bucket, r.allowed, r.season, r.rank])]), [['AAA', 'OPP', [['QB', 310, 300.2, 30]]], ['OPP', 'AAA', [['QB', 260, 221.4, 12], ['WR', 8, 150, 20]]]]);
  assert.equal(d[1].rows[0].diff, 38.6);
});

test('recap: out, limited and listed-now cover regulars only, with what the injury report says today', () => {
  const h = nfl();
  const live = { injuryById: new Map([['3', { status: 'Out', note: 'RB1 (hamstring) will not play.' }], ['1', { status: 'Questionable', note: 'QB1 (ankle) was limited.' }], ['4', { status: 'Active', note: '' }]]) };
  const [aaa, ...rest] = R.availability(h, live, 9);
  assert.equal(rest.length, 0); // OPP: everyone played and nobody is listed
  assert.deepEqual(aaa.out.map((x) => [x.player.n, x.missed, x.status, x.part]), [['RB1', 1, 'Out', 'hamstring']]);
  assert.deepEqual(aaa.listed.map((x) => [x.player.n, x.status, x.part]), [['QB1', 'Questionable', 'ankle']]);
  assert.deepEqual(aaa.limited, []);
  assert.deepEqual(R.availability(h, { injuryById: new Map() }, 9)[0].out.map((x) => [x.player.n, x.status]), [['RB1', null]]);
  // a low-usage game is "limited"
  const lim = league('nfl', 8, { WR1: { pos: 'WR', games: every(8, (gi) => (gi === 7 ? { tackles: 1 } : { targets: 9, rec: 6, recYds: 80 })) } });
  delete lim.games[7].rc;
  assert.match(R.availability(lim, null, 7)[0].limited[0].text, /no targets or carries/);
});

test('recap: recent results are the last days of finished games, newest first, grouped by day', () => {
  const games = ['2026-12-10T18:00Z', '2026-12-14T01:20Z', '2026-12-19T18:00Z', '2026-12-19T21:25Z', '2026-12-21T01:20Z', '2026-12-25T18:00Z'].map((d, i) => ({ id: `g${i}`, d, t: 2, h: 'AAA', a: 'OPP', hs: 1, as: 0 }));
  const h = league('nfl', 0, {}, { games });
  const opts = { now: Date.parse('2026-12-22T00:50Z'), days: 7, dayOf: (iso) => iso.slice(0, 10) };
  const out = R.recentResults(h, opts);
  assert.deepEqual(out.map((d) => [d.day, d.games.map((g) => g.game.id)]), [['2026-12-21', ['g4']], ['2026-12-19', ['g3', 'g2']], ['2026-12-14', ['g1']]]); // not the game 12 days back, not the one still to come
  assert.deepEqual(R.recentResults(h, { ...opts, skip: new Set(['g4', 'g3']) }).map((d) => d.games.length), [1, 1]);
  assert.deepEqual(R.recentResults(h, { ...opts, now: Date.parse('2027-03-01T00:00Z') }), []); // out of season: nothing to list
});

test('recap: seconds are shown as a game clock', () => {
  assert.equal(R.clock(1884), '31:24');
  assert.equal(R.clock(2057), '34:17');
  assert.equal(R.clock(65), '1:05');
  assert.equal(R.clock(0), '0:00');
  assert.equal(R.clock(2211), '36:51'); // overtime runs past half an hour
  for (const bad of [null, undefined, NaN, -1, 12.5, '1884', {}]) assert.equal(R.clock(bad), null);
});

test('recap: time of possession is split between the two teams, away first; absent or broken data is null', () => {
  const g = { h: 'SEA', a: 'NE', hs: 13, as: 10, tp: [1543, 2057], pl: [48, 67] };
  const p = R.possession(g);
  assert.deepEqual(p.away, { team: 'NE', secs: 2057, clock: '34:17', plays: 67, share: 57.1 });
  assert.deepEqual(p.home, { team: 'SEA', secs: 1543, clock: '25:43', plays: 48, share: 42.9 });
  assert.equal(Math.round((p.away.share + p.home.share) * 10) / 10, 100);
  assert.equal(R.possession({ h: 'SEA', a: 'NE', tp: [1543, 2057] }).home.plays, null);
  for (const bad of [{ h: 'A', a: 'B' }, { tp: [1543] }, { tp: [1543, 0] }, { tp: ['25:43', '34:17'] }, { tp: [1543, null] }, null]) assert.equal(R.possession(bad), null);
});

test('recap: the game-card line gives the player\'s team first, the opponent in brackets, and plays when stored', () => {
  const g = { h: 'SEA', a: 'NE', tp: [1543, 2057], pl: [48, 67] };
  assert.equal(R.possessionNote(g, true), 'Time of possession 25:43 (NE 34:17) · 48 plays');
  assert.equal(R.possessionNote(g, false), 'Time of possession 34:17 (SEA 25:43) · 67 plays');
  assert.equal(R.possessionNote({ h: 'SEA', a: 'NE', tp: [1543, 2057] }, false), 'Time of possession 34:17 (SEA 25:43)');
  assert.equal(R.possessionNote({ h: 'SEA', a: 'NE' }, true), null);
});
