import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  americanToDecimal, gradeValue, profitOf, hydrateHistory, actualValue, gradePlays, recordPlays,
  suggestedPlays, mergeLedger, summarize, foldOld, migratePlay, stat, dimsOf, calBucket, gradeEntry, playKey, runTrack, MOVED_MS,
} from '../scripts/lib/track.mjs';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const LATER = '2026-12-20T18:00Z';
const AFTER = Date.parse('2026-12-20T22:30Z'); // G2 is over: grading happens here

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
  assert.deepEqual(actualValue(h, { playerId: 'Q', marketKey: 'passYds', gameId: 'G2' }), { state: 'final', basis: 'line', value: 200 });
  assert.deepEqual(actualValue(h, { playerId: 'Q', marketKey: 'passRushYds', gameId: 'G2' }), { state: 'final', basis: 'line', value: 212 });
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
  const { plays: g, graded } = gradePlays(plays, { nfl: h }, AFTER);
  assert.equal(graded, 5);
  assert.deepEqual(g.map((p) => p.result), ['win', 'loss', 'push', 'void', 'win', 'pending']);
  assert.deepEqual(g.map((p) => p.profit), [0.9091, -0.5, 0, 0, 1.5, null]);
  assert.equal(g[0].actual, 200);
  assert.equal(g[3].actual, null);
  // Running again changes nothing.
  assert.equal(gradePlays(g, { nfl: h }, AFTER).graded, 0);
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

