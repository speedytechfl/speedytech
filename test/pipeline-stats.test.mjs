// Known-answer tests for the scoring arithmetic, the ids and the internal model lab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decimalOdds, impliedProb, noVig, flatProfit, brier, logLoss, logLossOne, calibration, maxDrawdown, clvLine, clvProb,
  expectedMultiple, breakEvenLeg, normInv, normCdf, sampleSize, rng, clusterBootstrap, holm,
} from '../scripts/lib/stats.mjs';
import { eventMarketId, offerId, predictionId, snapshotId, playPredictionId, timeBucket } from '../scripts/lib/ids.mjs';
import { BREAK_EVEN, NEEDED, FLEX6, POWER6, TARGET_RATE } from '../scripts/lib/track.mjs';
import { universe, scoreModel, labReport, labText, MODELS, CRITERIA } from '../scripts/lib/lab.mjs';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('prices: decimal odds, implied probability, and no price is never turned into one', () => {
  assert.equal(decimalOdds(150), 2.5);
  near(decimalOdds(-110), 1.9090909090909092);
  assert.equal(decimalOdds(null), null);
  assert.equal(decimalOdds(50), null); // not a real American price
  near(impliedProb(-150), 0.6);
  assert.equal(impliedProb(undefined), null);
});

test('no-vig: proportional on a two-sided price, null when either side is missing (never guessed, never -110)', () => {
  const even = noVig(-110, -110);
  near(even.over, 0.5); near(even.under, 0.5); near(even.hold, 0.047619047619047, 1e-12);
  const skew = noVig(-150, 130);
  near(skew.over, 0.6 / (0.6 + 100 / 230)); near(skew.over + skew.under, 1);
  near(skew.over, 0.5798319327731093, 1e-12);
  assert.equal(noVig(-110, null), null);
  assert.equal(noVig(null, -110), null);
  assert.equal(noVig(null, null), null);
});

test('flat 1-unit profit at the recorded price; null without a price', () => {
  near(flatProfit('win', -110), 0.9090909090909092);
  assert.equal(flatProfit('win', 150), 1.5);
  assert.equal(flatProfit('loss', 150), -1);
  assert.equal(flatProfit('push', -110), 0);
  assert.equal(flatProfit('void', -110), 0);
  assert.equal(flatProfit('win', null), null); // no price: no profit figure, and no assumed -110
  assert.equal(flatProfit('pending', -110), null);
});

test('Brier score and log loss: worked examples', () => {
  near(brier([[0.8, 1], [0.6, 0], [0.5, 1]]), (0.04 + 0.36 + 0.25) / 3);
  assert.equal(brier([[0.5, 1], [0.5, 0]]), 0.25);
  assert.equal(brier([[1, 1], [0, 0]]), 0);
  assert.equal(brier([]), null);
  near(logLoss([[0.8, 1], [0.5, 0]]), (-Math.log(0.8) - Math.log(0.5)) / 2);
  near(logLoss([[0.8, 1], [0.5, 0]]), 0.45814536593707755, 1e-12);
  near(logLoss([[0.5, 1], [0.5, 0]]), Math.LN2);
  near(logLossOne(1, 0), -Math.log(1e-6)); // certain and wrong is clipped, not infinite
  assert.ok(Number.isFinite(logLossOne(0, 1)));
  assert.equal(logLoss([]), null);
});

test('calibration by bucket: how many, what was said, what happened', () => {
  const c = calibration([[0.52, 1], [0.53, 0], [0.7, 1], [0.45, 0]]);
  const by = Object.fromEntries(c.map((b) => [b.bucket, b]));
  assert.deepEqual(c.map((b) => b.bucket), ['<50', '50-55', '55-60', '60-65', '65+']);
  assert.equal(by['50-55'].n, 2); near(by['50-55'].predicted, 0.525); assert.equal(by['50-55'].actual, 0.5);
  assert.deepEqual([by['65+'].n, by['65+'].predicted, by['65+'].actual], [1, 0.7, 1]);
  assert.deepEqual([by['<50'].n, by['<50'].actual], [1, 0]);
  assert.deepEqual([by['55-60'].n, by['55-60'].predicted, by['55-60'].actual], [0, null, null]);
});

test('max drawdown: the largest fall from a running peak, starting from zero', () => {
  assert.equal(maxDrawdown([1, -1, -1, 2, -3, 1]), 3); // peak 1 after the 4th bet, low -2
  assert.equal(maxDrawdown([-1, -1]), 2); // an opening losing run counts
  assert.equal(maxDrawdown([1, 1, 0.5]), 0);
  assert.equal(maxDrawdown([]), 0);
});

