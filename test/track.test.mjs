import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  americanToDecimal, gradeValue, profitOf, hydrateHistory, actualValue, gradePlays, recordPlays,
  suggestedPlays, mergeLedger, summarize, prune, gradeEntry, playKey, runTrack,
} from '../scripts/lib/track.mjs';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const LATER = '2026-12-20T18:00Z';

// A tiny NFL history: two finished games. Q played both (G2: 200 pass yds, 1 TD, 12 rush yds); W missed G2.
function nflHistory() {
  const stats = ['passCmp', 'passAtt', 'passYds', 'passTD', 'passInt', 'rushAtt', 'rushYds', 'rushTD', 'rushLong', 'rec', 'recYds', 'recTD', 'recLong', 'targets', 'tackles', 'soloTackles', 'sacks', 'defInt', 'fgm', 'fga', 'xpm', 'kickPts', 'fumLost'];
  const row = (gi, s) => [gi, 1, 1, ...stats.map((k) => s[k] ?? 0)];
  return hydrateHistory({
    league: 'nfl',
    games: [{ id: 'G1', d: '2026-12-13T18:00Z', h: 'AAA', a: 'BBB', hs: 20, as: 17 }, { id: 'G2', d: LATER, h: 'AAA', a: 'CCC', hs: 30, as: 10 }],
    groups: { all: { stats, players: [
      { id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', g: [row(0, { passYds: 250, passTD: 2 }), row(1, { passYds: 200, passTD: 1, rushYds: 12 })] },
      { id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', g: [row(0, { rec: 5, recYds: 60 })] }, // missed G2
    ] } },
  }, 'nfl');
}

const play = (o) => {
  const p = { league: 'nfl', kind: 'staked', gameId: 'G2', start: LATER, playerId: 'Q', group: 'all', marketKey: 'passYds', market: 'Passing Yards', line: 225.5, side: 'under', price: -110, units: 1, result: 'pending', actual: null, profit: null, ...o };
  p.key = playKey(p);
  return p;
};

test('american odds to decimal', () => {
  assert.equal(americanToDecimal(150), 2.5);
  assert.ok(Math.abs(americanToDecimal(-110) - 1.909090909) < 1e-6);
  assert.equal(americanToDecimal(null), null);
});

test('gradeValue: win/loss/push for over and under', () => {
  assert.equal(gradeValue('over', 20.5, 21), 'win');
  assert.equal(gradeValue('over', 20.5, 20), 'loss');
  assert.equal(gradeValue('under', 20.5, 20), 'win');
  assert.equal(gradeValue('under', 20.5, 21), 'loss');
  assert.equal(gradeValue('over', 20, 20), 'push');
  assert.equal(gradeValue('under', 20, 20), 'push');
});

test('profitOf at plus and minus prices', () => {
  assert.equal(profitOf('win', 1, 150), 1.5);
  assert.equal(profitOf('win', 2, -110), 1.8182);
  assert.equal(profitOf('win', 0.5, -200), 0.25);
  assert.equal(profitOf('loss', 0.75, 150), -0.75);
  assert.equal(profitOf('loss', 1, -110), -1);
  assert.equal(profitOf('push', 1, -110), 0);
  assert.equal(profitOf('void', 1, -110), 0);
  assert.equal(profitOf('win', 0, null), 0); // a lean has no stake
});

test('actualValue: final, did-not-play, and not-yet-final games', () => {
  const h = nflHistory();
  assert.deepEqual(actualValue(h, { playerId: 'Q', marketKey: 'passYds', gameId: 'G2' }), { state: 'final', value: 200 });
  assert.deepEqual(actualValue(h, { playerId: 'Q', marketKey: 'passRushYds', gameId: 'G2' }), { state: 'final', value: 212 });
  assert.equal(actualValue(h, { playerId: 'W', marketKey: 'rec', gameId: 'G2' }).state, 'void');
  assert.equal(actualValue(h, { playerId: 'Q', marketKey: 'passYds', gameId: 'G9' }).state, 'pending');
});

test('gradePlays: win/loss/push/void for over and under with unit profit', () => {
  const h = nflHistory();
  const plays = [
    play({ side: 'under', line: 225.5, price: -110, units: 1 }), // 200 -> win
    play({ marketKey: 'passTD', side: 'over', line: 1.5, price: 120, units: 0.5 }), // 1 TD -> loss
  ];
  plays.push(play({ marketKey: 'passTD', side: 'under', line: 1, price: -105, units: 1 })); // 1 -> push
  plays.push(play({ playerId: 'W', marketKey: 'rec', side: 'over', line: 4.5, price: -110, units: 1 })); // did not play -> void
  plays.push(play({ marketKey: 'rushYds', side: 'over', line: 9.5, price: 150, units: 1 })); // 12 -> win at +150
  plays.push(play({ gameId: 'G9', marketKey: 'passAtt' })); // not final -> pending
  const { plays: g, graded } = gradePlays(plays, { nfl: h }, NOW);
  assert.equal(graded, 5);
  assert.deepEqual(g.map((p) => p.result), ['win', 'loss', 'push', 'void', 'win', 'pending']);
  assert.deepEqual(g.map((p) => p.profit), [0.9091, -0.5, 0, 0, 1.5, null]);
  assert.equal(g[0].actual, 200);
  assert.equal(g[3].actual, null);
  // Running again changes nothing.
  assert.equal(gradePlays(g, { nfl: h }, NOW).graded, 0);
});

test('a play whose game never shows up is voided after a week, not before', () => {
  const h = nflHistory();
  const p = play({ gameId: 'G9' });
  assert.equal(gradePlays([p], { nfl: h }, Date.parse(LATER) + 3 * 86400000).plays[0].result, 'pending');
  assert.equal(gradePlays([p], { nfl: h }, Date.parse(LATER) + 8 * 86400000).plays[0].result, 'void');
});

// Minimal board rows, shaped like bookRows output.
const boardRow = (o = {}) => ({
  player: { id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', group: 'all' },
  marketKey: 'passYds', market: { label: 'Passing Yards' }, line: 225.5,
  lineRec: { gid: 'G2', start: LATER, live: false, books: [{ b: 'Book', o: -110, u: -110 }] },
  game: { id: 'G2', date: LATER, state: 'pre', home: 'AAA', away: 'CCC' }, opp: 'CCC',
  mkt: { over: 0.5 }, rec: { hits: 4, misses: 8 }, star: 3,
  why: { verdict: 'under', score: -3, list: [{ label: 'Season record', dir: -1, weight: 1.5, text: 'Under in 8 of 12.' }, { label: 'Matchup', dir: 1, weight: 1.5, text: 'Soft defense.' }, { label: 'Form', dir: -1, weight: 1, text: 'Down lately.' }] },
  bet: { units: 1, side: 'under', price: -110, book: 'Book', prob: 0.6, ev: 0.14 },
  ...o,
});

test('suggestedPlays: staked rows, strong unpriced leans, nothing started or unpriced-weak', () => {
  const rows = [
    boardRow(),
    boardRow({ player: { id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', group: 'all' }, marketKey: 'rec', mkt: null, bet: null, why: { verdict: 'over', score: 4.5, list: [{ label: 'x', dir: 1, weight: 1, text: 'up' }] } }),
    boardRow({ player: { id: 'S', n: 'Started', t: 'AAA', p: 'RB', group: 'all' }, lineRec: { gid: 'G1', start: '2026-12-20T11:00Z' } }),
    boardRow({ player: { id: 'L', n: 'Long', t: 'AAA', p: 'WR', group: 'all' }, marketKey: 'recLong' }),
    boardRow({ player: { id: 'P', n: 'Priced Pass', t: 'AAA', p: 'TE', group: 'all' }, bet: { units: 0, side: 'over', price: -110 } }),
    boardRow({ marketKey: 'tackles', market: { label: 'Tackles + Assists', sum: ['tackles'] } }), // a QB tackles prop: not his position
  ];
  const out = suggestedPlays('nfl', rows, NOW);
  assert.deepEqual(out.map((p) => [p.playerId, p.kind, p.side, p.units]), [['Q', 'staked', 'under', 1], ['W', 'lean', 'over', 0]]);
  assert.equal(out[0].key, 'nfl|G2|Q|passYds');
  assert.deepEqual(out[0].reasons.map((r) => r.label), ['Season record', 'Form']); // only reasons backing the under
  assert.equal(out[1].price, null);
});

test('record once: a second run with a moved line keeps the original line', () => {
  const first = suggestedPlays('nfl', [boardRow()], NOW);
  let { plays, added } = recordPlays([], first, NOW);
  assert.equal(added, 1);
  const moved = suggestedPlays('nfl', [boardRow({ line: 240.5, bet: { units: 1, side: 'under', price: -130, book: 'Book', prob: 0.6, ev: 0.1 } })], NOW + 3600000);
  ({ plays, added } = recordPlays(plays, moved, NOW + 3600000));
  assert.equal(added, 0);
  assert.equal(plays.length, 1);
  assert.equal(plays[0].line, 225.5);
  assert.equal(plays[0].price, -110);
});

test('recordPlays refuses a game that has already started', () => {
  const c = play({ start: '2026-12-20T11:00Z' });
  assert.equal(recordPlays([], [c], NOW).added, 0);
});

test('mergeLedger keeps the previous copy and adds new keys; prune drops old plays', () => {
  const prev = [play({ line: 200.5, result: 'win', profit: 0.9 })];
  const next = [play({ line: 230.5 }), play({ marketKey: 'passTD', line: 1.5 })];
  const merged = mergeLedger(prev, next);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((p) => p.marketKey === 'passYds').line, 200.5);
  const old = play({ marketKey: 'rushYds', start: '2026-07-01T18:00Z' });
  assert.equal(prune([...merged, old], NOW).length, 2);
});

test('summary arithmetic: win rate excludes pushes, ROI on units staked', () => {
  const g = (o) => play({ marketKey: `m${Math.random()}`, ...o });
  const plays = [
    g({ result: 'win', units: 1, price: -110, profit: 0.9091, side: 'over' }),
    g({ result: 'win', units: 2, price: 150, profit: 3, side: 'under' }),
    g({ result: 'loss', units: 1, profit: -1, side: 'under' }),
    g({ result: 'push', units: 1, profit: 0, side: 'over' }),
    g({ result: 'void', units: 1, profit: 0, side: 'over' }),
    g({ result: 'pending', units: 1, profit: null, side: 'over' }),
    g({ kind: 'lean', result: 'loss', units: 0, price: null, profit: 0, side: 'over' }),
    g({ league: 'nba', result: 'win', units: 0.5, price: 100, profit: 0.5, side: 'over' }),
  ];
  const s = summarize(plays);
  const o = s.overall;
  assert.equal(o.plays, 8);
  assert.deepEqual([o.wins, o.losses, o.pushes, o.voids, o.pending, o.graded], [3, 2, 1, 1, 1, 6]);
  assert.equal(o.winRate, 0.6);
  assert.equal(o.unitsStaked, 5.5); // 1 + 2 + 1 + 1(push) + 0(lean) + 0.5
  assert.equal(o.unitsWon, 3.41);
  assert.equal(o.roi, Math.round((3.41 / 5.5) * 1e4) / 1e4);
  assert.equal(s.leagues.nfl.plays, 7);
  assert.equal(s.leagues.nba.unitsWon, 0.5);
  assert.equal(s.leagues.mlb.winRate, null);
  assert.equal(o.byKind.lean.losses, 1);
  assert.equal(o.byKind.lean.unitsStaked, 0);
  assert.equal(o.bySide.under.wins, 1);
  assert.equal(o.bySide.under.losses, 1);
});

test('gradeEntry: legs hit, flex/power payouts, manual check on a void', () => {
  const h = nflHistory();
  const leg = (o) => ({ player: 'Quarter Back', playerId: 'Q', gameId: 'G2', marketKey: 'passYds', line: 190.5, side: 'over', ...o });
  const six = [leg(), leg({ marketKey: 'passTD', line: 0.5 }), leg({ marketKey: 'rushYds', line: 10.5 }), leg({ marketKey: 'passAtt', line: 0.5, side: 'under' }), leg({ marketKey: 'passCmp', line: 0.5, side: 'under' }), leg({ marketKey: 'passInt', line: 0.5, side: 'under' })];
  let e = gradeEntry({ name: 'P', legs: six }, 'nfl', { nfl: h });
  assert.equal(e.hits, 6);
  assert.equal(e.flexMultiplier, 25);
  assert.equal(e.powerMultiplier, 37.5);
  const twoMiss = [...six.slice(0, 4), leg({ marketKey: 'passCmp', line: 0.5, side: 'over' }), leg({ marketKey: 'passInt', line: 0.5, side: 'over' })];
  e = gradeEntry({ name: 'A', legs: twoMiss }, 'nfl', { nfl: h });
  assert.equal(e.status, 'graded');
  assert.equal(e.hits, 4);
  assert.equal(e.misses, 2);
  assert.equal(e.flexMultiplier, 0.4);
  assert.equal(e.powerMultiplier, 0);
  e = gradeEntry({ name: 'B', legs: [...six.slice(0, 5), leg({ playerId: 'W', marketKey: 'rec', line: 2.5 })] }, 'nfl', { nfl: h });
  assert.equal(e.status, 'needs manual check');
  assert.equal(e.flexMultiplier, null);
  e = gradeEntry({ name: 'C', legs: [...six.slice(0, 5), leg({ gameId: 'G9' })] }, 'nfl', { nfl: h });
  assert.equal(e.status, 'pending');
  assert.equal(e.pending, 1);
});

test('runTrack merges with the previous track.json and grades picks files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'track-'));
  const data = join(dir, 'data'), picks = join(dir, 'picks');
  await mkdir(data); await mkdir(picks);
  const h = nflHistory();
  const raw = { league: 'nfl', games: h.games, groups: { all: { stats: h.groups.all.stats, players: h.groups.all.players.map(({ id, n, t, p, g }) => ({ id, n, t, p, g })) } } };
  await writeFile(join(data, 'nfl.json'), JSON.stringify(raw));
  const prev = play({ line: 225.5 });
  await writeFile(join(data, 'track.json'), JSON.stringify({ plays: [prev] }));
  await writeFile(join(picks, '2026-12-20-nfl-test.json'), JSON.stringify({ slate: 'NFL test', entries: [{ name: 'A', legs: [{ player: 'Q', playerId: 'Q', gameId: 'G2', marketKey: 'passYds', line: 190.5, side: 'over' }] }] }));
  const { out } = await runTrack({ dataDir: data, picksDir: picks, now: NOW, leagues: ['nfl'] });
  assert.equal(out.plays.length, 1);
  assert.equal(out.plays[0].result, 'win');
  assert.equal(out.summary.overall.unitsWon, 0.91);
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].hits, 1);
  assert.equal(out.entries[0].status, 'needs manual check'); // 1-leg entry: no assumed table applies
  const onDisk = JSON.parse(await readFile(join(data, 'track.json'), 'utf8'));
  assert.equal(onDisk.plays[0].key, prev.key);
});