test('suggestedPlays: every over/under call once, with kind staked / top / lean', () => {
  const W = { id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', group: 'all' };
  const rows = [
    boardRow(),
    boardRow({ player: W, marketKey: 'rec', mkt: null, bet: null, est: 0.62, why: { verdict: 'over', score: 4.5, list: [{ key: 'form', label: 'Recent form', dir: 1, weight: 1, text: 'up' }] } }),
    boardRow({ player: { ...W, id: 'W2' }, marketKey: 'rec', mkt: null, bet: null, est: 0.55, lowN: 1, why: { verdict: 'over', score: 1.6, list: [{ key: 'season', label: 'Season record', dir: 1, weight: 1.5, text: 'x' }, { key: 'out:77', label: 'X is out', pos: 'QB', dir: -1, weight: 2, text: 'y' }] } }),
    boardRow({ player: { ...W, id: 'N' }, bet: { units: 0, side: 'over', price: -110, prob: 0.52 }, why: { verdict: 'none', score: 0.5, list: [] } }), // no lean: not a call
    boardRow({ player: { id: 'S', n: 'Started', t: 'AAA', p: 'RB', group: 'all' }, lineRec: { gid: 'G1', start: '2026-12-20T11:00Z' } }),
    boardRow({ player: { id: 'L', n: 'Long', t: 'AAA', p: 'WR', group: 'all' }, marketKey: 'recLong' }),
    boardRow({ player: { id: 'R', n: 'Ref', t: 'AAA', p: 'WR', group: 'all' }, reference: true }),
    boardRow({ marketKey: 'tackles', market: { label: 'Tackles + Assists', sum: ['tackles'] } }), // a QB tackles prop: not his position
  ];
  // Seven unstaked leans would push W2 out of the top-6 strip; here there are only two, so pad with weak ones.
  for (let i = 0; i < 6; i++) rows.push(boardRow({ player: { ...W, id: `P${i}` }, marketKey: 'rec', mkt: null, bet: null, why: { verdict: 'under', score: -2 - i * 0.01, list: [] } }));
  const out = suggestedPlays('nfl', rows, NOW);
  const kinds = Object.fromEntries(out.map((p) => [p.playerId, p.kind]));
  assert.equal(kinds.Q, 'staked');
  assert.equal(kinds.W, 'top'); // score 4.5
  assert.equal(kinds.W2, 'lean'); // weakest call, outside the strip
  assert.ok(!('N' in kinds) && !('S' in kinds) && !('L' in kinds) && !('R' in kinds));
  assert.equal(out.length, 1 + 1 + 1 + 6);
  assert.equal(out.filter((p) => p.playerId === 'Q').length, 1); // the tackles row was dropped
  const q = out.find((p) => p.playerId === 'Q'), w2 = out.find((p) => p.playerId === 'W2');
  assert.equal(q.key, 'nfl|G2|Q|passYds');
  assert.deepEqual(q.reasons.map((r) => r.label), ['Season record', 'Form']); // only reasons backing the under
  assert.equal(q.prob, 0.6); assert.equal(q.probSrc, 'price');
  assert.equal(w2.prob, 0.55); assert.equal(w2.probSrc, 'record');
  assert.deepEqual(w2.flags, { low: true, qb: true, inj: false });
  assert.deepEqual(w2.why, [{ label: 'season', dir: 1, weight: 1.5 }, { label: 'out', dir: -1, weight: 2 }]);
  assert.equal(w2.reasons, null); // text kept only for staked/top
  // A second pass records nothing new.
  const first = recordPlays([], out, NOW);
  assert.equal(recordPlays(first.plays, suggestedPlays('nfl', rows, NOW + 60000), NOW + 60000).added, 0);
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

test('mergeLedger keeps the previous copy and adds new keys', () => {
  const prev = [play({ line: 200.5, result: 'win', profit: 0.9 })];
  const next = [play({ line: 230.5 }), play({ marketKey: 'passTD', line: 1.5 })];
  const merged = mergeLedger(prev, next);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((p) => p.marketKey === 'passYds').line, 200.5);
});

let seq = 0;
const g = (o) => play({ marketKey: 'passYds', gameId: `X${seq++}`, ...o });
const mixed = () => [
  g({ result: 'win', units: 1, price: -110, profit: 0.9091, side: 'over', score: 2, prob: 0.57 }),
  g({ result: 'win', units: 2, price: 150, profit: 3, side: 'under', score: -3, prob: 0.62 }),
  g({ result: 'loss', units: 1, profit: -1, side: 'under', score: -4.5, prob: 0.52 }),
  g({ result: 'push', units: 1, profit: 0, side: 'over', score: 2 }),
  g({ result: 'void', units: 1, profit: 0, side: 'over' }),
  g({ result: 'pending', units: 1, profit: null, side: 'over' }),
  g({ kind: 'lean', result: 'loss', units: 0, price: null, profit: 0, side: 'over', score: 1.7, star: 50 }),
  g({ league: 'nba', marketKey: 'pts', result: 'win', units: 0.5, price: 100, profit: 0.5, side: 'over', score: 5, star: 3 }),
];

test('summary arithmetic: accuracy excludes pushes/voids, ROI on staked units only', () => {
  const s = summarize(mixed(), {}, NOW);
  const o = s.overall;
  assert.equal(o.plays, 8);
  assert.equal(o.pending, 1);
  assert.deepEqual([o.all.wins, o.all.losses, o.all.pushes, o.all.voids, o.all.n], [3, 2, 1, 1, 5]);
  assert.equal(o.all.accuracy, 0.6);
  assert.equal(o.all.enough, false);
  assert.equal(o.all.note, 'too few to judge');
  assert.equal(o.units.unitsStaked, 5.5); // 1 + 2 + 1 + 1(push) + 0.5; the lean adds nothing
  assert.equal(o.units.unitsWon, 3.41);
  assert.equal(o.units.roi, Math.round((3.4091 / 5.5) * 1e4) / 1e4); // ROI uses unrounded units won
  assert.equal(s.leagues.nfl.plays, 7);
  assert.equal(s.leagues.nba.all.wins, 1);
  assert.equal(s.leagues.mlb.all.accuracy, null);
  assert.equal(o.byKind.lean.losses, 1);
  assert.equal(o.bySide.under.wins, 1);
  assert.equal(o.bySide.under.losses, 1);
  assert.deepEqual([o.byStrength['1.5-2.5'].n, o.byStrength['2.5-4'].n, o.byStrength['4+'].n], [2, 1, 2]);
  assert.equal(o.byPopularity.star.n, 1); // star 3 (nba) — the fixture's NFL plays have no star rank except 50
  assert.equal(o.byMarket[0].label, 'Passing Yards');
  assert.equal(o.last7.n, 5); // every fixture game is within the last 7 days
});

test('stat: Wilson range and the too-few flag', () => {
  const s = stat([18, 12, 3, 1, 0, 0, 0, 0]);
  assert.equal(s.n, 30);
  assert.equal(s.accuracy, 0.6);
  assert.equal(s.enough, true);
  assert.equal(s.note, null);
  assert.ok(Math.abs(s.low - 0.4232) < 0.001 && Math.abs(s.high - 0.7541) < 0.001);
  const few = stat([5, 4, 0, 0, 0, 0, 0, 0]);
  assert.equal(few.enough, false);
  assert.equal(few.note, 'too few to judge');
  assert.equal(stat().accuracy, null);
});

test('by reason: with-the-pick vs against-the-pick counts, and needs-review threshold', () => {
  const why = (d) => [{ label: 'matchup', dir: d, weight: 1.5 }];
  const plays = [
    g({ side: 'over', why: why(1), result: 'win' }), // with, win
    g({ side: 'over', why: why(1), result: 'loss' }), // with, loss
    g({ side: 'under', why: why(-1), result: 'loss' }), // with (points under), loss
    g({ side: 'under', why: why(1), result: 'win' }), // against, win
    g({ side: 'over', why: [...why(1), { label: 'out', dir: 1, weight: 2 }, { label: 'out', dir: 1, weight: 0.25 }], result: 'push' }),
  ];
  assert.deepEqual(dimsOf(plays[3]).filter((d) => d.startsWith('r')), ['ra:matchup']);
  const r = summarize(plays, {}, NOW).overall.byReason;
  const m = r.find((x) => x.id === 'matchup');
  assert.deepEqual([m.with.wins, m.with.losses, m.with.pushes, m.against.wins, m.against.losses], [1, 2, 1, 1, 0]);
  assert.equal(m.name, 'Matchup');
  assert.equal(m.needsReview, false); // too few
  assert.equal(r.find((x) => x.id === 'out').with.pushes, 1); // two "out" reasons count once per pick
  // 10 wins, 25 losses with the reason: range below 50% with 35 graded picks.
  const bad = [];
  for (let i = 0; i < 35; i++) bad.push(g({ side: 'over', why: why(1), result: i < 10 ? 'win' : 'loss' }));
  const m2 = summarize(bad, {}, NOW).overall.byReason[0];
  assert.equal(m2.with.n, 35);
  assert.ok(m2.with.high < 0.5);
  assert.equal(m2.needsReview, true);
});

test('calibration buckets: predicted average vs actual', () => {
  assert.deepEqual([0.49, 0.5, 0.549, 0.55, 0.6, 0.65, 0.8].map(calBucket), ['<50', '50-55', '50-55', '55-60', '60-65', '65+', '65+']);
  const plays = [
    g({ prob: 0.56, result: 'win' }), g({ prob: 0.58, result: 'loss' }), g({ prob: 0.57, result: 'push' }),
    g({ prob: 0.7, result: 'win' }), g({ prob: null, result: 'win' }),
  ];
  const cal = summarize(plays, {}, NOW).overall.calibration;
  assert.deepEqual(cal.map((c) => c.bucket), ['55-60', '65+']);
  assert.equal(cal[0].n, 2);
  assert.equal(cal[0].predicted, 0.57); // the push is left out of the average
  assert.equal(cal[0].accuracy, 0.5);
  assert.equal(cal[1].predicted, 0.7);
});

test('fold: old graded rows move to daily counters and all-time totals do not change', () => {
  const old = '2026-11-20T18:00Z', veryOld = '2026-08-01T18:00Z';
  const plays = [
    ...mixed(),
    g({ start: old, result: 'win', units: 1, price: 100, profit: 1, side: 'under', score: -2.6, prob: 0.6, why: [{ label: 'form', dir: -1, weight: 1 }] }),
    g({ start: old, result: 'loss', kind: 'lean', units: 0, side: 'over', score: 1.6, why: [{ label: 'form', dir: -1, weight: 1 }] }),
    g({ start: veryOld, result: 'win', kind: 'top', units: 0, side: 'over', score: 4.2 }),
    g({ start: old, result: 'pending' }), // ungraded: never folded
  ];
  const before = summarize(plays, {}, NOW);
  const { plays: kept, daily, folded } = foldOld(plays, {}, NOW);
  assert.equal(folded, 3);
  assert.equal(kept.length, plays.length - 3);
  assert.ok(kept.some((p) => p.start === old && p.result === 'pending'));
  assert.ok(daily['2026-11-20'].nfl.all); // within 60 days: still a day counter
  assert.ok(daily['2026-08'] && !daily['2026-08-01']); // older: merged into its month
  const after = summarize(kept, daily, NOW);
  const sorted = (x) => (Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted(x[k])])) : x);
  const strip = (s) => JSON.stringify(sorted({ ...s, overall: { ...s.overall, plays: 0, pending: 0, pendingByKind: 0 }, leagues: Object.fromEntries(Object.entries(s.leagues).map(([k, v]) => [k, { ...v, plays: 0, pending: 0, pendingByKind: 0 }])) }));
  assert.equal(strip(after), strip(before));
  // Folding again (nothing old left) changes nothing, and size-capped folding keeps totals too.
  const tight = foldOld(plays, {}, NOW, { maxBytes: 600 });
  assert.ok(tight.plays.length < kept.length);
  assert.ok(tight.plays.some((p) => p.result === 'pending' && p.start === old)); // ungraded rows survive the size cap
  assert.equal(strip(summarize(tight.plays, tight.daily, NOW)), strip(before));
});