test('closing line value: line units signed for the pick; probability only on the same line with two-sided prices', () => {
  assert.equal(clvLine('over', 24.5, 25.5), 1);
  assert.equal(clvLine('under', 24.5, 25.5), -1);
  assert.equal(clvLine('over', 24.5, 24.5), 0);
  assert.equal(clvLine('over', 24.5, null), null);
  assert.equal(clvLine('none', 24.5, 25.5), null);
  const rec = { line: 24.5, over: -110, under: -110 };
  near(clvProb('over', rec, { line: 24.5, over: -150, under: 130 }), 0.5798319327731093 - 0.5, 1e-12);
  near(clvProb('under', rec, { line: 24.5, over: -150, under: 130 }), 0.5 - 0.5798319327731093, 1e-12);
  assert.equal(clvProb('over', rec, { line: 25.5, over: -150, under: 130 }), null); // a different line is a different bet
  assert.equal(clvProb('over', rec, { line: 24.5, over: -150, under: null }), null);
  assert.equal(clvProb('over', { line: 24.5, over: null, under: null }, { line: 24.5, over: -150, under: 130 }), null);
});

test('break-even leg probability is solved from the payout table, to full precision', () => {
  assert.equal(expectedMultiple(FLEX6, 6, 1), 25);
  near(expectedMultiple(FLEX6, 6, 0.5), 43 / 64); // (25 + 6*2 + 15*0.4) / 64
  assert.equal(breakEvenLeg(FLEX6, 6), 0.5420596997070077);
  near(expectedMultiple(FLEX6, 6, breakEvenLeg(FLEX6, 6)), 1, 1e-12);
  near(breakEvenLeg(POWER6, 6), Math.pow(1 / 37.5, 1 / 6), 1e-12); // all-or-nothing has a closed form
  near(breakEvenLeg({ 2: 3 }, 2), Math.sqrt(1 / 3), 1e-12);
  assert.equal(breakEvenLeg({ 6: 0.5 }, 6), null); // a table that can never return the stake
  assert.equal(BREAK_EVEN, 0.5420596997070077); // the tracker uses the solved value, not a typed constant
});

test('normal quantiles', () => {
  near(normInv(0.975), 1.959963984540054, 1e-12);
  near(normInv(0.95), 1.6448536269514722, 1e-12);
  near(normInv(0.8), 0.8416212335729143, 1e-12);
  near(normInv(0.5), 0, 1e-12);
  near(normInv(0.001), -3.090232306167813, 1e-10);
  near(normCdf(1.959963984540054), 0.975, 1e-12);
});

test('sample size: 4,757 one-sided and 6,041 two-sided for a true 56% against the 6-pick flex break-even', () => {
  const one = sampleSize(0.5420596997070077, 0.56, { alpha: 0.05, power: 0.8, sides: 1 });
  const two = sampleSize(0.5420596997070077, 0.56, { alpha: 0.05, power: 0.8, sides: 2 });
  near(one.raw, 4756.393, 0.001); assert.equal(one.n, 4757); // rounded UP, never to nearest
  near(two.raw, 6040.037, 0.001); assert.equal(two.n, 6041);
  assert.equal(Math.round(two.raw), 6040); // rounding to nearest would have under-stated it
  assert.equal(sampleSize(0.5, 0.5), null);
  assert.equal(sampleSize(0, 0.5), null);
  // The tracker's own figures come from the same function at full precision.
  assert.equal(TARGET_RATE, 0.56);
  assert.deepEqual([NEEDED.one.n, NEEDED.two.n], [4757, 6041]);
});

