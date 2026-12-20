// Line history: changes only, closing lines, bounded size, and market snapshots at fixed marks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  emptyHist, recordBookLines, recordAppLines, seriesFor, closingOf, attachHistory, compactHist, mergeHist, loadHist, saveHist,
  marksOf, markWindow, MARKS, KEEP_DAYS, MAX_POINTS,
} from '../scripts/lib/linehist.mjs';

const START = '2026-12-20T18:00:00Z';
const S = Date.parse(START), H = 3600000, MIN = 60000;
const sec = (ms) => Math.floor(ms / 1000);
const book = (o = {}) => ({ g: 'all', pid: '1', m: 'rec', line: 4.5, main: true, books: [{ b: 'DraftKings', o: -110, u: -110 }], gid: 'G1', start: START, ...o });

test('only changes are stored: first sighting, each change with its time, and when it was last seen', () => {
  const h = emptyHist();
  assert.deepEqual(recordBookLines(h, 'nfl', [book()], S - 30 * H), { seen: 1, changes: 1 });
  assert.deepEqual(recordBookLines(h, 'nfl', [book()], S - 29 * H), { seen: 1, changes: 0 }); // same line and prices: nothing stored
  assert.deepEqual(recordBookLines(h, 'nfl', [book()], S - 28 * H), { seen: 1, changes: 0 });
  assert.equal(recordBookLines(h, 'nfl', [book({ books: [{ b: 'DraftKings', o: -125, u: 105 }] })], S - 10 * H).changes, 1); // price moved
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 5.5, books: [{ b: 'DraftKings', o: -110, u: -110 }] })], S - 2 * H).changes, 1); // line moved
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 5.5 })], S - 1 * H).changes, 0);
  const ser = seriesFor(h, 'nfl', 'G1', 'all', '1', 'rec').DraftKings;
  assert.deepEqual(ser.h, [[sec(S - 30 * H), 4.5, -110, -110], [sec(S - 10 * H), 4.5, -125, 105], [sec(S - 2 * H), 5.5, -110, -110]]);
  assert.equal(ser.ls, sec(S - 1 * H));
  assert.deepEqual(h.games['nfl|G1'].obs.b, [30, 29, 28, 10, 2, 1].map((x) => sec(S - x * H))); // every look is remembered, compactly
  // The closing line is the last entry seen before the start, stamped with when it was last SEEN.
  assert.deepEqual(closingOf(h, 'nfl', 'G1', 'all', '1', 'rec', 'DraftKings'), {
    line: 5.5, over: -110, under: -110, at: new Date(S - 1 * H).toISOString(), changedAt: new Date(S - 2 * H).toISOString(),
    first: { line: 4.5, over: -110, under: -110, at: new Date(S - 30 * H).toISOString() },
  });
  assert.equal(closingOf(h, 'nfl', 'G1', 'all', '1', 'rec', 'FanDuel'), null); // never observed: nothing is made up
  assert.equal(closingOf(h, 'nfl', 'G9', 'all', '1', 'rec', 'DraftKings'), null);
});

test('never recorded: alternate lines, in-game lines, an observation at or after the start, an older observation', () => {
  const h = emptyHist();
  recordBookLines(h, 'nfl', [book()], S - 5 * H);
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 6.5, main: false })], S - 4 * H).seen, 0); // alternate line
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 6.5, live: true })], S - 4 * H).seen, 0); // a stored pre-game snapshot, not a new look
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 6.5, gid: null })], S - 4 * H).seen, 0); // game not identified
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 9.5 })], S).seen, 0); // at the start
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 9.5 })], S + 5 * MIN).seen, 0); // after it: an in-play line is not a closing line
  assert.equal(recordBookLines(h, 'nfl', [book({ line: 3.5 })], S - 6 * H).changes, 0); // older than what is held
  assert.equal(recordBookLines(h, 'nfl', [book({ line: NaN })], S - 3 * H).changes, 0);
  assert.deepEqual(seriesFor(h, 'nfl', 'G1', 'all', '1', 'rec').DraftKings.h, [[sec(S - 5 * H), 4.5, -110, -110]]);
  // A missing side stays null: it is never filled in.
  recordBookLines(h, 'nfl', [book({ pid: '2', books: [{ b: 'DraftKings', o: -120 }] })], S - 3 * H);
  assert.deepEqual(seriesFor(h, 'nfl', 'G1', 'all', '2', 'rec').DraftKings.h[0], [sec(S - 3 * H), 4.5, -120, null]);
});