test('migration: an old-format ledger loads without crashing; missing fields are unknown', () => {
  const v1 = { key: 'nfl|G2|Q|passYds', league: 'nfl', kind: 'lean', gameId: 'G2', start: LATER, playerId: 'Q', marketKey: 'passYds', market: 'Passing Yards', line: 225.5, side: 'under', price: null, units: 0, score: 3, star: null, reasons: [{ label: 'x', text: 'y' }], result: 'win', actual: 200, profit: 0 };
  const m = migratePlay(v1);
  assert.equal(m.kind, 'top'); // v1 leans were the strong ones
  assert.equal(m.why, null);
  assert.equal(m.prob, null);
  assert.equal(m.flags, null);
  assert.equal(m.v, 1);
  assert.equal(migratePlay({ nokey: true }), null);
  const s = summarize([m], {}, NOW).overall;
  assert.equal(s.all.wins, 1);
  assert.equal(s.byKind.top.wins, 1);
  assert.deepEqual(s.byReason, []);
  assert.deepEqual(s.calibration, []);
  // A v2 lean stays a lean.
  assert.equal(migratePlay({ ...v1, v: 2 }).kind, 'lean');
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
  const { out } = await runTrack({ dataDir: data, picksDir: picks, now: AFTER, leagues: ['nfl'] });
  assert.equal(out.plays.length, 1);
  assert.equal(out.plays[0].result, 'win');
  assert.equal(out.summary.overall.units.unitsWon, 0.91);
  assert.equal(out.summary.overall.all.wins, 1);
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].hits, 1);
  assert.equal(out.entries[0].status, 'needs manual check'); // 1-leg entry: no assumed table applies
  const onDisk = JSON.parse(await readFile(join(data, 'track.json'), 'utf8'));
  assert.equal(onDisk.plays[0].key, prev.key);
});