test('seeded generator and cluster bootstrap: repeatable, and whole games are resampled together', () => {
  const a = rng(7), b = rng(7), c = rng(8);
  const xs = [a(), a(), a()], ys = [b(), b(), b()], zs = [c(), c(), c()];
  assert.deepEqual(xs, ys);
  assert.notDeepEqual(xs, zs);
  assert.ok(xs.every((v) => v >= 0 && v < 1));
  const mean = (items) => (items.length ? items.reduce((s, x) => s + x.v, 0) / items.length : null);
  // Two games: A has four picks worth +1, B one pick worth -1. Resampling GAMES can only give
  // A+A (1), A+B (0.6) or B+B (-1); resampling single picks would give other values.
  const items = [...Array.from({ length: 4 }, () => ({ g: 'A', v: 1 })), { g: 'B', v: -1 }];
  const seen = new Set();
  const r = clusterBootstrap(items, (x) => x.g, (s) => { const m = mean(s); seen.add(Math.round(m * 1000) / 1000); return m; }, { reps: 400, seed: 3 });
  near(r.estimate, 0.6);
  assert.equal(r.clusters, 2);
  assert.deepEqual([...seen].sort((x, y) => x - y), [-1, 0.6, 1]);
  assert.deepEqual([r.low, r.high], [-1, 1]);
  near(r.p, 0.75, 0.07); // P(not B+B) = 3/4
  const again = clusterBootstrap(items, (x) => x.g, mean, { reps: 400, seed: 3 });
  assert.deepEqual([again.low, again.high, again.p], [r.low, r.high, r.p]); // same seed, same answer
  // One game is not enough to resample: no interval is invented.
  const one = clusterBootstrap(items.slice(0, 4), (x) => x.g, mean, { reps: 50 });
  assert.deepEqual([one.estimate, one.low, one.high, one.p], [1, null, null, null]);
  // A statistic that is below zero in every game: p = 0. Above zero in every game: p = 1.
  const neg = [{ g: 1, v: -1 }, { g: 2, v: -2 }, { g: 3, v: -1 }];
  assert.equal(clusterBootstrap(neg, (x) => x.g, mean, { reps: 100 }).p, 0);
  assert.equal(clusterBootstrap(neg.map((x) => ({ ...x, v: -x.v })), (x) => x.g, mean, { reps: 100 }).p, 1);
});

test('Holm correction: step-down adjusted p-values', () => {
  const r = holm([{ id: 'a', p: 0.01 }, { id: 'b', p: 0.04 }, { id: 'c', p: 0.03 }]);
  const by = Object.fromEntries(r.map((x) => [x.id, x]));
  near(by.a.adjusted, 0.03); assert.equal(by.a.reject, true);
  near(by.c.adjusted, 0.06); assert.equal(by.c.reject, false);
  near(by.b.adjusted, 0.06); assert.equal(by.b.reject, false); // never below the one before it
  // The same p-value survives alone and fails among twenty.
  assert.equal(holm([{ id: 'x', p: 0.01 }])[0].reject, true);
  const many = holm([{ id: 'x', p: 0.01 }, ...Array.from({ length: 19 }, (_, i) => ({ id: `d${i}`, p: 1 }))]);
  near(many[0].adjusted, 0.2); assert.equal(many[0].reject, false);
});

test('ids: deterministic, and one event-market under several platforms', () => {
  const k = { league: 'nfl', gameId: '401', playerId: '77', marketKey: 'rec' };
  const em = eventMarketId(k);
  assert.match(em, /^em_[0-9a-f]{16}$/);
  assert.equal(eventMarketId({ ...k }), em);
  assert.notEqual(eventMarketId({ ...k, marketKey: 'recYds' }), em);
  const dk = offerId(em, 'DraftKings', 4.5), pp = offerId(em, 'PrizePicks', 4.5);
  assert.match(dk, /^of_[0-9a-f]{16}$/);
  assert.notEqual(dk, pp); // five platforms = five offers of ONE event-market
  assert.notEqual(offerId(em, 'DraftKings', 5.5), dk);
  assert.equal(timeBucket('2026-12-20T18:59:59Z'), '2026-12-20T18');
  const pr = predictionId(dk, '2026-12-20T18:05:00Z');
  assert.match(pr, /^pr_[0-9a-f]{16}$/);
  assert.equal(predictionId(dk, '2026-12-20T18:55:00Z'), pr); // a re-run inside the hour is the same prediction
  assert.notEqual(predictionId(dk, '2026-12-20T19:00:00Z'), pr);
  assert.match(snapshotId(pr, 'close'), /^sn_[0-9a-f]{16}$/);
  assert.notEqual(snapshotId(pr, 'close'), snapshotId(pr, '2026-12-20T19:00:00Z', 'line'));
  assert.equal(playPredictionId({ ...k, platform: 'DraftKings', line: 4.5, recordedAt: '2026-12-20T18:05:00Z' }), pr);
  assert.equal(playPredictionId({ ...k, book: 'DraftKings', line: 4.5, recordedAt: '2026-12-20T18:05:00Z' }), pr); // older rows name the platform in `book`
});

