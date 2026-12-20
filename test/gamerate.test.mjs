import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreGame } from '../site/lib/gamerate.js';

const g = (odds, extra = {}) => ({ home: 'GB', away: 'MIA', indoor: false, weather: null, odds, ...extra });

test('big spread and bad weather make a game unfavorable', () => {
  const r = scoreGame('nfl', g({ spread: -13.5, total: 43.5, open: { spread: -10.5, total: 45.5 } }, { weather: { text: 'Rain and snow', temp: 36 } }));
  assert.equal(r.verdict, 'bad');
  assert.ok(r.reasons.some((x) => /blowout/.test(x.text) && x.pts < 0));
  assert.ok(r.reasons.some((x) => /weather/.test(x.text) && x.pts < 0));
  // -10.5 to -13.5 from the look-ahead line is ordinary drift for the NFL, not a flag.
  assert.ok(!r.reasons.some((x) => /line move/.test(x.text)));
});

test('close indoor high-total game is favorable', () => {
  const r = scoreGame('nfl', g({ spread: -1.5, total: 51.5, open: { spread: -1.5, total: 51 } }, { indoor: true }));
  assert.equal(r.verdict, 'good');
  assert.ok(r.reasons.every((x) => x.pts >= 0));
});

test('a big line move keeps an otherwise good game from being green', () => {
  const r = scoreGame('nfl', g({ spread: -2.5, total: 41.5, open: { spread: 2.5, total: 41.5 } }, { indoor: true }));
  assert.equal(r.verdict, 'mixed');
});

test('questionable stars count against; confirmed outs are context only', () => {
  const o = { spread: -3, total: 44, open: { spread: -3, total: 44 } };
  const shaky = scoreGame('nfl', g(o, { indoor: true }), [{ name: 'A', team: 'GB', status: 'Questionable', rank: 3 }, { name: 'B', team: 'MIA', status: 'Doubtful', rank: 9 }]);
  assert.equal(shaky.verdict, 'bad');
  const out = scoreGame('nfl', g(o, { indoor: true }), [{ name: 'A', team: 'GB', status: 'Out', rank: 3 }]);
  assert.equal(out.verdict, 'good');
  assert.ok(out.reasons.some((x) => /Confirmed out/.test(x.text) && x.pts === 0));
});

test('no odds means no rating; back-to-back counts against in the NBA', () => {
  assert.equal(scoreGame('nba', g(null)).verdict, 'none');
  const r = scoreGame('nba', g({ spread: -6, total: 224, open: { spread: -6, total: 224 } }, { indoor: true }), [], ['GB']);
  assert.ok(r.reasons.some((x) => /back-to-back/.test(x.text) && x.pts === -1));
  assert.equal(r.verdict, 'mixed');
});

test('basketball earns nothing for being indoors; baseball weather is not about passing', () => {
  const r = scoreGame('nba', g({ spread: -7.5, total: 224, open: { spread: -7.5, total: 224 } }, { indoor: true }), [{ name: 'A', team: 'GB', status: 'Out', rank: 3 }]);
  assert.ok(!r.reasons.some((x) => /Indoors/.test(x.text)));
  assert.equal(r.verdict, 'mixed');
  const m = scoreGame('mlb', g({ total: 8.5 }, { weather: { text: 'Rain', temp: 60 } }));
  assert.ok(m.reasons.some((x) => /weather/.test(x.text) && x.pts < 0 && !/passing/.test(x.text)));
});

test('NFL line move: only a move well past routine drift from the look-ahead line is flagged', () => {
  const moved = (open, now) => scoreGame('nfl', g({ ...now, open }, { indoor: true })).reasons.find((x) => /line move/.test(x.text));
  // Real slate of 2026-12-20: these fired before (12 of 13 games) and are ordinary week-long drift.
  assert.equal(moved({ spread: -4.5, total: 40.5 }, { spread: -2.5, total: 41.5 }), undefined); // CLE @ NYG
  assert.equal(moved({ spread: -3, total: 43.5 }, { spread: -4.5, total: 40.5 }), undefined); // JAX @ HOU
  assert.equal(moved({ spread: -3.5, total: 45.5 }, { spread: -7, total: 42.5 }), undefined); // NO @ TB
  assert.equal(moved({ spread: 4.5, total: 41.5 }, { spread: 7, total: 45.5 }), undefined); // DEN @ LV
  // Genuine moves: a starting quarterback ruled out, a favorite flipped, a total re-rated by 8.
  const kc = moved({ spread: -2.5, total: 45.5 }, { spread: -10.5, total: 37.5 }); // NE @ KC
  assert.equal(kc.pts, -1); assert.match(kc.text, /since the early line \(spread -2.5 → -10.5, total 45.5 → 37.5\)/);
  assert.match(moved({ spread: 2.5, total: 45.5 }, { spread: -2.5, total: 40.5 }).text, /\(spread 2.5 → -2.5\)/); // BAL @ PIT: spread only, total moved 5
  assert.match(moved({ spread: 1.5, total: 46.5 }, { spread: -4.5, total: 44.5 }).text, /spread 1.5 → -4.5/); // DET @ MIN
  assert.match(moved({ spread: 2.5, total: 47.5 }, { spread: 3, total: 55.5 }).text, /\(total 47.5 → 55.5\)/); // CIN @ CAR
  // The NBA opens the same day, so its smaller thresholds stay.
  assert.ok(scoreGame('nba', g({ spread: -6, total: 224, open: { spread: -3, total: 224 } })).reasons.some((x) => /Big line move \(spread -3 → -6\)/.test(x.text)));
});

test('the game total is context: it never adds to or takes from the rating', () => {
  const at = (league, total) => scoreGame(league, g({ spread: -6, total, open: { spread: -6, total } }, { indoor: true }));
  const hi = at('nfl', 55.5), mid = at('nfl', 44), lo = at('nfl', 37.5);
  assert.equal(hi.score, mid.score); assert.equal(lo.score, mid.score);
  assert.equal(hi.reasons.find((x) => /High total/.test(x.text)).pts, 0);
  assert.equal(lo.reasons.find((x) => /Low total/.test(x.text)).pts, 0);
  assert.ok(![...hi.reasons, ...lo.reasons].some((x) => /good for overs|lean unders/.test(x.text)));
  assert.equal(at('nba', 239.5).score, at('nba', 224).score);
});