// ---------------------------------------------------------------------------
// Honest grading: each awkward case, one test.
// ---------------------------------------------------------------------------

// Same history, with ESPN's game roster for G2: W played without a stat, B (a backup) did not play.
function nflHistoryWithRoster() {
  const h = nflHistory();
  h.games[1].np = { z: ['W', 'LINEMAN'], x: ['B'] };
  return h;
}

test('nothing is graded before its recorded start, even if a "final" shows up early', () => {
  const h = nflHistory();
  const p = play({ side: 'under', line: 225.5 });
  const early = gradePlays([p], { nfl: h }, NOW); // NOW is six hours before kickoff
  assert.equal(early.graded, 0);
  assert.equal(early.plays[0].result, 'pending');
  assert.equal(gradePlays([p], { nfl: h }, AFTER).plays[0].result, 'win');
});

test('a recorded pick is never rewritten: grading touches only the grade fields', () => {
  const h = nflHistory();
  const p = play({ side: 'under', line: 225.5, price: -110, units: 1, recordedAt: '2026-12-20T11:00:00.000Z' });
  const frozen = JSON.parse(JSON.stringify(p));
  // After kickoff the board shows a different line and side for the same player and market.
  const late = suggestedPlays('nfl', [boardRow({ line: 180.5, bet: { units: 2, side: 'over', price: 150, book: 'Other', prob: 0.7, ev: 0.3 } })], AFTER);
  assert.equal(late.length, 0); // started games are not even candidates
  const forced = [play({ line: 180.5, side: 'over', price: 150, units: 2 })]; // same key, hand-built
  const rec = recordPlays([p], forced, AFTER);
  assert.equal(rec.added, 0);
  const g = gradePlays(rec.plays, { nfl: h }, AFTER).plays[0];
  const grade = new Set(['result', 'actual', 'profit', 'note', 'gradedAt']);
  for (const k of Object.keys(frozen)) if (!grade.has(k)) assert.deepEqual(g[k], frozen[k], `field ${k} changed`);
  assert.equal(g.result, 'win');
  assert.deepEqual(p, frozen); // the input row itself was not mutated
});

