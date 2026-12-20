// The private research archive: append-only segments, integrity and recovery, events, health,
// git transport, fail-closed publishing, and the separation from everything public.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, cp, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archiveConfig, appendSegment, verifyArchive, readIndex, readManifest, readEvents, listMonths, countEvents, buildState, planEvents,
  shadowProbs, changedFields, firstPredictions, healthOf, healthMarkdown, scrub, runArchive, beginPublish, finishPublish, DEFAULT_REGISTRY, REVISION_PROB,
} from '../scripts/lib/archive.mjs';
import { emptyHist, recordBookLines } from '../scripts/lib/linehist.mjs';
import { hydrateHistory, MODEL_VERSION } from '../scripts/lib/track.mjs';
import { ledgerSeal, ledgerIntegrity, pickLedger, findResearch } from '../scripts/lib/ledger.mjs';
import { verifySite } from '../scripts/verify.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p = 'arch-') => mkdtemp(join(tmpdir(), p));
const at = (iso) => Date.parse(iso);
const START = '2026-12-20T18:00:00Z';
const S = at(START), H = 3600000;
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

// ---------------------------------------------------------------------------
// Fixtures: a tiny NFL history and board rows shaped like the site's
// ---------------------------------------------------------------------------
function history(passYds = 200) {
  const stats = ['passCmp', 'passAtt', 'passYds', 'passTD', 'passInt', 'rushAtt', 'rushYds', 'rushTD', 'rushLong', 'rec', 'recYds', 'recTD', 'recLong', 'targets', 'tackles', 'soloTackles', 'sacks', 'defInt', 'fgm', 'fga', 'xpm', 'kickPts', 'fumLost'];
  const row = (gi, s) => [gi, 1, 1, ...stats.map((k) => s[k] ?? 0)];
  return hydrateHistory({ league: 'nfl', games: [{ id: 'G1', d: '2026-12-13T18:00Z', h: 'AAA', a: 'BBB', hs: 20, as: 17 }, { id: 'G2', d: START, h: 'AAA', a: 'CCC', hs: 30, as: 10 }],
    groups: { all: { stats, players: [{ id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', g: [row(0, { passYds: 250 }), row(1, { passYds })] }] } } }, 'nfl');
}
const bookRow = (o = {}) => ({
  player: { id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', group: 'all' }, marketKey: 'passYds', market: { label: 'Passing Yards' }, line: 225.5,
  lineRec: { gid: 'G2', start: START, books: [{ b: 'DraftKings', o: -110, u: -110 }] }, game: { id: 'G2', date: START }, opp: 'CCC',
  mkt: { over: 0.5, under: 0.5, book: 'DraftKings' }, season: { hits: 4, misses: 8, avg: 210 }, rec: { hits: 4, misses: 8 }, games: 12,
  why: { verdict: 'under', score: -3, list: [{ key: 'season', dir: -1, weight: 1.5 }] }, bet: { units: 1, side: 'under', price: -110, book: 'DraftKings', prob: 0.6 }, ...o,
});
const appRow = (o = {}) => bookRow({ app: 'PrizePicks', lineRec: { gid: 'G2', start: START, books: [] }, mkt: null, bet: null, est: 0.45, ...o });
const T0 = S - 30 * H; // the first run that sees the lines
/** A line history in which DraftKings was seen 30 h, 25 h and 1 h before the start (line moved at 1 h). */
function lineHist() {
  const h = emptyHist();
  const l = (line, o = -110, u = -110) => [{ g: 'all', pid: 'Q', m: 'passYds', line, main: true, books: [{ b: 'DraftKings', o, u }], gid: 'G2', start: START }];
  recordBookLines(h, 'nfl', l(225.5), T0);
  recordBookLines(h, 'nfl', l(225.5), S - 25 * H);
  recordBookLines(h, 'nfl', l(230.5, -120, 100), S - 1 * H);
  return h;
}
/** Everything one event-market goes through, as a list of events (state rebuilt from the events before each step). */
function lifecycle() {
  const events = [];
  const step = (o) => { const add = planEvents({ state: buildState(events), lineHist: lineHist(), ...o }); events.push(...add); return add; };
  const first = step({ leagues: { nfl: { h: history(), rows: [bookRow(), appRow()], srcAt: '2026-12-19T11:58:00.000Z' } }, now: T0, fresh: true });
  const same = step({ leagues: { nfl: { h: history(), rows: [bookRow(), appRow()] } }, now: T0 + 600000 });
  const revised = step({ leagues: { nfl: { h: history(), rows: [bookRow({ line: 230.5, injury: { status: 'Questionable' } }), appRow()] } }, now: S - 20 * H });
  const closed = step({ leagues: { nfl: { h: history(), rows: [] } }, now: S + 4 * H });
  const again = step({ leagues: { nfl: { h: history(), rows: [] } }, now: S + 5 * H });
  const corrected = step({ leagues: { nfl: { h: history(231), rows: [] } }, now: S + 30 * H });
  return { events, first, same, revised, closed, again, corrected };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
test('archive is off until BOTH the repository variable and the token exist; names only, never a guess', () => {
  assert.deepEqual(archiveConfig({}, ROOT), { mode: 'off', why: 'research archive not configured' });
  assert.match(archiveConfig({ ARCHIVE_REPO: 'speedytechfl/speedytech-archive' }, ROOT).why, /ARCHIVE_TOKEN is not set/);
  assert.match(archiveConfig({ ARCHIVE_TOKEN: 'x' }, ROOT).why, /ARCHIVE_REPO is not set/);
  assert.equal(archiveConfig({ ARCHIVE_TOKEN: 'x' }, ROOT).mode, 'off');
  assert.match(archiveConfig({ ARCHIVE_REPO: 'not a repo', ARCHIVE_TOKEN: 'x' }, ROOT).why, /not "owner\/name"/);
  const on = archiveConfig({ ARCHIVE_REPO: 'speedytechfl/speedytech-archive', ARCHIVE_TOKEN: 'tok', RUNNER_TEMP: '/tmp/r' }, ROOT);
  assert.equal(on.mode, 'git');
  assert.equal(on.remote, 'https://github.com/speedytechfl/speedytech-archive.git'); // the token is never part of the URL
  assert.ok(!on.remote.includes('tok'));
  assert.equal(on.dir, resolve('/tmp/r/ssp-research-archive'));
  // In a workflow a folder alone is not an archive (the repository and the token are required there).
  assert.equal(archiveConfig({ ARCHIVE_DIR: '/tmp/x', GITHUB_ACTIONS: 'true' }, ROOT).mode, 'off');
  assert.equal(archiveConfig({ ARCHIVE_DIR: '/tmp/x' }, ROOT).mode, 'dir');
});

test('the archive working folder can never be inside the public project (site, cache, anywhere)', () => {
  for (const inside of ['site/data/archive', 'site', '.cache/archive', '.cache', 'archive', '.']) {
    const c = archiveConfig({ ARCHIVE_REPO: 'o/r', ARCHIVE_TOKEN: 't', ARCHIVE_DIR: join(ROOT, inside) }, ROOT);
    assert.equal(c.mode, 'invalid', inside);
    assert.match(c.why, /inside the public project/);
  }
  assert.equal(archiveConfig({ ARCHIVE_REPO: 'o/r', ARCHIVE_TOKEN: 't', ARCHIVE_DIR: join(ROOT, '..', 'elsewhere') }, ROOT).mode, 'git');
});

// ---------------------------------------------------------------------------
// Segments, manifest, hash chain
// ---------------------------------------------------------------------------
const pred = (n, o = {}) => ({ e: 'prediction', id: `pr_${n}`, em: `em_${n}`, firstOfEm: true, t: '2026-12-18T12:00:00.000Z', line: 4.5, ...o });
async function threeDays() {
  const dir = await tmp();
  const a = await appendSegment(dir, [pred(1), pred(2)], at('2026-12-18T12:00:00Z'));
  const b = await appendSegment(dir, [pred(3)], at('2026-12-19T12:00:00Z'));
  const c = await appendSegment(dir, [pred(4), pred(5), pred(6)], at('2026-12-20T12:00:00Z'));
  return { dir, entries: [a, b, c], month: join(dir, 'archive', '2026-12') };
}

test('append-only segments: one immutable gzip JSONL file per write, a manifest line with counts and SHA-256, a chained hash', async () => {
  const { dir, entries, month } = await threeDays();
  assert.deepEqual((await readdir(month)).sort(), ['000001.jsonl.gz', '000002.jsonl.gz', '000003.jsonl.gz', 'manifest.jsonl']);
  assert.deepEqual(entries.map((e) => [e.seq, e.day, e.file, e.records]), [[1, '2026-12-18', '000001.jsonl.gz', 2], [2, '2026-12-19', '000002.jsonl.gz', 1], [3, '2026-12-20', '000003.jsonl.gz', 3]]);
  assert.equal(entries[0].prev, '0'.repeat(64));
  assert.equal(entries[1].prev, entries[0].hash);
  assert.equal(entries[2].prev, entries[1].hash);
  assert.match(entries[0].sha256, /^[0-9a-f]{64}$/);
  const first = await readFile(join(month, '000001.jsonl.gz'));
  assert.deepEqual(gunzipSync(first).toString().trim().split('\n').map((l) => JSON.parse(l)), [pred(1), pred(2)]);
  // Writing later segments never touches earlier files.
  const before = await stat(join(month, '000001.jsonl.gz'));
  await appendSegment(dir, [pred(7)], at('2026-12-20T13:00:00Z'));
  assert.deepEqual(await readFile(join(month, '000001.jsonl.gz')), first);
  assert.equal((await stat(join(month, '000001.jsonl.gz'))).mtimeMs, before.mtimeMs);
  const index = await readIndex(dir);
  assert.deepEqual([index.seq, index.months['2026-12'].segments, index.months['2026-12'].records, index.months['2026-12'].counts.em], [4, 4, 7, 7]);
  assert.equal(index.lastWrite, '2026-12-20T13:00:00.000Z');
  assert.equal((await readEvents(dir, ['2026-12'])).length, 7);
  assert.equal(await appendSegment(dir, [], at('2026-12-20T14:00:00Z')), null); // nothing to say: nothing written
  const v = await verifyArchive(dir);
  assert.deepEqual([v.ok, v.errors, v.segments, v.records, v.months], [true, [], 4, 7, ['2026-12']]);
});

test('the chain runs across months, and a sparse checkout of the last two months still verifies', async () => {
  const dir = await tmp();
  await appendSegment(dir, [pred(1)], at('2026-11-30T12:00:00Z'));
  await appendSegment(dir, [pred(2)], at('2026-12-01T12:00:00Z'));
  await appendSegment(dir, [pred(3)], at('2027-01-01T12:00:00Z'));
  assert.deepEqual(await listMonths(dir), ['2026-11', '2026-12', '2027-01']);
  assert.equal((await verifyArchive(dir)).ok, true);
  const dec = await readManifest(dir, '2026-12'), nov = await readManifest(dir, '2026-11');
  assert.equal(dec[0].prev, nov[0].hash);
  // What the workflow has on disk: only the newest two month folders.
  await rm(join(dir, 'archive', '2026-11'), { recursive: true });
  const part = await verifyArchive(dir, { months: ['2026-12', '2027-01'], partial: true });
  assert.deepEqual([part.ok, part.segments], [true, 2]);
  // ...and a break at the seam is still caught, from the hash index.json holds for the month before.
  const lines = (await readFile(join(dir, 'archive', '2026-12', 'manifest.jsonl'), 'utf8')).replace(dec[0].prev, 'f'.repeat(64));
  await writeFile(join(dir, 'archive', '2026-12', 'manifest.jsonl'), lines);
  const broken = await verifyArchive(dir, { months: ['2026-12', '2027-01'], partial: true });
  assert.equal(broken.ok, false);
});

test('integrity check catches: a truncated file, a missing day, a changed record, a hash mismatch, an unlisted file, a stale index', async () => {
  const fresh = async () => { const x = await threeDays(); const backup = await tmp('bak-'); await cp(x.dir, backup, { recursive: true }); return { ...x, backup }; };
  const errorsOf = async (dir) => (await verifyArchive(dir)).errors.join('\n');

  // Truncated file (a write or a download cut short).
  let x = await fresh();
  const whole = await readFile(join(x.month, '000002.jsonl.gz'));
  await writeFile(join(x.month, '000002.jsonl.gz'), whole.subarray(0, Math.floor(whole.length / 2)));
  assert.match(await errorsOf(x.dir), /2026-12\/000002\.jsonl\.gz: SHA-256 mismatch \(file changed or cut short\)/);
  // RECOVERY: put the folder back from the independent copy and it verifies again.
  await rm(x.dir, { recursive: true }); await cp(x.backup, x.dir, { recursive: true });
  assert.equal((await verifyArchive(x.dir)).ok, true);

  // Missing day: the file is gone.
  x = await fresh();
  await rm(join(x.month, '000002.jsonl.gz'));
  assert.match(await errorsOf(x.dir), /000002\.jsonl\.gz: file missing/);
  // Missing day: file AND its manifest line removed, to hide it.
  x = await fresh();
  await rm(join(x.month, '000002.jsonl.gz'));
  const kept = (await readFile(join(x.month, 'manifest.jsonl'), 'utf8')).split('\n').filter((l) => l && JSON.parse(l).seq !== 2);
  await writeFile(join(x.month, 'manifest.jsonl'), `${kept.join('\n')}\n`);
  let e = await errorsOf(x.dir);
  assert.match(e, /000003\.jsonl\.gz: chain broken/);
  assert.match(e, /sequence jumps from 1 to 3 \(missing segment\)/);
  assert.match(e, /index lists 3 segments, manifest has 2/);

  // A record edited after the fact (re-zipped cleanly): the SHA-256 no longer matches.
  x = await fresh();
  await writeFile(join(x.month, '000001.jsonl.gz'), gzipSync(Buffer.from(`${JSON.stringify(pred(1, { line: 9.5 }))}\n${JSON.stringify(pred(2))}\n`)));
  assert.match(await errorsOf(x.dir), /000001\.jsonl\.gz: SHA-256 mismatch/);
  // ...and fixing up the manifest's SHA to match is caught by the chained hash.
  const edited = await readFile(join(x.month, '000001.jsonl.gz'));
  const { createHash } = await import('node:crypto');
  const lines = (await readFile(join(x.month, 'manifest.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  lines[0].sha256 = createHash('sha256').update(edited).digest('hex'); lines[0].bytes = edited.length;
  await writeFile(join(x.month, 'manifest.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  assert.match(await errorsOf(x.dir), /000001\.jsonl\.gz: manifest entry hash mismatch/);

  // A segment nobody listed, and a manifest cut back to an earlier state.
  x = await fresh();
  await writeFile(join(x.month, '000009.jsonl.gz'), gzipSync('{}\n'));
  assert.match(await errorsOf(x.dir), /000009\.jsonl\.gz: segment not listed in the manifest/);
  x = await fresh();
  const two = (await readFile(join(x.month, 'manifest.jsonl'), 'utf8')).split('\n').filter(Boolean).slice(0, 2);
  await writeFile(join(x.month, 'manifest.jsonl'), `${two.join('\n')}\n`);
  await rm(join(x.month, '000003.jsonl.gz'));
  e = await errorsOf(x.dir);
  assert.match(e, /index\.json head does not match the last manifest entry/);

  // The whole month folder gone.
  x = await fresh();
  await rm(x.month, { recursive: true });
  assert.match(await errorsOf(x.dir), /2026-12: listed in index\.json but its folder is missing/);
});

test('write failure: a failed write leaves the archive intact, is reported, and the next write goes through', async () => {
  const { dir, month } = await threeDays();
  const real = await import('node:fs/promises');
  // The disk refuses the segment.
  const noSpace = { ...real, writeFile: async (p, ...rest) => { if (String(p).endsWith('.jsonl.gz.tmp')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return real.writeFile(p, ...rest); } };
  await assert.rejects(appendSegment(dir, [pred(10)], at('2026-12-20T15:00:00Z'), noSpace), /ENOSPC/);
  assert.equal((await verifyArchive(dir)).ok, true);
  assert.equal((await readIndex(dir)).seq, 3); // nothing was acknowledged
  // The segment landed but the manifest line did not (a crash in between).
  const noManifest = { ...real, appendFile: async () => { throw new Error('EIO: i/o error'); } };
  await assert.rejects(appendSegment(dir, [pred(10)], at('2026-12-20T15:00:00Z'), noManifest), /EIO/);
  const v = await verifyArchive(dir);
  assert.equal(v.ok, false); // the stray file is visible to the check...
  assert.match(v.errors.join('\n'), /000004\.jsonl\.gz: segment not listed/);
  // ...and the next write clears it and continues the chain from the last acknowledged segment.
  const next = await appendSegment(dir, [pred(10), pred(11)], at('2026-12-20T16:00:00Z'));
  assert.equal(next.seq, 4);
  assert.deepEqual((await readdir(month)).filter((n) => n.endsWith('.tmp')), []);
  const after = await verifyArchive(dir);
  assert.deepEqual([after.ok, after.segments, after.records], [true, 4, 8]);
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
test('shadow models: five probabilities of the over from the row as it stood; the market is null without a two-sided price', () => {
  const s = shadowProbs(bookRow());
  assert.deepEqual(s, { raw: 0.3333, pub: 0.4, mkt: 0.5, p20: 0.4375, p40: 0.4615 }); // 4/12; 1 - 0.6; no-vig; (4 + 20*0.5)/32; (4 + 40*0.5)/52
  const a = shadowProbs(appRow());
  assert.deepEqual(a, { raw: 0.3333, pub: 0.45, mkt: null, p20: 0.4375, p40: 0.4615 });
  assert.equal(shadowProbs(bookRow({ season: { hits: 0, misses: 0 }, rec: { hits: 0, misses: 0 } })).raw, null); // no games: no rate
});

test('events: the universe is recorded once per platform, frozen, with ids, both prices, no-vig, recommendation and shadow models', () => {
  const { first, same } = lifecycle();
  assert.deepEqual(first.map((e) => e.e), ['init', 'prediction', 'prediction']);
  assert.deepEqual(same, []); // a second run inside the hour, nothing changed: nothing written
  const [, dk, pp] = first;
  assert.equal(dk.em, pp.em); // one event-market...
  assert.notEqual(dk.offer, pp.offer); // ...two offers
  assert.match(dk.em, /^em_/); assert.match(dk.offer, /^of_/); assert.match(dk.id, /^pr_/);
  assert.deepEqual([dk.firstOfEm, pp.firstOfEm], [true, undefined]);
  assert.deepEqual([dk.mv, dk.league, dk.gameId, dk.playerId, dk.marketKey, dk.start], [MODEL_VERSION, 'nfl', 'G2', 'Q', 'passYds', START]);
  assert.deepEqual([dk.platform, dk.kind, dk.line, dk.over, dk.under, dk.nv, dk.srcAt], ['DraftKings', 'book', 225.5, -110, -110, 0.5, '2026-12-19T11:58:00.000Z']);
  assert.deepEqual([dk.rec, dk.pick, dk.prob], ['under', 'staked', 0.4]); // the public recommendation is ONE field: over / under / none
  assert.deepEqual([pp.platform, pp.kind, pp.over, pp.under, pp.nv, pp.rec, pp.pick], ['PrizePicks', 'app', null, null, null, 'under', 'lean']); // an app has no price: none is invented
  assert.deepEqual(dk.shadow, { raw: 0.3333, pub: 0.4, mkt: 0.5, p20: 0.4375, p40: 0.4615 });
  assert.deepEqual(dk.input.season, [4, 12]);
  // A row the board makes no call on is still recorded: recommendation "none".
  const none = planEvents({ state: buildState([]), leagues: { nfl: { h: history(), rows: [bookRow({ bet: null, why: { verdict: 'none', score: 0.2, list: [] } })] } }, lineHist: emptyHist(), now: T0 });
  assert.deepEqual([none.length, none[0].rec, none[0].pick], [1, 'none', null]);
  // Never recorded: a game that has started, a reference row, a row without a game.
  const skip = planEvents({ state: buildState([]), leagues: { nfl: { h: history(), rows: [bookRow(), bookRow({ reference: true })] } }, lineHist: emptyHist(), now: S + 1 });
  assert.deepEqual(skip, []);
});

test('events: a later change is a revision (never an edit); small probability noise is not', () => {
  const { events, revised } = lifecycle();
  assert.deepEqual(revised.map((e) => e.e), ['revision']);
  const r = revised[0], original = events.find((e) => e.e === 'prediction' && e.platform === 'DraftKings');
  assert.deepEqual(r.changed, ['line', 'injury']);
  assert.equal(r.pred, original.id);
  assert.deepEqual([r.line, r.injury, original.line], [230.5, 'Questionable', 225.5]); // the original still says 225.5
  const last = { line: 225.5, over: -110, under: -110, nv: 0.5, rec: 'under', prob: 0.4, injury: null };
  const body = (o) => ({ line: 225.5, over: -110, under: -110, nv: 0.5, rec: 'under', prob: 0.4, input: { injury: null }, ...o });
  assert.deepEqual(changedFields(last, body({})), []);
  assert.deepEqual(changedFields(last, body({ prob: 0.4 + REVISION_PROB / 2 })), []);
  assert.deepEqual(changedFields(last, body({ prob: 0.4 + REVISION_PROB })), ['probability']);
  assert.deepEqual(changedFields(last, body({ nv: 0.53 })), ['price']);
  assert.deepEqual(changedFields(last, body({ under: null, nv: null })), ['price']);
  assert.deepEqual(changedFields(last, body({ rec: 'none' })), ['recommendation']);
});

test('events: close with market snapshots (actual times, missing marks), settlement, and a stat correction as its own event', () => {
  const { closed, again, corrected, events } = lifecycle();
  assert.deepEqual(closed.map((e) => e.e), ['close', 'close', 'settlement']);
  assert.deepEqual(again, []); // closed and settled once
  const dk = closed.find((e) => e.platform === 'DraftKings'), pp = closed.find((e) => e.platform === 'PrizePicks');
  assert.deepEqual([dk.line, dk.over, dk.under, dk.at, dk.missing], [230.5, -120, 100, new Date(S - 1 * H).toISOString(), false]);
  assert.deepEqual(Object.keys(dk.marks), ['first', 'h24', 'h6', 'm90', 'm30', 'm5', 'close']);
  // 30 h before: the first sighting. 25 h before: inside the 24 h window, kept with its real time.
  assert.deepEqual(dk.marks.first, { t: new Date(T0).toISOString(), line: 225.5, over: -110, under: -110, platform: 'DraftKings', nv: 0.5, availability: 'not listed', mv: MODEL_VERSION, prob: 0.4, rec: 'under' });
  assert.deepEqual([dk.marks.h24.t, dk.marks.h24.line, dk.marks.h24.availability], [new Date(S - 25 * H).toISOString(), 225.5, 'not listed']);
  for (const k of ['h6', 'm90', 'm30', 'm5']) assert.deepEqual(dk.marks[k], { missing: true }); // nobody looked then: missing, not interpolated
  // The closing snapshot carries the model's state at that time: the revision (injury listed) came 20 h before.
  assert.deepEqual([dk.marks.close.t, dk.marks.close.line, dk.marks.close.availability], [new Date(S - 1 * H).toISOString(), 230.5, 'Questionable']);
  assert.ok(Math.abs(dk.marks.close.nv - 0.5217) < 1e-4);
  // The app was never observed in the line history: its close and every mark are missing.
  assert.deepEqual([pp.missing, pp.line, pp.at], [true, null, null]);
  assert.ok(Object.values(pp.marks).every((m) => m.missing === true));
  const st = closed[2];
  assert.deepEqual([st.status, st.actual, st.basis, st.predictions], ['settled', 200, 'line', 2]);
  // The box score later changes 200 -> 231: a correction event; the settlement is not rewritten.
  assert.deepEqual(corrected.map((e) => e.e), ['correction']);
  assert.deepEqual([corrected[0].of, corrected[0].was, corrected[0].now], [st.id, { status: 'settled', actual: 200, basis: 'line' }, { status: 'settled', actual: 231, basis: 'line' }]);
  assert.equal(events.find((e) => e.e === 'settlement').actual, 200);
});

test('first prediction per event-market: a sportsbook and an app on the same prop count once, with close and corrected result', () => {
  const { events } = lifecycle();
  const f = firstPredictions(events);
  assert.equal(events.filter((e) => e.e === 'prediction').length, 2);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].platform, f[0].line, f[0].close.line, f[0].settlement.actual], ['DraftKings', 225.5, 230.5, 231]);
  // Earliest wins regardless of order in the file; an app recorded a day earlier is the first prediction.
  const early = { ...events.find((e) => e.platform === 'PrizePicks'), t: '2026-12-18T00:00:00.000Z' };
  const g = firstPredictions([...events.filter((e) => e.platform !== 'PrizePicks' || e.e !== 'prediction'), early]);
  assert.deepEqual([g.length, g[0].platform], [1, 'PrizePicks']);
  // Four apps and a book: still one.
  const five = [events[1], ...['Underdog', 'Sleeper', 'ParlayPlay', 'PrizePicks'].map((p, i) => ({ ...events[2], id: `pr_x${i}`, platform: p }))];
  assert.equal(firstPredictions(five).length, 1);
});

test('unknown participation settles void "unknown", never a zero and never a did-not-play', () => {
  // W has a game log but no line in G2, and G2 has no readable roster.
  const h = history();
  h.groups.all.players.push({ id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', g: [[0, 1, 1, ...h.groups.all.stats.map(() => 1)]] });
  const h2 = hydrateHistory({ league: 'nfl', games: h.games, groups: { all: { stats: h.groups.all.stats, players: h.groups.all.players.map(({ id, n, t, p, g }) => ({ id, n, t, p, g })) } } }, 'nfl');
  const row = bookRow({ player: { id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', group: 'all' }, marketKey: 'rec', line: 2.5 });
  const events = planEvents({ state: buildState([]), leagues: { nfl: { h: h2, rows: [row] } }, lineHist: emptyHist(), now: T0 });
  const later = planEvents({ state: buildState(events), leagues: { nfl: { h: h2, rows: [] } }, lineHist: emptyHist(), now: S + 4 * H });
  const st = later.find((e) => e.e === 'settlement');
  assert.deepEqual([st.status, st.actual, st.basis], ['void', null, 'unknown']);
  assert.equal(countEvents(later).gradedPredictions, 0);
});

// ---------------------------------------------------------------------------
// Health report (known answers on a fixture archive)
// ---------------------------------------------------------------------------
test('archive health: every figure of the internal report from a fixture archive', async () => {
  const { first, revised, closed, corrected } = lifecycle();
  const dir = await tmp();
  await appendSegment(dir, first, at('2026-12-08T12:00:00Z')); // older than 7 days at report time
  await appendSegment(dir, revised, at('2026-12-19T22:00:00Z'));
  await appendSegment(dir, closed, at('2026-12-20T22:00:00Z'));
  await appendSegment(dir, corrected, at('2026-12-21T22:00:00Z'));
  const index = await readIndex(dir);
  index.credits = { '2026-12': { days: { '2026-12-19': 12, '2026-12-20': 20, '2026-12-21': 0 }, remaining: 388, remainingAt: '2026-12-20T14:00:00.000Z' }, '2026-11': { days: { '2026-11-30': 99 }, remaining: 1 } };
  const integrity = await verifyArchive(dir);
  const manifest = await readManifest(dir, '2026-12');
  const now = at('2026-12-22T00:00:00Z');
  const h = healthOf(index, integrity, { now, recent: manifest });
  assert.equal(h.uniqueProps, 1); // one event-market...
  assert.equal(h.predictions, 2); // ...offered on two platforms
  assert.equal(h.revisions, 1);
  assert.equal(h.marketSnapshots, 3); // DraftKings: first, 24 h, close
  assert.deepEqual(h.snapshotMarks.first, { filled: 1, missing: 1, missingPct: 50 });
  assert.deepEqual(h.snapshotMarks.h24, { filled: 1, missing: 1, missingPct: 50 });
  assert.deepEqual(h.snapshotMarks.m5, { filled: 0, missing: 2, missingPct: 100 });
  assert.deepEqual(h.snapshotMarks.close, { filled: 1, missing: 1, missingPct: 50 });
  assert.equal(h.snapshotMissingPct, 78.6); // 11 of 14 marks
  assert.deepEqual([h.settledEventMarkets, h.gradedPredictions, h.corrections], [1, 2, 1]);
  assert.deepEqual(h.participation.line, { n: 1, pct: 100 });
  assert.deepEqual([h.participation.zero.n, h.participation.dnp.n, h.participation.unknown.n, h.participation.missing.n], [0, 0, 0, 0]);
  assert.equal(h.lastWrite, '2026-12-21T22:00:00.000Z');
  assert.deepEqual(h.integrity, { ok: true, errors: 0, checkedSegments: 4, months: ['2026-12'] });
  assert.deepEqual([h.segments, h.records], [4, 3 + 1 + 3 + 1]);
  assert.equal(h.bytes, manifest.reduce((s, e) => s + e.bytes, 0));
  const week = manifest.slice(1).reduce((s, e) => s + e.bytes, 0); // the 8 Dec segment is outside the last 7 days
  assert.deepEqual(h.growth, { last7DaysBytes: week, perMonthBytes: Math.round((week * 30) / 7), basis: '3 segments written in the last 7 days' });
  assert.deepEqual(h.oddsApi, { month: '2026-12', spent: 32, remaining: 388, remainingAt: '2026-12-20T14:00:00.000Z' });
  const md = healthMarkdown(h);
  for (const line of ['Unique props recorded (event-markets): **1**', 'Market snapshots recorded: **3** (78.6% of marks missing)', 'Graded predictions: **2**', 'Last successful archive write: 2026-12-21T22:00:00.000Z', 'Integrity (manifests + hash chain): **ok**', 'Estimated growth:', 'Odds API credits 2026-12: 32 spent by this pipeline; remaining 388', '| h24 | 1 | 1 | 50 |', '| line | 1 | 100 |']) assert.ok(md.includes(line), line);
  // A damaged archive says so.
  await rm(join(dir, 'archive', '2026-12', '000002.jsonl.gz'));
  const bad = healthOf(index, await verifyArchive(dir), { now, recent: manifest });
  assert.equal(bad.integrity.ok, false);
  assert.match(healthMarkdown(bad), /Integrity \(manifests \+ hash chain\): \*\*FAILED \(1 problem\(s\)\)\*\*/);
  // An empty archive reports zeros and unknowns, not errors.
  const empty = healthOf(await readIndex(await tmp()), null, { now });
  assert.deepEqual([empty.uniqueProps, empty.marketSnapshots, empty.snapshotMissingPct, empty.lastWrite, empty.integrity, empty.oddsApi.remaining], [0, 0, null, null, null, null]);
});

// ---------------------------------------------------------------------------
// A whole run
// ---------------------------------------------------------------------------
const offered = (rows, h = history()) => ({ nfl: { h, rows, srcAt: null } });

test('first write: an initial record, the health report and the registry; the log line gives counts only', async () => {
  const dir = await tmp(), data = await tmp('data-');
  const cfg = archiveConfig({ ARCHIVE_DIR: dir }, ROOT);
  const logs = [];
  const r = await runArchive(cfg, { dataDir: data, lineHist: emptyHist(), now: T0, log: (m) => logs.push(m), budget: { day: '2026-12-19', spent: 8, remaining: 492, remainingAt: T0 } });
  assert.deepEqual([r.status, r.records, r.integrity, r.seq], ['written', 1, 'ok', 1]);
  assert.deepEqual(logs, ['archive: written, 1 records, integrity ok']); // exactly what the public run may show
  assert.deepEqual((await readEvents(dir, ['2026-12'])).map((e) => e.e), ['init']);
  assert.match(await readFile(join(dir, 'HEALTH.md'), 'utf8'), /Last successful archive write: 2026-12-19T12:00:00\.000Z/);
  const registry = JSON.parse(await readFile(join(dir, 'registry.json'), 'utf8'));
  assert.deepEqual(registry.models.map((m) => m.id), ['raw', 'pub', 'p20', 'p40']);
  assert.ok(registry.models.every((m) => m.forwardFrom === '2026-12-19' && m.minSample === 1000 && /log loss/.test(m.primaryMetric)));
  assert.deepEqual((await readIndex(dir)).credits['2026-12'].days, { '2026-12-19': 8 });
  // The next run with nothing to add writes nothing.
  const again = await runArchive(cfg, { dataDir: data, lineHist: emptyHist(), now: T0 + 600000, log: (m) => logs.push(m), budget: { day: '2026-12-19', spent: 8, remaining: 492, remainingAt: T0 } });
  assert.deepEqual([again.status, again.records], ['unchanged', 0]);
  assert.equal(logs[1], 'archive: nothing new to record');
  // Real offers: recorded, and never in the log.
  const run = await runArchive(cfg, { dataDir: data, lineHist: lineHist(), now: T0 + 1200000, log: (m) => logs.push(m), offered: offered([bookRow(), appRow()]) });
  assert.deepEqual([run.status, run.records], ['written', 2]);
  assert.ok(!logs.join('\n').includes('Quarter Back') && !logs.join('\n').includes('225.5'));
  assert.deepEqual(DEFAULT_REGISTRY(T0).baseline, 'mkt');
  // A registry the owner has edited is never overwritten.
  await writeFile(join(dir, 'registry.json'), '{"schema":1,"models":[]}');
  await runArchive(cfg, { dataDir: data, lineHist: lineHist(), now: S - 20 * H, offered: offered([bookRow({ line: 230.5 })]) });
  assert.equal(await readFile(join(dir, 'registry.json'), 'utf8'), '{"schema":1,"models":[]}');
});

test('a damaged archive stops the run before anything is added to it', async () => {
  const dir = await tmp(), data = await tmp('data-');
  const cfg = archiveConfig({ ARCHIVE_DIR: dir }, ROOT);
  await runArchive(cfg, { dataDir: data, lineHist: lineHist(), now: T0, offered: offered([bookRow()]) });
  const seg = join(dir, 'archive', '2026-12', '000001.jsonl.gz');
  await writeFile(seg, (await readFile(seg)).subarray(0, 20));
  await assert.rejects(runArchive(cfg, { dataDir: data, lineHist: lineHist(), now: T0 + H, offered: offered([bookRow({ line: 240.5 })]) }), /archive integrity check failed \(1 problem\(s\)\); nothing was written/);
  assert.deepEqual((await readdir(join(dir, 'archive', '2026-12'))).sort(), ['000001.jsonl.gz', 'manifest.jsonl']);
});

test('fail closed: when the archive write fails the public data folder is put back exactly; when it is off nothing changes', async () => {
  const out = await tmp('out-');
  await writeFile(join(out, 'track.json'), '{"plays":["old"]}');
  await writeFile(join(out, 'nfl-live.json'), '{"board":"old"}');
  const cfg = archiveConfig({ ARCHIVE_DIR: await tmp() }, ROOT);
  const guard = await beginPublish(cfg, out);
  // The run now writes its new board and ledger, with a recommendation that is not archived yet...
  await writeFile(join(out, 'track.json'), '{"plays":["old","NEW PICK"]}');
  await writeFile(join(out, 'nfl-live.json'), '{"board":"new"}');
  await writeFile(join(out, 'linehist.json'), '{}');
  // ...and the archive write fails.
  const r = await finishPublish(guard, async () => { throw new Error('git push failed: remote rejected'); }, cfg);
  assert.deepEqual([r.failed, r.result, r.message], [true, null, 'git push failed: remote rejected']);
  assert.equal(await readFile(join(out, 'track.json'), 'utf8'), '{"plays":["old"]}'); // the new pick was not recorded...
  assert.equal(await readFile(join(out, 'nfl-live.json'), 'utf8'), '{"board":"old"}'); // ...and not published
  assert.deepEqual((await readdir(out)).sort(), ['nfl-live.json', 'track.json']);
  // The next run succeeds: its files stay.
  const g2 = await beginPublish(cfg, out);
  await writeFile(join(out, 'track.json'), '{"plays":["old","NEW PICK"]}');
  const ok = await finishPublish(g2, async () => ({ status: 'written', records: 3 }), cfg);
  assert.deepEqual([ok.failed, ok.result.records], [false, 3]);
  assert.equal(await readFile(join(out, 'track.json'), 'utf8'), '{"plays":["old","NEW PICK"]}');
  // Archive not configured: no copy is taken and the run behaves as it always did.
  const off = await beginPublish(archiveConfig({}, ROOT), out);
  assert.equal(off.snap, null);
  const res = await finishPublish(off, async () => ({ status: 'off' }));
  assert.deepEqual([res.failed, res.result.status], [false, 'off']);
  // End to end with the real writer: an unusable archive folder makes the run fail closed.
  const cfgBad = { mode: 'invalid', why: 'the archive working directory is inside the public project; refusing to use it' };
  const g3 = await beginPublish(cfgBad, out);
  await writeFile(join(out, 'track.json'), '{"plays":["old","NEW PICK","ANOTHER"]}');
  const bad = await finishPublish(g3, () => runArchive(cfgBad, { dataDir: out, lineHist: emptyHist() }), cfgBad);
  assert.equal(bad.failed, true);
  assert.equal(await readFile(join(out, 'track.json'), 'utf8'), '{"plays":["old","NEW PICK"]}');
});

test('the token never appears in anything that could be shown', () => {
  const cfg = { token: 'github_pat_SECRETSECRETSECRET' };
  const basic = Buffer.from(`x-access-token:${cfg.token}`).toString('base64');
  const noisy = `fatal: unable to access 'https://x-access-token:${cfg.token}@github.com/o/r.git/': 403\nAUTHORIZATION: basic ${basic}\nhttp.extraheader=Authorization: Bearer ${cfg.token}`;
  const clean = scrub(noisy, cfg);
  assert.ok(!clean.includes(cfg.token) && !clean.includes(basic));
  assert.match(clean, /https:\/\/\*\*\*@github\.com/);
  assert.ok(!scrub('https://user:hunter2@example.com/x', null).includes('hunter2'));
});

// ---------------------------------------------------------------------------
// git: the private repository, its backup branch, recovery
// ---------------------------------------------------------------------------
test('git: normal commits (never a force push), a backup branch that follows main, month tags, recovery from the backup', { skip: !hasGit && 'git is not installed' }, async () => {
  const base = await tmp('git-');
  const bare = join(base, 'archive.git'), data = join(base, 'data');
  await mkdir(data);
  git(base, 'init', '--quiet', '--bare', '--initial-branch', 'main', bare);
  const cfg = archiveConfig({ ARCHIVE_REMOTE: bare, ARCHIVE_DIR: join(base, 'work') }, ROOT);
  assert.equal(cfg.mode, 'git');
  const logs = [];
  const run = (now, rows, h) => runArchive(cfg, { dataDir: data, lineHist: lineHist(), now, log: (m) => logs.push(m), offered: offered(rows, h) });
  const head = (ref) => git(bare, 'rev-parse', ref).trim();
  const count = (ref) => Number(git(bare, 'rev-list', '--count', ref).trim());
  const checkout = async () => { const d = join(base, `co-${Math.random().toString(36).slice(2)}`); git(base, 'clone', '--quiet', '--branch', 'main', bare, d); return d; };

  // First write.
  const r1 = await run(T0, [bookRow(), appRow()]);
  assert.deepEqual([r1.status, r1.records, r1.backup.backup], ['written', 3, true]);
  assert.equal(logs[0], 'archive: written, 3 records, integrity ok');
  assert.equal(head('main'), head('backup'));
  assert.deepEqual(git(bare, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n'), ['HEALTH.md', 'README.md', 'archive/2026-12/000001.jsonl.gz', 'archive/2026-12/manifest.jsonl', 'index.json', 'registry.json']);
  // Later writes are new commits on top: history only grows.
  const h1 = head('main');
  const r2 = await run(S - 20 * H, [bookRow({ line: 230.5 }), appRow()]);
  const r3 = await run(S + 4 * H, []);
  assert.deepEqual([r2.records, r3.records], [1, 3]);
  assert.equal(count('main'), 3);
  assert.equal(git(bare, 'merge-base', '--is-ancestor', h1, 'main'), ''); // the first commit is still an ancestor: nothing was rewritten
  assert.equal(head('main'), head('backup'));
  assert.equal((await verifyArchive(await checkout())).ok, true);
  assert.equal((await run(S + 5 * H, [])).status, 'unchanged');
  assert.equal(count('main'), 3);

  // RECOVERY TEST: a bad commit lands on main (a segment cut short). The backup branch still has the good state.
  const good = head('backup');
  const bad = await checkout();
  const seg = join(bad, 'archive', '2026-12', '000002.jsonl.gz');
  await writeFile(seg, (await readFile(seg)).subarray(0, 10));
  git(bad, 'commit', '--quiet', '-am', 'damage');
  git(bad, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.equal((await verifyArchive(bad)).ok, false);
  assert.equal(head('backup'), good); // untouched by the bad commit
  const r4 = await run(S + 30 * H, [], history(231)); // the next run: restores, then records the stat correction
  assert.deepEqual([r4.status, r4.restored, r4.records], ['written', true, 1]);
  assert.match(logs.at(-1), /integrity ok \(main was restored from the backup branch first\)/);
  const fixed = await checkout();
  const v = await verifyArchive(fixed);
  assert.deepEqual([v.ok, v.segments], [true, 4]);
  assert.deepEqual((await readEvents(fixed, ['2026-12'])).map((e) => e.e), ['init', 'prediction', 'prediction', 'revision', 'close', 'close', 'settlement', 'correction']);
  assert.equal(count('main'), 5); // good, good, good, damage, repair: the damage stays visible in history
  assert.equal(head('main'), head('backup'));

  // A new month: the finished month gets a dated tag; the chain continues across the month.
  const jan = at('2027-01-02T12:00:00Z');
  const r5 = await runArchive(cfg, { dataDir: data, lineHist: emptyHist(), now: jan, offered: offered([bookRow({ lineRec: { gid: 'G3', start: '2027-01-03T18:00:00Z', books: [{ b: 'DraftKings', o: -110, u: -110 }] }, game: { id: 'G3', date: '2027-01-03T18:00:00Z' } })], history(231)) });
  assert.deepEqual([r5.records, r5.backup.tagged], [1, true]);
  assert.match(git(bare, 'tag', '--list').trim(), /^month-2026-12$/);
  assert.equal((await verifyArchive(await checkout())).ok, true);

  // Main AND backup damaged: the run refuses to write, and says so (the caller then fails closed).
  const worse = await checkout();
  await rm(join(worse, 'archive', '2026-12', '000001.jsonl.gz'));
  git(worse, 'commit', '--quiet', '-am', 'damage both');
  git(worse, 'push', '--quiet', 'origin', 'HEAD:main', 'HEAD:backup');
  const before = head('main');
  await assert.rejects(runArchive(cfg, { dataDir: data, lineHist: emptyHist(), now: jan + H, offered: offered([]) }), /archive integrity check failed/);
  assert.equal(head('main'), before);
});

test('git: an unreachable repository or a refused push is a failure (never a silent skip), and the token is not in the message', { skip: !hasGit && 'git is not installed' }, async () => {
  const base = await tmp('git-');
  const token = 'github_pat_DONOTPRINT1234567890';
  const cfg = { mode: 'git', dir: join(base, 'work'), repo: 'o/r', token, remote: join(base, 'does-not-exist.git') };
  let message = null;
  try { await runArchive(cfg, { dataDir: base, lineHist: emptyHist(), now: T0, offered: offered([bookRow()]) }); } catch (err) { message = `${err.message}\n${err.stderr || ''}`; }
  assert.match(message, /git ls-remote failed/);
  assert.ok(!message.includes(token) && !message.includes(Buffer.from(`x-access-token:${token}`).toString('base64')));
  // A remote that refuses pushes (read-only token, branch protection): the write throws after the local commit.
  const bare = join(base, 'ro.git');
  git(base, 'init', '--quiet', '--bare', '--initial-branch', 'main', bare);
  await writeFile(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "remote: refused" >&2\nexit 1\n', { mode: 0o755 });
  const ro = archiveConfig({ ARCHIVE_REMOTE: bare, ARCHIVE_DIR: join(base, 'work2') }, ROOT);
  await assert.rejects(runArchive(ro, { dataDir: base, lineHist: emptyHist(), now: T0, offered: offered([bookRow()]) }), /git (push|fetch) failed/);
  assert.equal(git(bare, 'for-each-ref').trim(), ''); // nothing reached the repository
});

// ---------------------------------------------------------------------------
// Separation: nothing from the archive in the publish folder, the caches, or the workflow's public outputs
// ---------------------------------------------------------------------------
async function walk(dir) {
  const out = [];
  let list = [];
  try { list = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) { const p = join(dir, e.name); if (e.isDirectory()) out.push(...(await walk(p))); else if (e.isFile()) out.push(p); }
  return out;
}

test('findResearch: archive files, lab output and shadow-model data are recognised by name or by content', () => {
  for (const name of ['data/archive/2026-12/000001.jsonl.gz', 'data/archive/2026-12/manifest.jsonl', 'archive/index.json', 'data/registry.json', 'HEALTH.md', 'data/lab-report.txt', 'lab/report.md', 'data/events.jsonl', 'data/index.json']) assert.ok(findResearch(name), name);
  assert.equal(findResearch('data/x.json', '{"shadow":{"raw":0.5}}'), 'shadow-model probabilities');
  assert.equal(findResearch('data/x.json', '{"e":"prediction","id":"pr_1"}'), 'research archive events');
  assert.equal(findResearch('notes.md', '# Research archive health (internal: do not publish)'), 'an internal research report');
  assert.equal(findResearch('out.txt', 'MODEL LAB (internal). Forward-tested'), 'an internal research report');
  // The public files are not mistaken for it.
  for (const name of ['data/track.json', 'data/linehist.json', 'data/nfl-live.json', 'data/meta.json', 'index.html', 'app.js', 'views/track.js', 'lib/data.js']) assert.equal(findResearch(name, '{"plays":[],"history":[[1,4.5,-110,-110]],"archive":{"status":"written","records":3}}'), null, name);
});

test('verify refuses to publish a site that holds archive, shadow-model or lab files', async () => {
  const site = await tmp('site-');
  await mkdir(join(site, 'data', 'archive', '2026-12'), { recursive: true });
  for (const f of ['index.html', 'app.js', 'app.css']) await writeFile(join(site, f), 'x');
  await writeFile(join(site, 'data', 'archive', '2026-12', '000001.jsonl.gz'), gzipSync('{}\n'));
  await writeFile(join(site, 'data', 'registry.json'), '{}');
  await writeFile(join(site, 'data', 'debug.json'), JSON.stringify({ rows: [{ shadow: { raw: 0.4, p20: 0.45 } }] }));
  await writeFile(join(site, 'lab-report.txt'), 'MODEL LAB (internal).');
  const r = await verifySite(site, { secrets: [], now: Date.now() });
  const refused = r.errors.filter((e) => /refusing to publish \(research data stays in the private archive\)/.test(e));
  assert.equal(refused.length, 4);
  for (const name of ['000001.jsonl.gz', 'registry.json', 'debug.json', 'lab-report.txt']) assert.ok(refused.some((e) => e.includes(name)), name);
});

test('the publish folder of this project holds no archive, shadow-model or lab file', async () => {
  const site = join(ROOT, 'site');
  const files = await walk(site);
  assert.ok(files.length > 3);
  const hits = [];
  for (const f of files) {
    const rel = relative(site, f);
    const text = /\.(json|js|html|css|txt|md|jsonl)$/.test(f) ? await readFile(f, 'utf8') : null;
    const hit = findResearch(rel, text);
    if (hit) hits.push(`${rel}: ${hit}`);
  }
  assert.deepEqual(hits, []);
  // Nor does the downloaded-games cache.
  const cached = (await walk(join(ROOT, '.cache'))).map((f) => relative(ROOT, f)).filter((rel) => /\.jsonl(\.gz)?$|(^|\/)(archive|lab)\//.test(rel) || /(registry\.json|HEALTH\.md)$/.test(rel));
  assert.deepEqual(cached, []);
});

test('workflow: the archive token is an environment secret used in one step; caches, artifacts and the Pages upload exclude the archive', async () => {
  const yml = await readFile(join(ROOT, '.github', 'workflows', 'update.yml'), 'utf8');
  assert.doesNotMatch(yml, /^\s*pull_request(_target)?:/m); // never triggered by a pull request (so never from a fork)
  assert.match(yml, /^\s{4}environment: archive$/m); // the secret is an ENVIRONMENT secret, gated by the environment's branch rule
  assert.equal(yml.split('secrets.ARCHIVE_TOKEN').length - 1, 1); // handed to exactly one step
  assert.equal(yml.split('vars.ARCHIVE_REPO').length - 1 >= 1, true);
  const step = yml.slice(yml.indexOf('- name: Fetch data'), yml.indexOf('- name: Second copy'));
  assert.match(step, /ARCHIVE_TOKEN: \$\{\{ steps\.ctx\.outputs\.on_default == 'true' && .*secrets\.ARCHIVE_TOKEN \|\| '' \}\}/); // default branch only
  assert.match(step, /ARCHIVE_DIR: \$\{\{ runner\.temp \}\}\/research-archive/); // outside the checkout
  assert.doesNotMatch(yml, /echo[^\n]*ARCHIVE_TOKEN/);
  assert.doesNotMatch(yml, /x-access-token:\$\{?ARCHIVE_TOKEN/);
  // Every `path:` list of every cache step: only the two public folders.
  const paths = [...yml.matchAll(/uses: actions\/cache\/(?:restore|save)@[^\n]*\n(?:[^\n]*\n)*?\s+path: \|\n((?:\s{12}\S[^\n]*\n)+)/g)].map((m) => m[1].trim().split(/\s+/));
  assert.equal(paths.length, 2);
  for (const list of paths) assert.deepEqual(list, ['.cache', 'site/data']);
  assert.doesNotMatch(yml, /path:[^\n]*(RUNNER_TEMP|runner\.temp)[^\n]*\n\s+key:/);
  // The second copy of the archive is an artifact ONLY in a private repository.
  const copy = yml.slice(yml.indexOf('- name: Second copy'), yml.indexOf('- name: Protect the track record'));
  assert.match(copy, /if: \$\{\{[^\n]*github\.event\.repository\.private == true/);
  assert.match(copy, /retention-days: 90/);
  // The Pages artifact is the site folder and nothing else.
  assert.match(yml, /uses: actions\/upload-pages-artifact@[^\n]*\n\s+with:\n\s+path: site\n/);
  // The owner's tools refuse to print research data inside a workflow run.
  for (const script of ['archive.mjs', 'lab.mjs']) assert.match(await readFile(join(ROOT, 'scripts', script), 'utf8'), /GITHUB_ACTIONS && !process\.env\.ARCHIVE_ALLOW_CI/);
});

// ---------------------------------------------------------------------------
// Track record recovery: revision, written-at, content hash
// ---------------------------------------------------------------------------
const sealed = (rev, plays, writtenAt = `2026-12-20T${String(rev).padStart(2, '0')}:00:00.000Z`) => { const t = { generatedAt: writtenAt, rev, writtenAt, hash: null, plays, entries: [], daily: {}, summary: { overall: {} } }; t.hash = ledgerSeal(t); return t; };
const P = (k, result = 'pending') => ({ key: k, result });

test('ledger seal: revision + write time + content; any change breaks it', () => {
  const t = sealed(4, [P('a'), P('b', 'win')]);
  assert.match(t.hash, /^[0-9a-f]{64}$/);
  assert.equal(ledgerIntegrity(t), 'ok');
  assert.equal(ledgerIntegrity({ ...t, plays: [P('a')] }), 'corrupt'); // cut short
  assert.equal(ledgerIntegrity({ ...t, plays: [P('a'), P('b', 'loss')] }), 'corrupt'); // a grade altered
  assert.equal(ledgerIntegrity({ ...t, rev: 9 }), 'corrupt'); // a revision number cannot be forged without the content
  assert.equal(ledgerIntegrity({ ...t, hash: 'f'.repeat(64) }), 'corrupt');
  assert.equal(ledgerIntegrity({ plays: [] }), 'legacy'); // written before seals existed
  assert.equal(ledgerIntegrity(null), 'none');
  assert.equal(ledgerIntegrity({ ...t, summary: { changed: true }, generatedAt: 'x' }), 'ok'); // derived fields are not sealed
});

test('recovery picks the highest VALID revision: corrupt newest copy, stale cache vs newer branch, hash mismatch, nothing at all', () => {
  const older = sealed(5, [P('a'), P('b')]), newer = sealed(7, [P('a'), P('b', 'win')]);
  // Stale cache, newer data branch (same number of picks: the totals rule alone could not tell them apart reliably).
  let best = pickLedger([{ from: 'actions cache', ledger: older }, { from: 'data branch', ledger: newer }]);
  assert.deepEqual([best.from, best.ledger.rev, best.integrity, best.rejected, best.warning], ['data branch', 7, 'ok', [], null]);
  // A higher revision wins even when an older copy still lists more rows (rows are folded away over time).
  const folded = sealed(8, [P('c')]);
  assert.equal(pickLedger([{ from: 'actions cache', ledger: sealed(6, [P('a'), P('b'), P('c')]) }, { from: 'data branch', ledger: folded }]).from, 'data branch');
  // The newest copy is corrupt (cut short on disk): it is set aside and the next best valid one is used.
  const cut = { ...sealed(9, [P('a'), P('b', 'win'), P('c')]), plays: [P('a')] };
  best = pickLedger([{ from: 'actions cache', ledger: cut }, { from: 'data branch', ledger: newer }, { from: 'published site', ledger: older }]);
  assert.deepEqual([best.from, best.ledger.rev], ['data branch', 7]);
  assert.deepEqual(best.rejected, [{ from: 'actions cache', reason: 'its seal does not match its content (cut short or altered)' }]);
  // Hash mismatch on a copy that claims a higher revision: the claim is ignored.
  const forged = { ...newer, rev: 99 };
  assert.equal(pickLedger([{ from: 'actions cache', ledger: forged }, { from: 'data branch', ledger: older }]).from, 'data branch');
  // Same revision twice: the totals rule decides (more graded wins).
  assert.equal(pickLedger([{ from: 'actions cache', ledger: sealed(7, [P('a'), P('b')]) }, { from: 'data branch', ledger: newer }]).from, 'data branch');
  // Files from before revisions existed fall back to the totals rule, and unsealed history is never outranked by a number.
  const legacyBig = { generatedAt: '2026-12-01T00:00:00Z', plays: [P('a'), P('b'), P('c'), P('d')], daily: {} };
  assert.equal(pickLedger([{ from: 'actions cache', ledger: older }, { from: 'data branch', ledger: legacyBig }]).from, 'data branch');
  // Every copy fails: the one with the most picks is used as a last resort, with a warning.
  best = pickLedger([{ from: 'actions cache', ledger: cut }, { from: 'data branch', ledger: forged }]);
  assert.equal(best.from, 'data branch');
  assert.match(best.warning, /every copy of the track record failed its integrity check/);
  // Missing everywhere.
  assert.equal(pickLedger([{ from: 'actions cache', ledger: null }, { from: 'data branch', ledger: null }, { from: 'published site', ledger: null }]), null);
  assert.equal(pickLedger([]), null);
});

test('state restore (the workflow step): the chosen copy lands in the data folder, with what was rejected and why', async () => {
  const run = async ({ cache, branch }) => {
    const base = await tmp('state-');
    const out = join(base, 'out'), br = join(base, 'branch'), backup = join(base, 'backup.json');
    await mkdir(out); await mkdir(br);
    if (cache !== undefined) await writeFile(join(out, 'track.json'), typeof cache === 'string' ? cache : JSON.stringify(cache));
    if (branch !== undefined) await writeFile(join(br, 'track.json'), JSON.stringify(branch));
    const env = { ...process.env, OUT_DIR: out, CACHE_DIR: join(base, 'cache') };
    delete env.GITHUB_ACTIONS; delete env.GITHUB_OUTPUT;
    const stdout = execFileSync(process.execPath, [join(ROOT, 'scripts', 'state.mjs'), 'restore', '--branch-dir', br, '--backup', backup], { env, encoding: 'utf8' });
    const read = async (p) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };
    return { stdout, track: await read(join(out, 'track.json')), backup: await read(backup) };
  };
  const older = sealed(5, [P('a'), P('b')]), newer = sealed(7, [P('a'), P('b', 'win')]);
  // Stale cache vs newer data branch.
  let r = await run({ cache: older, branch: newer });
  assert.equal(r.track.rev, 7);
  assert.equal(r.backup.rev, 7);
  assert.match(r.stdout, /track record restored from the data branch/);
  assert.match(r.stdout, /ledger_rev=7/);
  // Corrupt newest copy in the cache (seal broken).
  r = await run({ cache: { ...sealed(9, [P('a'), P('b'), P('c')]), plays: [P('a')] }, branch: newer });
  assert.equal(r.track.rev, 7);
  assert.match(r.stdout, /WARNING: The track record copy in the actions cache was not used: its seal does not match its content/);
  // A cache file cut off mid-write (not even JSON).
  r = await run({ cache: '{"rev":9,"plays":[{"key":"a"', branch: newer });
  assert.equal(r.track.rev, 7);
  // Newer cache, older branch: the cache copy stays.
  r = await run({ cache: newer, branch: older });
  assert.equal(r.track.rev, 7);
  assert.match(r.stdout, /ledger_source=actions-cache/);
  // Missing everywhere: a new ledger is started, nothing is invented.
  r = await run({});
  assert.equal(r.track, null);
  assert.match(r.stdout, /no track record anywhere: starting a new one/);
  assert.match(r.stdout, /ledger_total=0/);
});