// ---------------------------------------------------------------------------
// The model lab
// ---------------------------------------------------------------------------
/** 40 games x 5 event-markets. y alternates; `good` says 0.8 on the right side, the market always 0.5. */
function labEvents({ day = '2026-12-10', noisy = false } = {}) {
  const ev = [];
  for (let g = 0; g < 40; g++) for (let i = 0; i < 5; i++) {
    const n = g * 5 + i, y = n % 2, em = `em_${n}`;
    // `pub` is right in most games and badly wrong in every fifth game (noisy: a small, uncertain edge).
    const pubRight = g % 5 !== 0;
    const pub = noisy ? ((y === 1) === pubRight ? 0.58 : 0.42) : 0.5;
    ev.push({ e: 'prediction', id: `pr_${n}`, t: `${day}T12:00:00.000Z`, em, league: 'nfl', gameId: `G${g}`, playerId: `P${n}`, marketKey: 'rec', start: '2026-12-13T18:00Z', platform: 'DraftKings', kind: 'book', line: 4.5, over: -110, under: -110, nv: 0.5, rec: 'none', elig: true,
      shadow: { raw: n % 10 === 9 ? null : 0.5, pub, mkt: 0.5, p20: y ? 0.8 : 0.2, p40: 0.5 } });
    // The same prop on an app, recorded later: must not count twice.
    ev.push({ e: 'prediction', id: `pa_${n}`, t: `${day}T13:00:00.000Z`, em, league: 'nfl', gameId: `G${g}`, playerId: `P${n}`, marketKey: 'rec', start: '2026-12-13T18:00Z', platform: 'PrizePicks', kind: 'app', line: 4.5, over: null, under: null, nv: null, rec: 'none', elig: true, shadow: { raw: 0.9, pub: 0.9, mkt: null, p20: 0.9, p40: 0.9 } });
    ev.push({ e: 'close', id: `sn_${n}`, pred: `pr_${n}`, em, line: 5.5, missing: false, marks: {} });
    ev.push({ e: 'settlement', id: `st_${n}`, em, status: 'settled', actual: y ? 6 : 3, basis: 'line', predictions: 2 });
  }
  // Not outcomes: a push, a void, an ineligible market.
  const extra = (n, o, s) => { ev.push({ e: 'prediction', id: `px_${n}`, t: `${day}T12:00:00.000Z`, em: `ex_${n}`, league: 'nfl', gameId: 'G0', playerId: `X${n}`, marketKey: 'rec', start: '2026-12-13T18:00Z', platform: 'DraftKings', kind: 'book', line: 4, over: -110, under: -110, elig: true, shadow: { raw: 0.5, pub: 0.5, mkt: 0.5, p20: 0.5, p40: 0.5 }, ...o }); ev.push({ e: 'settlement', id: `sx_${n}`, em: `ex_${n}`, ...s }); };
  extra(1, {}, { status: 'settled', actual: 4, basis: 'line' });
  extra(2, {}, { status: 'void', actual: null, basis: 'dnp' });
  extra(3, { elig: false }, { status: 'settled', actual: 9, basis: 'line' });
  return ev;
}
const reg = (models) => ({ schema: 1, baseline: 'mkt', models: models.map((m) => ({ primaryMetric: 'log loss vs market', universe: 'first prediction per event-market', registeredAt: '2026-12-01', forwardFrom: '2026-12-01', minSample: 100, status: 'registered', ...m })) });

test('lab universe: one row per event-market (book + apps count once); pushes, voids and ineligible markets are not outcomes', () => {
  const u = universe(labEvents());
  assert.equal(u.offered, 202); // 200 + the push + the void; the ineligible one is out
  assert.equal(u.settled.length, 200);
  assert.ok(u.settled.every((p) => p.platform === 'DraftKings')); // the first prediction, not the later app copy
  assert.equal(u.settled.filter((p) => p.y === 1).length, 100);
});

test('lab metrics: known answers on the common subset, with coverage and abstention', () => {
  const r = labReport(labEvents(), reg([{ id: 'p20' }]), { reps: 200, seed: 1 });
  assert.equal(r.settled, 200);
  assert.equal(r.common, 180); // raw abstains on every tenth row, so nobody is scored there
  assert.equal(r.coverage.raw.n, 180); near(r.coverage.raw.coverage, 0.9); near(r.coverage.raw.abstention, 0.1);
  assert.equal(r.coverage.p20.coverage, 1); assert.equal(r.coverage.p20.abstention, 0);
  const by = Object.fromEntries(r.models.map((m) => [m.id, m]));
  assert.deepEqual(r.models.map((m) => m.id), MODELS);
  assert.ok(r.models.every((m) => m.n === 180 && m.games === 40)); // identical predictions for every model
  near(by.mkt.brier, 0.25); near(by.mkt.logLoss, Math.LN2);
  near(by.p20.brier, 0.04); near(by.p20.logLoss, -Math.log(0.8));
  assert.ok(by.p20.brierCI[0] <= 0.04 + 1e-12 && by.p20.brierCI[1] >= 0.04 - 1e-12);
  // p20 always backs the right side at -110: every priced bet wins 0.909 units.
  assert.equal(by.p20.bets, 180); near(by.p20.roi, 100 / 110); assert.equal(by.p20.maxDrawdown, 0);
  near(by.p20.clvAvg, (80 - 100) / 180, 1e-12); // 80 overs gained a point (4.5 -> 5.5), 100 unders lost one
  assert.equal(by.p20.clvN, 180);
  assert.equal(by.mkt.bets, 0); assert.equal(by.mkt.roi, null); // exactly 50%: no side, no bet
  const cal = Object.fromEntries(by.p20.calibration.map((b) => [b.bucket, b]));
  assert.deepEqual([cal['<50'].n, cal['<50'].actual, cal['65+'].n, cal['65+'].actual], [100, 0, 80, 1]);
  assert.equal(scoreModel(universe(labEvents()).settled, 'raw', { reps: 10 }).n, 180);
});