test('a brand-new pick for a game that has started is refused, whatever the feed says its state is', () => {
  // The feed still says "pre" (stale file) but the clock says the game began an hour ago.
  const stale = boardRow({ game: { id: 'G2', date: LATER, state: 'pre', home: 'AAA', away: 'CCC' } });
  const now = Date.parse(LATER) + 3600000;
  assert.equal(suggestedPlays('nfl', [stale], now).length, 0);
  // Exactly at kickoff counts as started.
  assert.equal(suggestedPlays('nfl', [stale], Date.parse(LATER)).length, 0);
  assert.equal(suggestedPlays('nfl', [stale], Date.parse(LATER) - 1000).length, 1);
  // A feed that says the game is live is believed even if the clock disagrees.
  assert.equal(suggestedPlays('nfl', [boardRow({ game: { id: 'G2', date: LATER, state: 'in' } })], NOW).length, 0);
  assert.equal(suggestedPlays('nfl', [boardRow({ lineRec: { gid: 'G2', start: LATER, live: true } })], NOW).length, 0);
  // No start time at all: not recorded.
  assert.equal(suggestedPlays('nfl', [boardRow({ lineRec: { gid: 'G2' }, game: { id: 'G2', state: 'pre' } })], NOW).length, 0);
});

test('right game: the same player and stat in two games are graded from the game on the pick', () => {
  const h = nflHistory();
  const g1 = actualValue(h, { playerId: 'Q', marketKey: 'passYds', gameId: 'G1' });
  const g2 = actualValue(h, { playerId: 'Q', marketKey: 'passYds', gameId: 'G2' });
  assert.deepEqual([g1.value, g2.value], [250, 200]);
  const picks = [play({ gameId: 'G1', start: '2026-12-13T18:00Z', side: 'over', line: 225.5 }), play({ gameId: 'G2', side: 'over', line: 225.5 })];
  assert.deepEqual(gradePlays(picks, { nfl: h }, AFTER).plays.map((p) => [p.actual, p.result]), [[250, 'win'], [200, 'loss']]);
});

test('right stat: single stats and combined stats read the columns their market names', () => {
  const h = nflHistory();
  const v = (marketKey) => actualValue(h, { playerId: 'Q', marketKey, gameId: 'G2' }).value;
  assert.equal(v('passYds'), 200);
  assert.equal(v('passTD'), 1);
  assert.equal(v('rushYds'), 12);
  assert.equal(v('passRushYds'), 212);
  assert.equal(v('rushRecYds'), 12);
  assert.equal(actualValue(h, { playerId: 'Q', marketKey: 'nope', gameId: 'G2' }).state, 'void');
});

