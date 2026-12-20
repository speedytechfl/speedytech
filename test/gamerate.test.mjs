import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreGame } from '../site/lib/gamerate.js';

const g = (odds, extra = {}) => ({ home: 'GB', away: 'MIA', indoor: false, weather: null, odds, ...extra });

test('big spread and bad weather make a game unfavorable', () => {
  const r = scoreGame('nfl', g({ spread: -13.5, total: 43.5, open: { spread: -10.5, total: 45.5 } }, { weather: { text: 'Rain and snow', temp: 36 } }));
  assert.equal(r.verdict, 'bad');
  assert.ok(r.reasons.some((x) => /blowout/.test(x.text) && x.pts < 0));
  assert.ok(r.reasons.some((x) => /weather/.test(x.text) && x.pts < 0));
  assert.ok(r.reasons.some((x) => /line move/.test(x.text)));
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