test('pick\'em apps: the standard (middle) line per app, no prices, stamped with the time of the pull', () => {
  const h = emptyHist();
  const dfs = [
    { g: 'all', pid: '1', m: 'rec', start: START, teams: ['AAA', 'BBB'], apps: [{ app: 'PrizePicks', lines: [3.5, 4.5, 5.5] }, { app: 'Underdog', lines: [4.5] }] },
    { g: 'all', pid: '7', m: 'rec', start: START, teams: ['ZZZ'], apps: [{ app: 'PrizePicks', lines: [1.5] }] }, // game cannot be placed
    { g: 'all', pid: '8', m: 'rec', start: '2026-12-19T18:00:00Z', teams: ['AAA'], apps: [{ app: 'PrizePicks', lines: [1.5] }] }, // already started at pull time
  ];
  const gid = (d) => (d.teams.includes('AAA') ? 'G1' : null);
  const pulled = S - 8 * H;
  assert.deepEqual(recordAppLines(h, 'nfl', dfs, pulled, gid), { seen: 2, changes: 2, unplaced: 1 });
  assert.deepEqual(recordAppLines(h, 'nfl', dfs, pulled, gid), { seen: 2, changes: 0, unplaced: 1 }); // the same pull offered again by a later run
  const s = seriesFor(h, 'nfl', 'G1', 'all', '1', 'rec');
  assert.deepEqual(s.PrizePicks, { k: 'a', h: [[sec(pulled), 4.5, null, null]], ls: sec(pulled) });
  assert.deepEqual(s.Underdog.h, [[sec(pulled), 4.5, null, null]]);
  assert.deepEqual(h.games['nfl|G1'].obs, { b: [], a: [sec(pulled)] });
  assert.equal(h.games['nfl|G1'].start, START);
  assert.equal(seriesFor(h, 'nfl', 'G1', 'all', '8', 'rec'), null);
});

test('the site gets a small history array per current line', () => {
  const h = emptyHist();
  recordBookLines(h, 'nfl', [book()], S - 30 * H);
  recordBookLines(h, 'nfl', [book({ line: 5.5 })], S - 2 * H);
  const dfs = [{ g: 'all', pid: '1', m: 'rec', start: START, teams: ['AAA'], apps: [{ app: 'PrizePicks', lines: [4.5] }, { app: 'Sleeper', lines: [4.5] }] }];
  recordAppLines(h, 'nfl', [{ ...dfs[0], apps: [dfs[0].apps[0]] }], S - 8 * H, () => 'G1');
  const lines = [book({ line: 5.5 }), book({ line: 6.5, main: false }), book({ pid: '99' })];
  attachHistory(h, 'nfl', lines, dfs, () => 'G1');
  assert.deepEqual(lines[0].history, [[sec(S - 30 * H), 4.5, -110, -110], [sec(S - 2 * H), 5.5, -110, -110]]); // [time, line, over price, under price]
  assert.equal(lines[0].historyBook, 'DraftKings');
  assert.equal(lines[1].history, undefined); // alternate lines carry none
  assert.equal(lines[2].history, undefined); // never seen before
  assert.deepEqual(dfs[0].apps[0].history, [[sec(S - 8 * H), 4.5, null, null]]);
  assert.equal(dfs[0].apps[1].history, undefined);
});

test('bounded: a started game keeps first + closing and takes nothing more; an old game is dropped', () => {
  const h = emptyHist();
  for (let i = 30; i >= 1; i--) recordBookLines(h, 'nfl', [book({ line: 4.5 + (i % 3) })], S - i * H);
  recordBookLines(h, 'nfl', [book({ gid: 'G2', start: '2026-12-27T18:00:00Z' })], S - 1 * H);
  const ser = () => seriesFor(h, 'nfl', 'G1', 'all', '1', 'rec').DraftKings;
  assert.equal(ser().h.length, 30);
  const first = ser().h[0], last = ser().h[29], ls = ser().ls;
  assert.deepEqual(compactHist(h, S - 30 * MIN), { dropped: 0, cut: 0 }); // not started: untouched
  assert.deepEqual(compactHist(h, S + 10 * MIN), { dropped: 0, cut: 1 });
  assert.deepEqual(ser().h, [first, last]);
  assert.equal(ser().ls, ls);
  assert.equal(h.games['nfl|G1'].done, 1);
  assert.deepEqual(h.games['nfl|G1'].obs, { b: [], a: [] });
  assert.equal(h.games['nfl|G2'].done, undefined);
  assert.deepEqual(compactHist(h, S + 20 * MIN), { dropped: 0, cut: 0 }); // once
  assert.equal(closingOf(h, 'nfl', 'G1', 'all', '1', 'rec', 'DraftKings').line, last[1]); // the closing line survives the cut
  assert.equal(compactHist(h, S + (KEEP_DAYS + 1) * 24 * H).dropped, 1); // G1 gone, G2 (a week later) stays
  assert.deepEqual(Object.keys(h.games), ['nfl|G2']);
  // A line that flips on every look cannot grow without limit either.
  const f = emptyHist();
  for (let i = 0; i < MAX_POINTS + 50; i++) recordBookLines(f, 'nfl', [book({ line: 4.5 + (i % 2), start: '2027-06-01T00:00:00Z' })], S + i * MIN);
  const fs = seriesFor(f, 'nfl', 'G1', 'all', '1', 'rec').DraftKings.h;
  assert.equal(fs.length, MAX_POINTS);
  assert.equal(fs[0][0], sec(S)); // the first sighting is kept
  assert.equal(fs[MAX_POINTS - 1][0], sec(S + (MAX_POINTS + 49) * MIN)); // and the newest
});