test('push: landing exactly on the line is a push for both sides, no units move, accuracy ignores it', () => {
  const h = nflHistory();
  const picks = [play({ side: 'over', line: 200, units: 1 }), play({ marketKey: 'passTD', side: 'under', line: 1, units: 2 })];
  const g = gradePlays(picks, { nfl: h }, AFTER).plays;
  assert.deepEqual(g.map((p) => [p.result, p.profit]), [['push', 0], ['push', 0]]);
  const a = summarize(g, {}, AFTER).overall.all;
  assert.deepEqual([a.wins, a.losses, a.pushes, a.n, a.accuracy], [0, 0, 2, 0, null]);
});

test('NFL, no box-score line, roster says he played: graded as 0 with a note', () => {
  const h = nflHistoryWithRoster();
  const a = actualValue(h, { playerId: 'W', marketKey: 'rec', gameId: 'G2' });
  assert.equal(a.state, 'final');
  assert.equal(a.value, 0);
  assert.match(a.note, /recorded no stat/);
  const g = gradePlays([play({ playerId: 'W', marketKey: 'rec', side: 'under', line: 2.5 }), play({ playerId: 'W', marketKey: 'recYds', side: 'over', line: 20.5 })], { nfl: h }, AFTER).plays;
  assert.deepEqual(g.map((p) => [p.result, p.actual]), [['win', 0], ['loss', 0]]);
  assert.match(g[0].note, /graded as 0/);
});

test('NFL, no box-score line, roster says he did not play: void', () => {
  const h = nflHistoryWithRoster();
  const a = actualValue(h, { playerId: 'B', marketKey: 'passYds', gameId: 'G2' });
  assert.equal(a.state, 'void');
  assert.match(a.note, /Did not play/);
  assert.ok(!a.unconfirmed);
  // Not on the game roster at all (released, practice squad): also a confirmed did-not-play.
  assert.match(actualValue(h, { playerId: 'GONE', marketKey: 'passYds', gameId: 'G2' }).note, /not on the game-day roster/);
  const g = gradePlays([play({ playerId: 'B', units: 1 })], { nfl: h }, AFTER).plays[0];
  assert.deepEqual([g.result, g.actual, g.profit], ['void', null, 0]);
});

test('NFL, no box-score line and no roster: void, and the note says it is not confirmed', () => {
  const h = nflHistory(); // no np on the game
  const a = actualValue(h, { playerId: 'W', marketKey: 'rec', gameId: 'G2' });
  assert.equal(a.state, 'void');
  assert.equal(a.unconfirmed, true);
  assert.match(a.note, /Not confirmed/);
  // When the roster arrives on a later update the same pick is re-graded.
  const first = gradePlays([play({ playerId: 'W', marketKey: 'rec', side: 'under', line: 2.5 })], { nfl: h }, AFTER).plays;
  assert.equal(first[0].result, 'void');
  const second = gradePlays(first, { nfl: nflHistoryWithRoster() }, AFTER + 3600000).plays;
  assert.deepEqual([second[0].result, second[0].actual], ['win', 0]);
});

test('NBA and MLB: no box-score line means did not play: void (never a zero)', () => {
  const stats = ['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov', 'fgm', 'fga', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'pf'];
  const nba = hydrateHistory({ league: 'nba', games: [{ id: 'N1', d: LATER, h: 'AAA', a: 'BBB' }], groups: { all: { stats, players: [
    { id: 'P', n: 'Played', t: 'AAA', p: 'G', g: [[0, 1, 1, 30, 22, 5, 4, 3, 1, 0, 2, 8, 15, 7, 3, 4, 1, 4, 2]] },
    { id: 'D', n: 'Rested', t: 'AAA', p: 'F', g: [] },
  ] } } }, 'nba');
  assert.deepEqual(actualValue(nba, { playerId: 'P', marketKey: 'pts', gameId: 'N1' }), { state: 'final', basis: 'line', value: 22 });
  assert.equal(actualValue(nba, { playerId: 'P', marketKey: 'pra', gameId: 'N1' }).value, 31);
  const d = actualValue(nba, { playerId: 'D', marketKey: 'pts', gameId: 'N1' });
  assert.equal(d.state, 'void');
  assert.match(d.note, /Did not play/);
  const g = gradePlays([play({ league: 'nba', gameId: 'N1', playerId: 'D', marketKey: 'pts', side: 'under', line: 10.5 })], { nba }, AFTER).plays[0];
  assert.equal(g.result, 'void'); // an under is not handed a free win
});

