import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../site/lib/edge.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test('american -> decimal / implied', () => {
  close(E.americanToDecimal(150), 2.5);
  close(E.americanToDecimal(-200), 1.5);
  close(E.americanToDecimal(100), 2);
  close(E.americanToDecimal(-100), 2);
  close(E.americanToImplied(-110), 110 / 210);
  close(E.americanToImplied(300), 0.25);
  assert.ok(Number.isNaN(E.americanToDecimal(0)));
  assert.ok(Number.isNaN(E.americanToDecimal(50)));
  assert.ok(Number.isNaN(E.americanToDecimal('abc')));
  assert.ok(Number.isNaN(E.americanToDecimal(null)));
});

test('prob -> american round trips', () => {
  assert.equal(E.probToAmerican(0.5), -100);
  assert.equal(E.probToAmerican(0.6), -150);
  assert.equal(E.probToAmerican(0.25), 300);
  assert.equal(E.probToAmerican(2 / 3), -200);
  assert.ok(Number.isNaN(E.probToAmerican(0)));
  assert.ok(Number.isNaN(E.probToAmerican(1)));
  for (const a of [-450, -110, 105, 240]) assert.equal(E.probToAmerican(E.americanToImplied(a)), a);
});

test('devig', () => {
  const d = E.devigTwoWay(-110, -110);
  close(d.a, 0.5); close(d.b, 0.5); close(d.hold, 220 / 210 - 1);
  const e = E.devigTwoWay(-150, 120);
  close(e.a + e.b, 1);
  close(e.a, 0.6 / (0.6 + 1 / 2.2));
  assert.equal(E.devigTwoWay(-110, null), null);
});

test('EV and Kelly', () => {
  close(E.expectedValue(0.5, 100), 0);
  close(E.expectedValue(0.55, -110), 0.55 * (100 / 110) - 0.45);
  close(E.expectedValue(0.5, -110), 0.5 * (100 / 110) - 0.5);
  close(E.kellyFraction(0.6, 100), 0.2);
  assert.equal(E.kellyFraction(0.4, 100), 0);
  close(E.kellyFraction(0.55, -110), (0.55 * (10 / 11) - 0.45) / (10 / 11));
});

test('hit rate excludes pushes and bad values', () => {
  const r = E.hitRate([30, 25, 24, 20, null, 'x', 24.5], 24);
  assert.deepEqual({ hits: r.hits, misses: r.misses, pushes: r.pushes, games: r.games }, { hits: 3, misses: 1, pushes: 1, games: 5 });
  close(r.rate, 0.75);
  const u = E.hitRate([30, 25, 24, 20], 24.5, 'under');
  assert.equal(u.hits, 2); assert.equal(u.misses, 2); close(u.rate, 0.5);
  assert.equal(E.hitRate([], 1.5).rate, null);
  assert.equal(E.hitRate([0, 0], 0.5, 'over').rate, 0);
  assert.equal(E.hitRate([null, undefined, '', true], 0.5).games, 0);
  assert.equal(E.mean([null, '']), null);
});

test('streak', () => {
  assert.deepEqual(E.currentStreak([5, 6, 7, 2, 9], 4.5), { side: 'over', length: 3 });
  assert.deepEqual(E.currentStreak([1, 2, 9], 4.5), { side: 'under', length: 2 });
  assert.deepEqual(E.currentStreak([5, 9], 5), { side: null, length: 0 });
  assert.deepEqual(E.currentStreak([], 5), { side: null, length: 0 });
});

test('mean / median', () => {
  close(E.mean([1, 2, 3, 'x']), 2); close(E.mean([1, 2]), 1.5);
  assert.equal(E.mean([]), null);
  assert.equal(E.median([3, 1, 2]), 2);
  assert.equal(E.median([4, 1, 2, 3]), 2.5);
});

test('wilson interval', () => {
  const w = E.wilsonInterval(8, 10);
  close(w.low, 0.4902, 1e-4); close(w.high, 0.9433, 1e-4);
  assert.equal(E.wilsonInterval(0, 0), null);
});

