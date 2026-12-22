import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { KEY, CHOICES, CHROME, choice, resolve, opposite } from '../site/lib/theme.js';

const file = (p) => readFileSync(new URL(`../site/${p}`, import.meta.url), 'utf8');

test('theme: a first visit, or a value nobody wrote, is Night whatever the device says', () => {
  for (const stored of [null, undefined, '', 'dark', 'DAY', '"day"']) for (const light of [true, false]) assert.equal(resolve(stored, light), 'night');
  assert.equal(choice('auto'), 'auto');
});
test('theme: Night and Day ignore the device, Auto follows it', () => {
  for (const light of [true, false]) { assert.equal(resolve('night', light), 'night'); assert.equal(resolve('day', light), 'day'); }
  assert.equal(resolve('auto', true), 'day');
  assert.equal(resolve('auto', false), 'night');
});
test('theme: one tap always changes what is on screen, from any choice', () => {
  for (const c of CHOICES) for (const light of [true, false]) { const on = resolve(c, light); assert.notEqual(resolve(opposite(on), light), on); }
});

/** Runs the script in <head> against a stand-in page and returns what it set. */
function firstPaint(stored, light, broken = false) {
  const src = file('index.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  const out = { color: CHROME.night };
  vm.runInNewContext(src, {
    localStorage: { getItem: (k) => { if (broken) throw new Error('denied'); return k === KEY ? stored : null; } },
    matchMedia: (q) => ({ matches: q === '(prefers-color-scheme: light)' && light }),
    document: { documentElement: { setAttribute: (k, v) => { out[k] = v; } }, querySelector: () => ({ setAttribute: (k, v) => { out.color = v; } }) },
  });
  return out;
}
test('theme: the script in <head> picks the same theme and status bar colour as the module', () => {
  for (const stored of [null, 'bogus', ...CHOICES]) for (const light of [true, false]) {
    const out = firstPaint(stored, light), want = resolve(stored, light);
    assert.equal(out['data-theme'], want, `${stored} light=${light}`);
    assert.equal(out.color, CHROME[want]);
  }
  assert.equal(firstPaint('day', true, true)['data-theme'], 'night'); // storage blocked
});
test('theme: that script runs before the first stylesheet', () => {
  const html = file('index.html');
  assert.ok(html.indexOf("getItem('sspTheme')") > 0 && html.indexOf("getItem('sspTheme')") < html.indexOf('rel="stylesheet"'));
});

const blocks = () => { const css = file('app.css'); return { night: css.match(/^:root \{([\s\S]*?)\n\}/m)[1], day: css.match(/\n:root\[data-theme="day"\] \{([\s\S]*?)\n\}/)[1], css }; };
const vars = (s) => Object.fromEntries([...s.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
test('theme: Day restates every Night colour except the ones that are the same on purpose', () => {
  const b = blocks(), n = vars(b.night), d = vars(b.day);
  assert.deepEqual(Object.keys(n).filter((k) => !(k in d)).sort(), ['--accent', '--gold', '--on-solid', '--on-solid-2']);
  assert.match(b.night, /color-scheme: dark/); assert.match(b.day, /color-scheme: light/);
});
test('theme: no stylesheet or view names a colour outside the two theme blocks', () => {
  const b = blocks(), lit = /#[0-9a-f]{3,8}\b(?![^{}]*\{)|rgba?\(/gi;
  const rest = b.css.replace(b.night, '').replace(b.day, '').replace(/:root\[data-theme="day"\] \.top \{ --bg-top: (#\w+); \}/, (m, c) => { assert.equal(c, CHROME.day); return ''; });
  for (const [name, text] of [['app.css', rest], ['account.css', file('views/account.css')], ['track.css', file('views/track.css')], ['recap.css', file('views/recap.css')]]) assert.deepEqual(text.match(lit), null, name);
  for (const v of ['app.js', 'views/account.js', 'views/admin.js', 'views/track.js', 'views/theme.js', 'views/recap.js']) assert.deepEqual(file(v).match(/(?:fill|stroke|color|background)[=:]\s*["']?(?:#[0-9a-f]{3,8}\b|rgba?\()/gi), null, v);
});