test('MLB: a listed starting pitcher who did not start is void', () => {
  const stats = ['outs', 'k', 'h', 'er', 'bb', 'hr', 'pitches', 'bf'];
  const mlb = hydrateHistory({ league: 'mlb', games: [{ id: 'M1', d: LATER, h: 'AAA', a: 'BBB' }], groups: {
    bat: { stats: ['pa', 'ab', 'h', 'r', 'rbi', 'hr', 'bb', 'k', 'tb', 'sb', 'b2', 'b3', 'slot'], players: [] },
    pit: { stats, players: [
      { id: 'S', n: 'Starter', t: 'AAA', p: 'SP', g: [[0, 1, 1, 18, 7, 4, 2, 1, 0, 95, 24]] },
      { id: 'O', n: 'Opener Day', t: 'BBB', p: 'SP', g: [[0, 0, 0, 9, 4, 2, 1, 1, 0, 40, 12]] }, // came in as a reliever
    ] },
  } }, 'mlb');
  assert.deepEqual(actualValue(mlb, { playerId: 'S', marketKey: 'pk', gameId: 'M1' }), { state: 'final', basis: 'line', value: 7 });
  const o = actualValue(mlb, { playerId: 'O', marketKey: 'pk', gameId: 'M1' });
  assert.equal(o.state, 'void');
  assert.match(o.note, /Did not start/);
});

test('postponed: a game played on another day voids the pick; a game that never finishes voids after a week', () => {
  const h = nflHistory();
  // The pick was made for a Thursday kickoff; game G2 was finally played three days later.
  const moved = play({ start: '2026-12-17T18:00Z', side: 'under', line: 225.5 });
  const a = actualValue(h, moved);
  assert.equal(a.state, 'void');
  assert.match(a.note, /postponed or rescheduled/);
  assert.equal(gradePlays([moved], { nfl: h }, AFTER).plays[0].result, 'void');
  // A delay of a few hours (weather, TV) is the same game.
  const delayed = play({ start: new Date(Date.parse(LATER) - 5 * 3600000).toISOString(), side: 'under', line: 225.5 });
  assert.equal(gradePlays([delayed], { nfl: h }, AFTER).plays[0].result, 'win');
  assert.equal(actualValue(h, { ...moved, start: new Date(Date.parse(LATER) - MOVED_MS).toISOString() }).state, 'final');
  // Never played at all.
  const gone = play({ gameId: 'G9' });
  assert.equal(gradePlays([gone], { nfl: h }, Date.parse(LATER) + 6 * 86400000).plays[0].result, 'pending');
  const v = gradePlays([gone], { nfl: h }, Date.parse(LATER) + 8 * 86400000).plays[0];
  assert.equal(v.result, 'void');
  assert.match(v.note, /postponed, cancelled or missing/);
});

test('stat correction: a changed box score re-grades the pick, and nothing else about it', () => {
  const h = nflHistory();
  const first = gradePlays([play({ side: 'over', line: 199.5, units: 1, price: -110 })], { nfl: h }, AFTER).plays;
  assert.equal(first[0].result, 'win');
  const h2 = nflHistory();
  const col = 3 + h2.groups.all.stats.indexOf('passYds');
  h2.players.all.get('Q').g[1][col] = 198; // league correction two days later
  const second = gradePlays(first, { nfl: h2 }, AFTER + 2 * 86400000);
  assert.equal(second.graded, 1);
  assert.deepEqual([second.plays[0].result, second.plays[0].actual, second.plays[0].profit, second.plays[0].line], ['loss', 198, -1, 199.5]);
});