test('lab promotion: only a registered model, on its forward period, with its minimum sample, after the Holm correction', () => {
  const events = labEvents();
  let r = labReport(events, reg([{ id: 'p20' }]), { reps: 200, seed: 1 });
  let t = r.tests.find((x) => x.id === 'p20');
  assert.equal(t.n, 180); assert.equal(t.exploratoryN, 0);
  near(t.delta, -Math.log(0.8) - Math.LN2);
  assert.ok(t.high < 0); assert.equal(t.p, 0); assert.equal(t.adjusted, 0);
  assert.equal(t.promote, true);
  assert.match(labText(r), /PROMOTE: every criterion holds/);
  assert.equal(r.everRegistered, 1);
  assert.deepEqual(r.unregistered, ['raw', 'pub', 'p40']);
  for (const c of CRITERIA) assert.ok(labText(r).includes(c)); // the criteria are printed with every report

  // Minimum sample not reached: no promotion, and the report never prints the word for it.
  r = labReport(events, reg([{ id: 'p20', minSample: 1000 }]), { reps: 200 });
  t = r.tests[0];
  assert.equal(t.promote, false);
  assert.ok(t.reasons.some((x) => /forward sample 180 is under its minimum of 1000/.test(x)));
  assert.doesNotMatch(labText(r), /PROMOTE/);

  // Registered AFTER the predictions were made: everything is exploratory, nothing is forward.
  r = labReport(events, reg([{ id: 'p20', forwardFrom: '2026-12-11' }]), { reps: 200 });
  t = r.tests[0];
  assert.deepEqual([t.n, t.exploratoryN, t.promote], [0, 180, false]);
  assert.doesNotMatch(labText(r), /PROMOTE/);

  // No registry at all: results are shown, nothing can be promoted.
  r = labReport(events, null, { reps: 50 });
  assert.deepEqual(r.tests, []);
  assert.match(labText(r), /No registry found/);
  assert.doesNotMatch(labText(r), /PROMOTE/);

  // The baseline and a model equal to it are never promoted.
  r = labReport(events, reg([{ id: 'mkt' }, { id: 'p40' }]), { reps: 100 });
  assert.equal(r.tests.find((x) => x.id === 'mkt').promote, false);
  assert.equal(r.tests.find((x) => x.id === 'p40').promote, false); // identical to the market: delta 0, interval not below zero
});

test('lab: trying many models raises the bar (Holm over every model ever registered, retired ones included)', () => {
  const events = labEvents({ noisy: true });
  const alone = labReport(events, reg([{ id: 'pub' }]), { reps: 400, seed: 2 }).tests[0];
  assert.ok(alone.p > 0 && alone.p < 0.05, `fixture should give a small non-zero p, got ${alone.p}`);
  assert.equal(alone.adjusted, alone.p);
  const crowd = reg([{ id: 'pub' }, ...Array.from({ length: 30 }, (_, i) => ({ id: `tried-${i}`, status: 'retired' }))]);
  const r = labReport(events, crowd, { reps: 400, seed: 2 });
  const t = r.tests.find((x) => x.id === 'pub');
  assert.equal(r.everRegistered, 31);
  assert.equal(t.p, alone.p); // the same evidence...
  near(t.adjusted, Math.min(1, alone.p * 31)); // ...judged against 31 attempts
  assert.ok(t.adjusted > alone.adjusted);
  if (t.adjusted >= 0.05) { assert.equal(t.promote, false); assert.ok(t.reasons.includes('not significant after the Holm correction')); }
  assert.match(labText(r), /Models ever registered: 31/);
});