test('shopMarket finds best price and consensus edge', () => {
  const m = E.shopMarket([
    { book: 'A', over: -110, under: -110 },
    { book: 'B', over: -120, under: 100 },
    { book: 'C', over: 115, under: -140 },
    { book: 'D', over: 105, under: null },
  ]);
  assert.equal(m.books, 3);
  assert.equal(m.bestOver.book, 'C'); assert.equal(m.bestOver.price, 115);
  assert.equal(m.bestUnder.book, 'B'); assert.equal(m.bestUnder.price, 100);
  const fa = 0.5, fb = (120 / 220) / (120 / 220 + 0.5), fc = (100 / 215) / (100 / 215 + 140 / 240);
  close(m.fairOver, (fa + fb + fc) / 3);
  close(m.evOver, m.fairOver * 1.15 - (1 - m.fairOver));
  assert.equal(m.arbitrage, true); // 1/2.15 + 1/2 < 1
  const none = E.shopMarket([{ book: 'A', over: -110, under: null }]);
  assert.equal(none.books, 0); assert.equal(none.evOver, null); assert.equal(none.bestOver.price, -110);
});

test('sizing: quarter Kelly in units, pass when no edge', () => {
  const s = E.sizing(0.6, 100); // full Kelly 20% -> quarter 5% -> capped at 2u
  assert.equal(s.units, 2); close(s.ev, 0.2); close(s.breakEven, 0.5);
  assert.equal(E.sizing(0.55, -110).units, 1.5); // kelly 5.5% -> 1.375u -> 1.5u
  assert.equal(E.sizing(0.52, -110).units, 0);
  assert.equal(E.sizing(0.5, -110).ev < 0, true);
  assert.equal(E.sizing(0.5, null), null);
});

test('arbStakes equalises payout', () => {
  const s = E.arbStakes(110, 105, 100);
  assert.equal(s.isArb, true);
  close(s.stakeOver * 2.1, s.stakeUnder * 2.05); close(s.stakeOver + s.stakeUnder, 100);
  close(s.profit, 100 / (1 / 2.1 + 1 / 2.05) - 100);
  const n = E.arbStakes(-110, -110, 100);
  assert.equal(n.isArb, false); close(n.profit, 100 / (2 * 110 / 210) - 100); close(n.middlePayout, 2 * 50 * (210 / 110) - 100);
  assert.equal(E.arbStakes(null, -110), null);
});

test('scanMarket finds cross-book arbs and middles only', () => {
  const r = E.scanMarket([
    { line: 22.5, books: [{ b: 'A', o: 110, u: -130 }, { b: 'B', o: -125, u: 105 }] },
    { line: 24.5, books: [{ b: 'C', o: 120, u: -110 }] },
  ]);
  assert.equal(r.arbs.length, 1);
  assert.equal(r.arbs[0].over.book, 'A'); assert.equal(r.arbs[0].under.book, 'B');
  assert.deepEqual(r.middles.map((m) => `${m.over.book}>${m.under.book}`).sort(), ['A>C', 'B>C']);
  assert.deepEqual(r.middles[0].window, [22.5, 24.5]);
  assert.equal(E.scanMarket([{ line: 5.5, books: [{ b: 'A', o: 150, u: 150 }] }]).arbs.length, 0); // same book never counts
});

test('verdictOf: one threshold for the lean', () => {
  assert.equal(E.verdictOf(1.5), 'over');
  assert.equal(E.verdictOf(1.49), 'none');
  assert.equal(E.verdictOf(0), 'none');
  assert.equal(E.verdictOf(-1.5), 'under');
  assert.equal(E.verdictOf(-4), 'under');
});