test('entries in picks files: pending until final, zero-stat and did-not-play legs handled like board picks', () => {
  const h = nflHistoryWithRoster();
  const leg = (o) => ({ player: 'x', playerId: 'Q', gameId: 'G2', marketKey: 'passYds', line: 190.5, side: 'over', ...o });
  const five = [leg(), leg({ marketKey: 'passTD', line: 0.5 }), leg({ marketKey: 'rushYds', line: 10.5 }), leg({ marketKey: 'passAtt', line: 0.5, side: 'under' }), leg({ marketKey: 'passCmp', line: 0.5, side: 'under' })];
  // Sixth leg: W played with no stat -> a real 0 -> the under wins and the entry grades normally.
  let e = gradeEntry({ name: 'Z', legs: [...five, leg({ playerId: 'W', marketKey: 'rec', line: 2.5, side: 'under' })] }, 'nfl', { nfl: h });
  assert.equal(e.status, 'graded');
  assert.equal(e.hits, 6);
  assert.match(e.legs[5].note, /graded as 0/);
  // Sixth leg: B did not play -> void -> the payout is not guessed.
  e = gradeEntry({ name: 'V', legs: [...five, leg({ playerId: 'B', line: 100.5 })] }, 'nfl', { nfl: h });
  assert.equal(e.status, 'needs manual check');
  assert.equal(e.flexMultiplier, null);
  assert.equal(e.legs[5].result, 'void');
  // A push leg is also a manual check; a leg in an unfinished game keeps the entry pending.
  e = gradeEntry({ name: 'P', legs: [...five, leg({ line: 200 })] }, 'nfl', { nfl: h });
  assert.equal(e.legs[5].result, 'push');
  assert.equal(e.status, 'needs manual check');
  e = gradeEntry({ name: 'W', legs: [...five, leg({ gameId: 'G9' })] }, 'nfl', { nfl: h });
  assert.equal(e.status, 'pending');
  // A broken leg (no side) cannot be graded as anything.
  e = gradeEntry({ name: 'X', legs: [...five, leg({ side: undefined })] }, 'nfl', { nfl: h });
  assert.equal(e.legs[5].result, 'void');
  // No history for the league: nothing is graded.
  e = gradeEntry({ name: 'N', legs: five }, 'nba', { nfl: h });
  assert.equal(e.status, 'pending');
});

test('runTrack: a ledger that exists but cannot be read stops the run and is left untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'track-'));
  await writeFile(join(dir, 'track.json'), '{"plays":[{"key":"nfl|G2|Q|passYds"'); // truncated
  await assert.rejects(runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER, leagues: ['nfl'] }), /cannot be read/);
  assert.equal(await readFile(join(dir, 'track.json'), 'utf8'), '{"plays":[{"key":"nfl|G2|Q|passYds"');
  await writeFile(join(dir, 'track.json'), '{"plays":"oops"}');
  await assert.rejects(runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER, leagues: ['nfl'] }), /not a ledger/);
});

test('runTrack: a board file older than six hours records no new picks, but grading still runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'track-'));
  const h = nflHistory();
  const raw = { league: 'nfl', games: h.games, teams: {}, groups: { all: { stats: h.groups.all.stats, players: h.groups.all.players.map(({ id, n, t, p, g }) => ({ id, n, t, p, g })) } } };
  await writeFile(join(dir, 'nfl.json'), JSON.stringify(raw));
  await writeFile(join(dir, 'nfl-live.json'), JSON.stringify({ league: 'nfl', generatedAt: new Date(AFTER - 7 * 3600000).toISOString(), slate: [], injuries: [], lines: { lines: [], dfs: [] } }));
  await writeFile(join(dir, 'track.json'), JSON.stringify({ plays: [play({ line: 225.5 })] }));
  const logs = [];
  const { out, recorded } = await runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER, leagues: ['nfl'], log: (m) => logs.push(m) });
  assert.equal(recorded.nfl, 0);
  assert.ok(logs.some((m) => /7h old/.test(m)));
  assert.equal(out.plays[0].result, 'win');
});