test('two copies (cache, data branch, site) merge without losing an observation; the file round-trips', async () => {
  const a = emptyHist(), b = emptyHist();
  recordBookLines(a, 'nfl', [book()], S - 30 * H);
  recordBookLines(a, 'nfl', [book({ line: 5.5 })], S - 20 * H);
  recordBookLines(b, 'nfl', [book()], S - 30 * H);
  recordBookLines(b, 'nfl', [book({ line: 5.5 })], S - 19 * H); // b saw the change an hour later
  recordBookLines(b, 'nfl', [book({ line: 6.5 })], S - 5 * H);
  recordBookLines(b, 'nfl', [book({ pid: '2', gid: 'G2' })], S - 5 * H);
  const m = mergeHist(a, b);
  const ser = seriesFor(m, 'nfl', 'G1', 'all', '1', 'rec').DraftKings;
  assert.deepEqual(ser.h.map((e) => [e[0], e[1]]), [[sec(S - 30 * H), 4.5], [sec(S - 20 * H), 5.5], [sec(S - 5 * H), 6.5]]); // earliest sighting of each change, no repeats
  assert.equal(ser.ls, sec(S - 5 * H));
  assert.deepEqual(m.games['nfl|G1'].obs.b, [30, 20, 19, 5].map((x) => sec(S - x * H)));
  assert.ok(m.games['nfl|G2']);
  assert.deepEqual(mergeHist(null, a), a);
  assert.deepEqual(mergeHist(a, { schema: 99 }), a);
  assert.deepEqual(mergeHist(null, null), emptyHist());
  const dir = await mkdtemp(join(tmpdir(), 'lh-'));
  assert.deepEqual(await loadHist(dir), emptyHist()); // no file yet
  await saveHist(dir, m);
  assert.deepEqual(await loadHist(dir), m);
});

test('market snapshots: the observation nearest each mark with its ACTUAL time; outside the tolerance it is missing, never interpolated', () => {
  const s = sec(S), h = 3600, min = 60;
  assert.deepEqual(MARKS.map((m) => m[0]), ['h24', 'h6', 'm90', 'm30', 'm5']);
  assert.deepEqual([markWindow(1440), markWindow(360), markWindow(90), markWindow(30), markWindow(5)].map((x) => x / 60), [360, 90, 22.5, 10, 10]); // 25% of the distance, at least 10 minutes
  const ser = { k: 'b', h: [[s - 30 * h, 4.5, -110, -110], [s - 7 * h, 5.5, -120, 100]], ls: s - 20 * min };
  const obs = [s - 30 * h, s - 25 * h, s - 7 * h, s - 100 * min, s - 20 * min, s - 4 * min];
  const m = marksOf(ser, obs, s);
  assert.deepEqual(m.first, { t: s - 30 * h, line: 4.5, over: -110, under: -110 });
  assert.deepEqual(m.h24, { t: s - 25 * h, line: 4.5, over: -110, under: -110 }); // seen 25 h before: recorded as 25 h, not as "24 h"
  assert.deepEqual(m.h6, { t: s - 7 * h, line: 5.5, over: -120, under: 100 });
  assert.deepEqual(m.m90, { t: s - 100 * min, line: 5.5, over: -120, under: 100 }); // the value is the last change at or before the look
  assert.deepEqual(m.m30, { t: s - 20 * min, line: 5.5, over: -120, under: 100 }); // exactly at the edge of its 10-minute window
  assert.deepEqual(m.m5, { missing: true }); // the feed was looked at 4 minutes before, but this line was last seen 20 minutes before: not carried forward
  assert.deepEqual(m.close, { t: s - 20 * min, line: 5.5, over: -120, under: 100 });
  // A line seen once, a day and a half out: every later mark is missing.
  const once = marksOf({ h: [[s - 40 * h, 4.5, null, null]], ls: s - 40 * h }, [s - 40 * h], s);
  assert.deepEqual([once.first.t, once.close.t], [s - 40 * h, s - 40 * h]);
  for (const k of ['h24', 'h6', 'm90', 'm30', 'm5']) assert.deepEqual(once[k], { missing: true });
  // No series at all (an app that was never pulled for this player): everything is missing.
  const none = marksOf(null, [s - h], s);
  assert.deepEqual(Object.keys(none), ['first', 'h24', 'h6', 'm90', 'm30', 'm5', 'close']);
  assert.ok(Object.values(none).every((x) => x.missing === true));
  // An observation after the start is never a snapshot.
  const late = marksOf({ h: [[s - 2 * h, 4.5, -110, -110]], ls: s + 60 }, [s - 2 * h, s + 60], s);
  assert.deepEqual(late.close, { missing: true });
  assert.deepEqual(late.m5, { missing: true });
});