test('confirmDir: a trend does not count when those games clearly went the other way', () => {
  // Down trend, but over the line in 6 of 8: not a reason for the under.
  assert.equal(E.confirmDir(-1, 6, 2), 0);
  // Up trend, but over in only 1 of 5: not a reason for the over.
  assert.equal(E.confirmDir(1, 1, 4), 0);
  // Exactly 60% the other way is enough to cancel.
  assert.equal(E.confirmDir(-1, 3, 2), 0);
  assert.equal(E.confirmDir(1, 2, 3), 0);
  // A mixed record leaves the trend standing (it offsets a stale season record).
  assert.equal(E.confirmDir(1, 3, 4), 1);
  assert.equal(E.confirmDir(-1, 4, 3), -1);
  // Record agrees with the trend.
  assert.equal(E.confirmDir(1, 5, 0), 1);
  assert.equal(E.confirmDir(-1, 0, 5), -1);
  // No trend or no graded games: nothing.
  assert.equal(E.confirmDir(0, 5, 0), 0);
  assert.equal(E.confirmDir(1, 0, 0), 0);
});

test('lineMove: direction, size and the sharp flag', () => {
  assert.equal(E.lineMove(5.5, 5.5), null);
  assert.equal(E.lineMove(null, 5.5), null);
  assert.equal(E.lineMove(undefined, 5.5), null);
  const down = E.lineMove(5.5, 4.5);
  assert.equal(down.up, false); assert.equal(down.sharp, true); close(down.pct, -1 / 5.5);
  const small = E.lineMove(285.5, 284.5);
  assert.equal(small.sharp, false); assert.equal(small.up, false);
  const up = E.lineMove(78.5, 91.5);
  assert.equal(up.up, true); assert.equal(up.sharp, true);
  assert.equal(E.lineMove(20, 22).sharp, true); // exactly 10%
  assert.equal(E.lineMove(24.5, 26.5).sharp, false); // 8%
});

test('isLowUsage: quarterbacks by attempts, everyone else by zero looks', () => {
  assert.equal(E.isLowUsage('qb', 0, 28), true);
  assert.equal(E.isLowUsage('qb', 4, 30), true);
  assert.equal(E.isLowUsage('qb', 11, 32), true); // under 40% of his usual
  assert.equal(E.isLowUsage('qb', 17, 30), false);
  assert.equal(E.isLowUsage('qb', 3, 6), false); // a backup's normal day is not flagged
  assert.equal(E.isLowUsage('skill', 0, 7), true);
  assert.equal(E.isLowUsage('skill', 1, 7), false); // a quiet game is still a real game
  assert.equal(E.isLowUsage('skill', 0, 2), false);
  assert.equal(E.isLowUsage('qb', null, 30), false);
});

test('supportedVerdict: a lean needs a sample and more than one thin reason', () => {
  const r = (key, dir, weight = 1.5) => ({ key, label: key, dir, weight });
  // Two agreeing reasons and enough games: the lean stands.
  assert.deepEqual(E.supportedVerdict('over', { graded: 12, hits: 7, reasons: [r('matchup', 1), r('form', 1, 1)] }), { verdict: 'over', held: null });
  // Too few games, however many reasons agree.
  const few = E.supportedVerdict('over', { graded: 7, hits: 7, reasons: [r('season', 1), r('matchup', 1)] });
  assert.equal(few.verdict, 'none'); assert.match(few.held, /only 7 games/);
  // One reason alone is not a pick...
  const lone = E.supportedVerdict('under', { graded: 20, hits: 10, reasons: [r('matchup', -1), r('form', 1, 1), r('move', 0, 0)] });
  assert.equal(lone.verdict, 'none'); assert.match(lone.held, /Only one reason points to the under \(matchup\)/);
  // ...a reason shown at zero weight does not count as support...
  assert.equal(E.supportedVerdict('over', { graded: 20, hits: 10, reasons: [r('matchup', 1), r('out', 1, 0)] }).verdict, 'none');
  // ...unless it is the season record and that record is clear of 50-50 (Wilson 95%).
  assert.equal(E.supportedVerdict('over', { graded: 13, hits: 11, reasons: [r('season', 1)] }).verdict, 'over'); // interval 58%-96%
  const soft = E.supportedVerdict('over', { graded: 13, hits: 9, reasons: [r('season', 1)] }); // interval 42%-87%
  assert.equal(soft.verdict, 'none'); assert.match(soft.held, /9 of 13 is not far enough from 50-50/);
  assert.equal(E.supportedVerdict('under', { graded: 13, hits: 2, reasons: [r('season', -1)] }).verdict, 'under');
  assert.deepEqual(E.supportedVerdict('none', { graded: 30, hits: 15, reasons: [] }), { verdict: 'none', held: null });
});

test('isNextDay: back-to-backs by the calendar, not by a number of hours', () => {
  assert.equal(E.isNextDay('2026-12-19T18:00Z', '2026-12-21T00:30Z'), true); // 1 PM ET, then 7:30 PM ET the next day (30.5 h)
  assert.equal(E.isNextDay('2026-12-20T00:00Z', '2026-12-21T00:00Z'), true); // 7 PM, 7 PM
  assert.equal(E.isNextDay('2026-12-20T03:30Z', '2026-12-20T20:30Z'), true); // 10:30 PM ET, then 3:30 PM ET (17 h)
  assert.equal(E.isNextDay('2026-12-19T03:30Z', '2026-12-20T17:00Z'), false); // 10:30 PM ET, a day off, noon ET (37.5 h)
  assert.equal(E.isNextDay('2026-12-20T00:00Z', '2026-12-20T03:30Z'), false); // same night
  assert.equal(E.isNextDay('2026-12-20T00:00Z', '2026-12-22T00:00Z'), false);
  assert.equal(E.isNextDay(null, '2026-12-22T00:00Z'), false);
});

test('known answers: de-vig, EV, Kelly and Wilson', () => {
  // -150 / +130: implied 60% and 43.478%, hold 3.478%, fair 57.98% / 42.02%.
  const d = E.devigTwoWay(-150, 130);
  close(d.hold, 0.6 + 100 / 230 - 1); close(d.a, 0.579832, 1e-6); close(d.b, 0.420168, 1e-6);
  // 55% at +120 wins 1.2 or loses 1: EV 0.55*1.2 - 0.45 = +0.21; Kelly (0.55*1.2-0.45)/1.2 = 17.5%.
  close(E.expectedValue(0.55, 120), 0.21); close(E.kellyFraction(0.55, 120), 0.175);
  // Quarter Kelly of 17.5% is 4.375 units, held to the one-unit cap the board uses.
  assert.equal(E.sizing(0.55, 120, { cap: 1 }).units, 1);
  // 60% at -150 is exactly break-even: no stake.
  close(E.expectedValue(0.6, -150), 0); assert.equal(E.sizing(0.6, -150, { cap: 1 }).units, 0);
  // Wilson 95% for 15 of 20: 53.1% to 88.8%. For 50 of 100: 40.4% to 59.6%.
  const w = E.wilsonInterval(15, 20); close(w.low, 0.5313, 1e-4); close(w.high, 0.8881, 1e-4);
  const v = E.wilsonInterval(50, 100); close(v.low, 0.4038, 1e-4); close(v.high, 0.5962, 1e-4);
  // A real arbitrage: +105 / +105 across two books returns 102.5 on 100 whichever side wins.
  const a = E.arbStakes(105, 105, 100); close(a.payout, 102.5); close(a.stakeOver, 50); assert.equal(a.isArb, true);
});

test('a lean is held when the estimated chance of its side is under 50%', () => {
  const reasons = [{ key: 'season', label: 'Season', dir: 1, weight: 1 }, { key: 'dvp', label: 'Matchup', dir: 1, weight: 1 }];
  assert.equal(E.supportedVerdict('over', { graded: 20, hits: 7, reasons }).verdict, 'over');
  const held = E.supportedVerdict('over', { graded: 20, hits: 7, reasons, pSide: 0.449 });
  assert.equal(held.verdict, 'none');
  assert.match(held.held, /45%/);
  assert.equal(E.supportedVerdict('over', { graded: 20, hits: 12, reasons, pSide: 0.5 }).verdict, 'over');
  const u = reasons.map((x) => ({ ...x, dir: -1 }));
  assert.equal(E.supportedVerdict('under', { graded: 20, hits: 12, reasons: u, pSide: 0.47 }).verdict, 'none');
  assert.equal(E.supportedVerdict('under', { graded: 20, hits: 6, reasons: u, pSide: 0.61 }).verdict, 'under');
});
