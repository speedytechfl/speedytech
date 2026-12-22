// deploy/update-data.sh and deploy/backup.sh, run for real (bash) inside a throwaway copy of the
// repository with a STAND-IN pipeline: nothing is downloaded and the working tree is never touched.
// The stand-in is reached through SSP_PIPELINE_CMD, which the script honours only together with
// SSP_TEST_MODE=1 (and refuses to run with otherwise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, cp, chmod, symlink, stat, utimes, copyFile } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerSeal, ledgerTotal } from '../scripts/lib/ledger.mjs';
import { ledgerRegression, metaProblem } from '../deploy/updater-lib.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The system's own copy of a tool first: a developer's PATH may put wrappers in front of them.
const which = (tool) => {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin', ...(process.env.PATH || '').split(delimiter)]) { if (dir && existsSync(join(dir, tool))) return join(dir, tool); }
  return null;
};
const NEEDED = ['bash', 'flock', 'timeout', 'curl', 'tar', 'sha256sum', 'cmp', 'find', 'df', 'awk', 'stat', 'date', 'mktemp'];
const missing = process.platform !== 'linux' ? ['a Linux machine'] : NEEDED.filter((t) => !which(t));
const skip = missing.length ? `needs ${missing.join(', ')}` : false;
const hasPhp = Boolean(which('php')) && spawnSync('php', ['-r', 'exit(extension_loaded("pdo_sqlite") ? 0 : 1);']).status === 0;
const BASE_PATH = [dirname(process.execPath), '/usr/bin', '/bin', '/usr/local/bin'].join(':');

// ---------------------------------------------------------------------------------------------
// A scratch repository and a stand-in pipeline
// ---------------------------------------------------------------------------------------------
const STUB = `#!${process.execPath}
// Stand-in for scripts/update.mjs: writes a small, valid data set into OUT_DIR. STUB_MODE picks a fault.
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { ledgerSeal } = await import(pathToFileURL(join(process.cwd(), 'scripts/lib/ledger.mjs')).href);
const out = process.env.OUT_DIR, mode = process.env.STUB_MODE || 'ok', side = process.env.STUB_DIR;
const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const write = (name, doc) => writeFileSync(join(out, name), typeof doc === 'string' ? doc : JSON.stringify(doc));
mkdirSync(out, { recursive: true });
appendFileSync(join(side, 'runs.log'), mode + ' ' + process.cwd() + '\\n');
if (mode === 'env') {
  const names = ['ODDS_API_KEY', 'ODDS_API_REGIONS', 'ODDS_API_RESERVE', 'ODDS_API_DAY_WEIGHTS', 'ODDS_API_PULL_HOUR_ET', 'ODDS_API_FORCE', 'LEAGUES', 'EVIL', 'ARCHIVE_TOKEN', 'ARCHIVE_REPO', 'GITHUB_ACTIONS', 'OUT_DIR', 'CACHE_DIR'];
  writeFileSync(join(side, 'env.json'), JSON.stringify(Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]))));
  console.log('the stand-in was given the key ' + process.env.ODDS_API_KEY);
}
if (mode === 'sleep') { writeFileSync(join(side, 'started'), '1'); await new Promise((r) => setTimeout(r, Number(process.env.STUB_SLEEP || 2) * 1000)); }
const now = new Date().toISOString();
const prev = read(join(out, 'track.json'));
const v = (read(join(out, 'meta.json'))?.v || 0) + 1;
if (mode === 'fail') { write('meta.json', { broken: true, v }); write('nfl.json', '{"cut short'); console.log('nfl: FAILED (previous files kept)'); process.exit(1); }
let plays = [...(prev?.plays || []), { key: 'run-' + v + '-' + process.pid, result: 'pending', start: now }];
let rev = (Number.isInteger(prev?.rev) ? prev.rev : 0) + 1;
if (mode === 'regress') plays = plays.slice(2);
if (mode === 'lowrev') { plays = prev.plays; rev = prev.rev - 1; }
const track = { generatedAt: now, schema: 1, rev, writtenAt: now, hash: null, summary: { overall: { plays: plays.length } }, entries: [], plays, daily: prev?.daily || {} };
track.hash = ledgerSeal(track);
const teams = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['T' + i, { id: i, name: 'Team ' + i }]));
write('meta.json', mode === 'badmeta' ? { generatedAt: now, v } : { generatedAt: now, v, leagues: { nfl: { ok: true, error: null, updatedAt: now, games: 1, propLines: 2, state: 'in-season' } } });
write('nfl.json', { league: 'nfl', v, games: [{ id: 'G1' }], groups: { all: { players: [{ id: 'P1', t: 'T1' }] } }, teams });
write('nfl-live.json', { league: 'nfl', v, generatedAt: now, slate: [], injuries: [], lines: { lines: [], dfs: [], note: mode === 'leak' ? 'api_key=' + process.env.ODDS_API_KEY : null } });
write('track.json', track);
write('linehist.json', { schema: 1, updatedAt: now, games: {} });
console.log('done: v' + v + ', ' + plays.length + ' plays');
`;

function ledger({ keys = ['a', 'b', 'c'], rev = 5, writtenAt = '2026-12-01T00:00:00.000Z', daily = {} } = {}) {
  const t = { generatedAt: writtenAt, schema: 1, rev, writtenAt, hash: null, summary: { overall: {} }, entries: [], plays: keys.map((key) => ({ key, result: 'pending', start: writtenAt })), daily };
  t.hash = ledgerSeal(t);
  return t;
}
async function writeSet(dir, track, extra = {}) {
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const teams = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`T${i}`, { id: i }]));
  const files = {
    'meta.json': { generatedAt: now, v: 0, leagues: { nfl: { ok: true, games: 1, propLines: 0 } } },
    'nfl.json': { league: 'nfl', games: [{ id: 'G0' }], groups: { all: { players: [{ id: 'P0', t: 'T0' }] } }, teams },
    'nfl-live.json': { league: 'nfl', generatedAt: now, slate: [], injuries: [], lines: { lines: [], dfs: [] } },
    'linehist.json': { schema: 1, updatedAt: now, games: {} },
    ...(track ? { 'track.json': track } : {}),
    ...extra,
  };
  for (const [name, doc] of Object.entries(files)) await writeFile(join(dir, name), JSON.stringify(doc));
}

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ssp-updater-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), side = join(dir, 'side');
  await mkdir(join(repo, 'site'), { recursive: true });
  await mkdir(side);
  await cp(join(ROOT, 'deploy'), join(repo, 'deploy'), { recursive: true });
  await cp(join(ROOT, 'scripts'), join(repo, 'scripts'), { recursive: true });
  await copyFile(join(ROOT, 'package.json'), join(repo, 'package.json'));
  for (const f of ['index.html', 'app.js', 'app.css']) await copyFile(join(ROOT, 'site', f), join(repo, 'site', f));
  const stub = join(dir, 'pipeline-stub.mjs');
  await writeFile(stub, STUB);
  await chmod(stub, 0o755);
  const priv = join(repo, 'private');
  const env = (extra = {}) => ({ PATH: BASE_PATH, HOME: dir, SSP_TEST_MODE: '1', SSP_PIPELINE_CMD: stub, STUB_DIR: side, SSP_CODELOAD_BASE: `file://${join(dir, 'nowhere')}`, ...extra });
  const run = (extra = {}, opts = {}) => {
    const r = spawnSync('bash', [opts.script || join(repo, 'deploy', 'update-data.sh')], { cwd: opts.cwd || repo, env: opts.rawEnv || env(extra), encoding: 'utf8', timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.split('\n').filter(Boolean) };
  };
  const json = (...p) => JSON.parse(readFileSync(join(...p), 'utf8'));
  const log = () => { try { return readFileSync(join(priv, 'logs', 'update.log'), 'utf8'); } catch { return ''; } };
  const runs = () => { try { return readFileSync(join(side, 'runs.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { dir, repo, side, stub, priv, env, run, json, log, runs };
}
/** Every file of a folder with its content hash: two snapshots are equal when nothing changed. */
function snapshot(dir) {
  const out = {};
  for (const n of readdirSync(dir).sort()) out[n] = createHash('sha1').update(readFileSync(join(dir, n))).digest('hex');
  return out;
}
const keysOf = (t) => t.plays.map((p) => p.key);
const tarball = (file, cwd, entry) => { const r = spawnSync('tar', ['-czf', file, '-C', cwd, entry]); assert.equal(r.status, 0, String(r.stderr)); };

// ---------------------------------------------------------------------------------------------
// The helper's rules (pure functions)
// ---------------------------------------------------------------------------------------------
test('ledger rules: lost picks, a lower revision and a broken seal all count as going backwards', () => {
  const a = ledger({ keys: ['a', 'b', 'c'], rev: 5 });
  assert.equal(ledgerRegression(a, ledger({ keys: ['a', 'b', 'c', 'd'], rev: 6 })), null);
  assert.equal(ledgerRegression(a, a), null);
  assert.equal(ledgerRegression(null, a), null, 'nothing served yet');
  assert.match(ledgerRegression(a, ledger({ keys: ['a', 'b'], rev: 6 })), /holds 2 picks, the previous one held 3/);
  assert.match(ledgerRegression(a, ledger({ keys: ['a', 'b', 'x'], rev: 6 })), /ungraded pick\(s\) disappeared/);
  assert.match(ledgerRegression(a, ledger({ keys: ['a', 'b', 'c'], rev: 4 })), /revision 4, the previous one was revision 5/);
  assert.match(ledgerRegression(a, { plays: a.plays }), /no revision/);
  assert.match(ledgerRegression(a, { ...ledger({ keys: ['a', 'b', 'c', 'd'], rev: 6 }), rev: 7 }), /integrity seal/);
  assert.match(ledgerRegression(a, null), /missing or unreadable/);
  // Folded history counts: rows may leave the list when they move into the daily counters.
  const folded = ledger({ keys: ['c'], rev: 6, daily: { '2026-12-01': { nfl: { all: [1, 1, 0, 0] } } } });
  const graded = { ...a, plays: [{ key: 'a', result: 'win' }, { key: 'b', result: 'loss' }, { key: 'c', result: 'pending' }] };
  assert.equal(ledgerTotal(folded), 3);
  assert.equal(ledgerRegression(graded, folded), null);
});

test('meta.json must parse and name the leagues', () => {
  assert.equal(metaProblem({ generatedAt: '2026-12-22T00:00:00Z', leagues: { nfl: { ok: true } } }), null);
  assert.match(metaProblem(null), /missing/);
  assert.match(metaProblem({ generatedAt: '2026-12-22T00:00:00Z' }), /does not name the leagues/);
  assert.match(metaProblem({ generatedAt: '2026-12-22T00:00:00Z', leagues: {} }), /does not name the leagues/);
  assert.match(metaProblem({ leagues: { nfl: {} } }), /no build time/);
});

// ---------------------------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------------------------
test('first run: seeds from private/data before site/data, continues that ledger, removes site/data', { skip }, async (t) => {
  const s = await sandbox(t);
  // Equal standing (same revision, picks and time): the order decides, private/data first.
  await writeSet(join(s.priv, 'data'), ledger({ keys: ['private-1', 'private-2', 'private-3'] }));
  await writeSet(join(s.repo, 'site', 'data'), ledger({ keys: ['site-1', 'site-2', 'site-3'] }));
  const r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.lines.length, 1, 'one summary line');
  assert.match(r.out, /update-data ok in \d+s: published 5 files \(\d changed\): nfl 1 games, 2 lines; track record 4 picks, revision 6, \+1 picks/);
  assert.match(r.out, /track record seeded from private\/data/);
  const served = s.json(s.priv, 'data', 'track.json');
  assert.deepEqual(keysOf(served).slice(0, 3), ['private-1', 'private-2', 'private-3']);
  assert.equal(served.rev, 6);
  assert.match(s.log(), /SEED: private\/build seeded from private\/data: 3 picks/);
  assert.match(s.log(), /site\/data: 3 picks \(0 graded\), revision 5, integrity ok/);
  assert.equal(existsSync(join(s.repo, 'site', 'data')), false, 'the public copy is gone');
  assert.deepEqual(snapshot(join(s.priv, 'data')), snapshot(join(s.priv, 'build')), 'the served set is the build, byte for byte, and nothing else');
  assert.equal((await stat(join(s.priv, 'build'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(s.priv, 'data', 'track.json'))).mode & 0o077, 0, 'files are for the site user only');
});

test('first run: site/data is used when private/data has no ledger, and a copy with more history wins', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.repo, 'site', 'data'), ledger({ keys: ['site-1', 'site-2'] }));
  // Node printing warnings of its own (as it does behind a proxy) must not confuse the script.
  await writeFile(join(s.dir, 'noise.cjs'), 'process.stderr.write("(node:1) Warning: something experimental\\n");');
  let r = s.run({ NODE_OPTIONS: `--require=${join(s.dir, 'noise.cjs')}` });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /seeded from site\/data/);
  assert.deepEqual(keysOf(s.json(s.priv, 'data', 'track.json')).slice(0, 2), ['site-1', 'site-2']);

  const s2 = await sandbox(t);
  await writeSet(join(s2.priv, 'data'), ledger({ keys: ['old-1'], rev: 3 }));
  await writeSet(join(s2.repo, 'site', 'data'), ledger({ keys: ['old-1', 'new-2', 'new-3'], rev: 9 }), { 'extra.json': { only: 'in site/data' } });
  r = s2.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /seeded from site\/data/);
  assert.equal(s2.json(s2.priv, 'data', 'track.json').rev, 10);
  assert.deepEqual(keysOf(s2.json(s2.priv, 'data', 'track.json')).slice(0, 3), ['old-1', 'new-2', 'new-3']);
});

test('first run with nothing local: the public data and live branches are downloaded once and merged', { skip }, async (t) => {
  const s = await sandbox(t);
  const base = join(s.dir, 'codeload'), at = join(base, 'speedytechfl', 'speedytech', 'tar.gz', 'refs', 'heads');
  await mkdir(at, { recursive: true });
  // live branch: the whole board under data/, with an older ledger. data branch: the newest ledger at its top.
  await writeSet(join(s.dir, 'pack-live', 'speedytech-live', 'data'), ledger({ keys: ['p1', 'p2'], rev: 7 }), { 'nba.json': { from: 'live' } });
  tarball(join(at, 'live'), join(s.dir, 'pack-live'), 'speedytech-live');
  await mkdir(join(s.dir, 'pack-data', 'speedytech-data', 'oddsapi'), { recursive: true });
  await writeFile(join(s.dir, 'pack-data', 'speedytech-data', 'track.json'), JSON.stringify(ledger({ keys: ['p1', 'p2', 'p3'], rev: 8 })));
  await writeFile(join(s.dir, 'pack-data', 'speedytech-data', 'oddsapi', 'nfl.json'), JSON.stringify({ savedAt: 5, spent: 3 }));
  tarball(join(at, 'data'), join(s.dir, 'pack-data'), 'speedytech-data');

  const r = s.run({ SSP_CODELOAD_BASE: `file://${base}` });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /track record seeded from GitHub \(public branches: data live\)/);
  const served = s.json(s.priv, 'data', 'track.json');
  assert.deepEqual(keysOf(served).slice(0, 3), ['p1', 'p2', 'p3'], 'the data branch ledger (more history) was continued');
  assert.equal(served.rev, 9);
  assert.deepEqual(s.json(s.priv, 'build', 'nba.json'), { from: 'live' }, 'board files came from the live branch');
  assert.deepEqual(s.json(s.priv, 'pipeline-cache', 'oddsapi', 'nfl.json'), { savedAt: 5, spent: 3 }, 'the Odds API budget came along');
  // The second run downloads nothing: the seed is only for a build folder without a ledger.
  await rm(base, { recursive: true });
  const again = s.run({ SSP_CODELOAD_BASE: `file://${base}` });
  assert.equal(again.code, 0, again.out + again.err);
  assert.doesNotMatch(again.out, /seeded/);
});

test('first run with no ledger anywhere: refuses to start from zero unless told to', { skip }, async (t) => {
  const s = await sandbox(t);
  let r = s.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /update-data FAILED in \d+s: no track record to continue from/);
  assert.deepEqual(s.runs(), [], 'the pipeline did not run');
  assert.equal(existsSync(join(s.priv, 'data')), false);
  r = s.run({ SSP_ALLOW_NEW_LEDGER: '1' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /NEW track record started/);
  assert.equal(s.json(s.priv, 'data', 'track.json').rev, 1);
});

// ---------------------------------------------------------------------------------------------
// Locking, failures, the ledger guard
// ---------------------------------------------------------------------------------------------
test('lock: a second copy started during a run exits at once, silently, and changes nothing', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const first = spawn('bash', [join(s.repo, 'deploy', 'update-data.sh')], { cwd: s.repo, env: s.env({ STUB_MODE: 'sleep', STUB_SLEEP: '2' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  first.stdout.on('data', (d) => { out += d; });
  const done = new Promise((res) => first.on('close', res));
  for (let i = 0; i < 200 && !existsSync(join(s.side, 'started')); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(existsSync(join(s.side, 'started')), 'the first run reached the pipeline');
  const t0 = Date.now();
  const second = s.run();
  assert.equal(second.code, 0);
  assert.equal(second.out, '', 'quiet');
  assert.equal(second.err, '');
  assert.ok(Date.now() - t0 < 1500, 'did not wait for the lock');
  assert.equal(await done, 0, out);
  assert.match(out, /update-data ok/);
  assert.equal(s.runs().length, 1, 'the pipeline ran once');
  assert.match(s.log(), /another update is still running; this one stops here/);
});

test('a failed pipeline, a timeout and a failed check all keep the old data and exit non-zero', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  assert.equal(s.run().code, 0);
  const before = snapshot(join(s.priv, 'data'));

  let r = s.run({ STUB_MODE: 'fail' });
  assert.equal(r.code, 1);
  assert.equal(r.lines.length, 1);
  assert.match(r.out, /update-data FAILED in \d+s: the pipeline failed \(exit 1\); the served data is unchanged \(last output: nfl: FAILED/);
  assert.deepEqual(snapshot(join(s.priv, 'data')), before);

  r = s.run({ STUB_MODE: 'sleep', STUB_SLEEP: '20', SSP_UPDATE_TIMEOUT: '1' });
  assert.equal(r.code, 1);
  assert.match(r.out, /the pipeline hit the time limit \(1\) and was stopped/);
  assert.deepEqual(snapshot(join(s.priv, 'data')), before);

  r = s.run({ STUB_MODE: 'badmeta' });
  assert.equal(r.code, 1);
  assert.match(r.out, /the check before publishing failed: data\/meta\.json is missing or unreadable/);
  assert.deepEqual(snapshot(join(s.priv, 'data')), before);

  // A key that reached a data file stops the publish (scripts/verify.mjs), and is not printed.
  await writeFile(join(s.priv, 'env'), 'ODDS_API_KEY=k3yk3yk3yk3y9911\n');
  r = s.run({ STUB_MODE: 'leak' });
  assert.equal(r.code, 1);
  assert.match(r.out, /the check before publishing failed: data\/nfl-live\.json contains a secret value: refusing to publish/);
  assert.deepEqual(snapshot(join(s.priv, 'data')), before);
  assert.equal(s.log().includes('k3yk3yk3yk3y9911'), false);
  await rm(join(s.priv, 'env'));

  for (const left of ['data.next', 'data.prev']) assert.equal(existsSync(join(s.priv, left)), false, `${left} left behind`);
  assert.deepEqual((await readdir(s.priv)).filter((n) => n.startsWith('.run.')), [], 'no work folder left behind');
  // And the next good run publishes again.
  r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.notDeepEqual(snapshot(join(s.priv, 'data')), before);
});

test('ledger guard: a run that loses picks or lowers the revision is not published and is undone', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  assert.equal(s.run().code, 0);
  const before = snapshot(join(s.priv, 'data'));
  const good = readFileSync(join(s.priv, 'build', 'track.json'), 'utf8');

  for (const [mode, why] of [['regress', /holds 3 picks, the previous one held 4/], ['lowrev', /revision 5, the previous one was revision 6/]]) {
    const r = s.run({ STUB_MODE: mode });
    assert.equal(r.code, 1, mode);
    assert.equal(r.lines.length, 1);
    assert.match(r.out, /update-data FAILED in \d+s: TRACK RECORD WENT BACKWARDS: /);
    assert.match(r.out, why);
    assert.deepEqual(snapshot(join(s.priv, 'data')), before, `${mode}: the served set is the old one`);
    assert.equal(readFileSync(join(s.priv, 'build', 'track.json'), 'utf8'), good, `${mode}: the previous ledger is back in private/build`);
  }
  assert.match(s.log(), /TRACK RECORD PROTECTED: .* The previous track record was put back in private\/build; nothing is published from this run\./);
  const r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(s.json(s.priv, 'data', 'track.json').rev, 7);
  assert.equal(s.json(s.priv, 'data', 'track.json').plays.length, 5);
});

test('ledger guard: the served copy is never replaced by one with less history', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  assert.equal(s.run().code, 0);
  // Someone puts a ledger with more history into private/data (deploy/fetch-data.sh, a restore):
  // the next run continues from it instead of publishing over it, and keeps the copy it leaves.
  const ahead = ledger({ keys: ['a', 'b', 'c', 'x', 'y', 'z'], rev: 40, writtenAt: new Date().toISOString() });
  await writeFile(join(s.priv, 'data', 'track.json'), JSON.stringify(ahead));
  let r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /continued from the served track record/);
  let served = s.json(s.priv, 'data', 'track.json');
  assert.equal(served.rev, 41);
  assert.deepEqual(keysOf(served).slice(0, 6), ['a', 'b', 'c', 'x', 'y', 'z']);
  let kept = (await readdir(join(s.priv, 'backups'))).filter((n) => /^displaced-track-.*-build\.json$/.test(n));
  assert.equal(kept.length, 1, 'the build copy that was left is kept');

  // A copy from another line of history (lower revision, a pick the build never saw) does not
  // block publishing for ever: the build copy stays in charge and the other one is kept aside.
  const other = ledger({ keys: ['a', 'b', 'c', 'elsewhere'], rev: 12 });
  await writeFile(join(s.priv, 'data', 'track.json'), JSON.stringify(other));
  r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /private\/data held a different track record \(kept in backups\)/);
  assert.match(r.out, /private\/data had been replaced by another script/);
  served = s.json(s.priv, 'data', 'track.json');
  assert.equal(served.rev, 42);
  assert.equal(keysOf(served).includes('elsewhere'), false);
  kept = (await readdir(join(s.priv, 'backups'))).filter((n) => /^displaced-track-.*-served\.json$/.test(n));
  assert.equal(kept.length, 1);
  assert.deepEqual(keysOf(s.json(s.priv, 'backups', kept[0])), ['a', 'b', 'c', 'elsewhere']);
});

// ---------------------------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------------------------
test('publish: the whole set is swapped in, stale files go, markers and the filtered cache are handled', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  assert.equal(s.run().code, 0);
  // A file the pipeline no longer writes, and the marker deploy/fetch-data.sh left behind.
  await writeFile(join(s.priv, 'data', 'retired.json'), '{"old":true}');
  await writeFile(join(s.priv, 'data', '.live-sha'), 'c08c690ab760ea38be1a7a5334f95c5d3ddbf17e\n');
  const cache = join(s.priv, 'cache');
  await mkdir(cache);
  for (const n of ['nfl-live.free.0123456789abcdef01234567.json', 'linehist.free.aaaa.json', 'nfl-live.free.bbbb.json.1a2b3c.tmp', 'nfl-live.lock']) await writeFile(join(cache, n), '{}');
  const old = new Date(Date.now() - 3600000);
  for (const n of await readdir(cache)) await utimes(join(cache, n), old, old);

  const r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  const names = (await readdir(join(s.priv, 'data'))).sort();
  assert.deepEqual(names, ['.live-sha', 'linehist.json', 'meta.json', 'nfl-live.json', 'nfl.json', 'track.json'], 'data files and the fetch-data.sh marker only');
  assert.equal(readFileSync(join(s.priv, 'data', '.live-sha'), 'utf8').trim(), 'c08c690ab760ea38be1a7a5334f95c5d3ddbf17e', 'fetch-data.sh still sees its marker');
  for (const n of names.filter((x) => x.endsWith('.json'))) assert.doesNotThrow(() => s.json(s.priv, 'data', n));
  for (const left of ['data.next', 'data.prev']) assert.equal(existsSync(join(s.priv, left)), false);
  assert.deepEqual((await readdir(cache)).sort(), ['nfl-live.lock'], 'filtered copies and stale temp files are gone, the lock file stays');
  assert.match(readFileSync(join(s.priv, '.last-publish'), 'utf8'), /^\d{4}-\d\d-\d\dT\S+Z [0-9a-f]{64}\n$/);
  assert.doesNotMatch(r.out, /replaced by another script/);
});

test('publish: a reader never sees a half-written file while runs follow each other', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  let stop = false, reads = 0, bad = 0, gone = 0;
  const seen = new Set();
  const reader = (async () => {
    while (!stop) {
      for (const n of ['meta.json', 'track.json', 'nfl.json']) {
        let text;
        try { text = await readFile(join(s.priv, 'data', n), 'utf8'); } catch { gone++; continue; } // the instant between the two renames
        reads++;
        try { const doc = JSON.parse(text); if (n === 'meta.json') seen.add(doc.v); } catch { bad++; }
      }
      await new Promise((r) => setImmediate(r));
    }
  })();
  const runOnce = () => new Promise((res) => {
    const p = spawn('bash', [join(s.repo, 'deploy', 'update-data.sh')], { cwd: s.repo, env: s.env(), stdio: 'ignore' });
    p.on('close', res);
  });
  for (let i = 0; i < 4; i++) assert.equal(await runOnce(), 0);
  stop = true;
  await reader;
  assert.ok(reads > 100, `the reader was busy (${reads} reads)`);
  assert.equal(bad, 0, 'every file read was complete JSON');
  assert.ok(gone <= 12, `the set was missing for at most an instant per swap (${gone} of ${reads + gone} reads)`);
  assert.ok(seen.size >= 3, 'the reader saw the versions change');
  assert.equal(s.json(s.priv, 'data', 'meta.json').v, 4);
});

test('publish: an interrupted swap (data.prev and no data) is repaired before anything else', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data.prev'), ledger({ keys: ['kept-1', 'kept-2'] }));
  const r = s.run({ STUB_MODE: 'fail' });
  assert.equal(r.code, 1);
  assert.equal(existsSync(join(s.priv, 'data.prev')), false);
  assert.deepEqual(keysOf(s.json(s.priv, 'data', 'track.json')), ['kept-1', 'kept-2'], 'the previous set is served again');
  assert.match(s.log(), /an interrupted swap\): the previous set was put back/);
});

test('site/data: removed after a good publish, kept with SSP_KEEP_SITE_DATA=1, kept when the run fails', { skip }, async (t) => {
  const s = await sandbox(t);
  const pub = join(s.repo, 'site', 'data');
  await writeSet(pub, ledger());
  await mkdir(join(s.repo, 'site', 'data.prev'));
  let r = s.run({ SSP_KEEP_SITE_DATA: '1' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(existsSync(join(pub, 'track.json')), 'kept with the switch');
  r = s.run({ STUB_MODE: 'fail' });
  assert.equal(r.code, 1);
  assert.ok(existsSync(join(pub, 'track.json')), 'kept when nothing was published');
  r = s.run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /removed site\/data/);
  assert.equal(existsSync(pub), false);
  assert.equal(existsSync(join(s.repo, 'site', 'data.prev')), false);
  assert.ok(existsSync(join(s.repo, 'site', 'index.html')), 'the pages are untouched');
});

// ---------------------------------------------------------------------------------------------
// Settings, logs, where it runs from
// ---------------------------------------------------------------------------------------------
test('private/env: known names only, values are never executed, the key never reaches a log', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  // Without the file, a key in the surrounding environment is NOT passed on.
  let r = s.run({ STUB_MODE: 'env', ODDS_API_KEY: 'ambientkey12345', ARCHIVE_TOKEN: 'ambienttoken', ARCHIVE_REPO: 'a/b', GITHUB_ACTIONS: 'true', ODDS_API_FORCE: '1' });
  assert.equal(r.code, 0, r.out + r.err);
  let got = s.json(s.side, 'env.json');
  assert.deepEqual([got.ODDS_API_KEY, got.ARCHIVE_TOKEN, got.ARCHIVE_REPO, got.GITHUB_ACTIONS, got.ODDS_API_FORCE], [null, null, null, null, null]);
  assert.equal(got.OUT_DIR, join(s.priv, 'build'));
  assert.equal(got.CACHE_DIR, join(s.priv, 'pipeline-cache'));

  const pwned = join(s.dir, 'pwned');
  await writeFile(join(s.priv, 'env'), [
    '# settings for the pipeline',
    '',
    'ODDS_API_KEY=abc123SECRETKEYxyz',
    'ODDS_API_REGIONS="us_dfs,us"\r',
    'EVIL=1',
    'ARCHIVE_TOKEN=ghp_notallowedhere',
    `ODDS_API_RESERVE=$(touch ${pwned})`,
    `ODDS_API_DAY_WEIGHTS=1;touch ${pwned}`,
    `ODDS_API_PULL_HOUR_ET=\`touch ${pwned}\``,
    'export LEAGUES=nfl',
    'ODDS_API_LOOKAHEAD_HOURS=18 24',
    `ODDS_API_MARKETS_NFL='a b'`,
    'this is not a setting',
  ].join('\n'));
  await chmod(join(s.priv, 'env'), 0o644);
  r = s.run({ STUB_MODE: 'env', SSP_REFRESH_APP_LINES: '1' });
  assert.equal(r.code, 0, r.out + r.err);
  got = s.json(s.side, 'env.json');
  assert.equal(got.ODDS_API_KEY, 'abc123SECRETKEYxyz');
  assert.equal(got.ODDS_API_REGIONS, 'us_dfs,us', 'one pair of quotes and a Windows line ending are tolerated');
  assert.equal(got.ODDS_API_FORCE, '1', 'the one-run refresh switch works when a key is set');
  for (const n of ['EVIL', 'ARCHIVE_TOKEN', 'ODDS_API_RESERVE', 'ODDS_API_DAY_WEIGHTS', 'ODDS_API_PULL_HOUR_ET', 'LEAGUES']) assert.equal(got[n], null, `${n} must not be passed on`);
  assert.equal(existsSync(pwned), false, 'nothing in the file was executed');
  assert.match(r.out, /private\/env: 9 line\(s\) ignored, see the log/);
  const log = s.log();
  assert.equal((r.out + r.err + log).includes('abc123SECRETKEYxyz'), false, 'the key is in no output');
  assert.match(log, /the stand-in was given the key \*\*\*/);
  assert.match(log, /private\/env line 5 ignored: EVIL is not a setting the pipeline reads/);
  assert.match(log, /private\/env line 6 ignored: ARCHIVE_TOKEN is not a setting the pipeline reads/);
  assert.match(log, /private\/env line 7 ignored: the value of ODDS_API_RESERVE has a character that is not allowed/);
  assert.match(log, /private\/env line 10 ignored: not of the form NAME=value/);
  assert.match(log, /private\/env: 2 setting\(s\) read \(ODDS_API_KEY ODDS_API_REGIONS\)/);
  assert.match(log, /WARNING: private\/env can be read by other users \(mode 644\)/);
  assert.equal(log.includes('ghp_notallowedhere'), false, 'a refused value is not logged either');
});

test('logs: update.log is rotated at the size limit and three old files are kept', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const logs = join(s.priv, 'logs');
  await mkdir(logs, { recursive: true });
  // Default limit: about 1 MB.
  await writeFile(join(logs, 'update.log'), `${'x'.repeat(99)}\n`.repeat(10486));
  await writeFile(join(logs, 'cron.log'), 'short\n');
  assert.equal(s.run().code, 0);
  assert.equal((await stat(join(logs, 'update.log.1'))).size, 1048600);
  assert.ok((await stat(join(logs, 'update.log'))).size < 20000);
  assert.equal(existsSync(join(logs, 'cron.log.1')), false, 'a small file is left alone');
  // A tiny limit: every run rotates; never more than .1 .2 .3.
  for (let i = 0; i < 5; i++) assert.equal(s.run({ SSP_LOG_MAX_BYTES: '200' }).code, 0);
  assert.deepEqual((await readdir(logs)).sort(), ['cron.log', 'update.log', 'update.log.1', 'update.log.2', 'update.log.3']);
  assert.match(readFileSync(join(logs, 'update.log'), 'utf8'), /== update-data ok in/);
  assert.match(readFileSync(join(logs, 'update.log.3'), 'utf8'), /== update-data ok in/);
});

test('runs from any working directory, and from a relative path', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  let r = s.run({}, { cwd: '/' });
  assert.equal(r.code, 0, r.out + r.err);
  r = s.run({}, { cwd: join(s.repo, 'site'), script: '../deploy/update-data.sh' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(s.json(s.priv, 'data', 'meta.json').v, 2);
  assert.deepEqual(s.runs(), [`ok ${s.repo}`, `ok ${s.repo}`], 'the pipeline always starts in the repository root');
  assert.equal(existsSync(join(s.repo, 'site', 'private')), false);
});

test('the private folder named by SSP_PRIVATE_DIR is used, and one inside the web root is refused', { skip }, async (t) => {
  const s = await sandbox(t);
  const elsewhere = join(s.dir, 'state');
  await writeSet(join(elsewhere, 'data'), ledger());
  let r = s.run({ SSP_PRIVATE_DIR: elsewhere });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(JSON.parse(readFileSync(join(elsewhere, 'data', 'track.json'), 'utf8')).rev, 6);
  assert.equal(existsSync(s.priv), false);
  r = s.run({ SSP_PRIVATE_DIR: 'site/private' });
  assert.equal(r.code, 2);
  assert.match(r.err, /must not be inside the web root/);
});

test('test hooks need SSP_TEST_MODE=1, and a web request can never start the script', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const { SSP_TEST_MODE: _drop, ...noTestMode } = s.env();
  let r = s.run({}, { rawEnv: noTestMode });
  assert.equal(r.code, 2);
  assert.match(r.err, /SSP_PIPELINE_CMD is a test hook and needs SSP_TEST_MODE=1; refusing to run/);
  for (const web of [{ GATEWAY_INTERFACE: 'CGI/1.1' }, { REQUEST_METHOD: 'GET' }, { REQUEST_URI: '/x' }]) {
    r = s.run(web);
    assert.equal(r.code, 2);
    assert.match(r.err, /does not run inside a web request/);
    r = s.run(web, { script: join(s.repo, 'deploy', 'backup.sh') });
    assert.equal(r.code, 2);
  }
  assert.deepEqual(s.runs(), [], 'the pipeline never started');
  assert.equal(existsSync(join(s.priv, 'build')), false);
  // The scripts live outside the web root (site/), and no PHP file starts a program.
  for (const f of readdirSync(join(ROOT, 'server')).filter((n) => n.endsWith('.php'))) {
    assert.doesNotMatch(readFileSync(join(ROOT, 'server', f), 'utf8'), /(?<![>\w])(?:shell_exec|proc_open|passthru|popen|system|exec)\s*\(/, `${f} starts no program`);
  }
});

// ---------------------------------------------------------------------------------------------
// Node: installed once, only after its checksum matches
// ---------------------------------------------------------------------------------------------
/** A PATH holding only the tools the script needs: no node (or a stand-in that is too old). */
async function toolPath(dir, { oldNode = false } = {}) {
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const tools = ['bash', 'sh', 'env', 'flock', 'timeout', 'curl', 'tar', 'gzip', 'sha256sum', 'cmp', 'find', 'df', 'awk', 'stat', 'date', 'mktemp', 'nice', 'cut', 'head', 'tail', 'grep', 'sort', 'cat', 'rm', 'mv', 'cp', 'mkdir', 'chmod', 'dirname', 'basename', 'uname', 'sleep', 'touch'];
  for (const tool of tools) { const at = which(tool); if (at) await symlink(at, join(bin, tool)); }
  if (oldNode) { await writeFile(join(bin, 'node'), '#!/bin/sh\necho v18.20.4\n'); await chmod(join(bin, 'node'), 0o755); }
  return bin;
}
/** A release folder shaped like nodejs.org/dist: v<ver>/SHASUMS256.txt and the tarball. Its "node" hands over to the real one. */
async function fakeDist(dir, ver, { lie = false } = {}) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64', name = `node-v${ver}-linux-${arch}`;
  const pack = join(dir, `pack-node-${ver}`);
  await mkdir(join(pack, name, 'bin'), { recursive: true });
  await mkdir(join(pack, name, 'lib'), { recursive: true });
  await writeFile(join(pack, name, 'bin', 'node'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${ver}; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  await chmod(join(pack, name, 'bin', 'node'), 0o755);
  await writeFile(join(pack, name, 'LICENSE'), 'license\n');
  await writeFile(join(pack, name, 'lib', 'not-needed.txt'), 'npm and headers are not unpacked\n');
  const out = join(dir, 'dist', `v${ver}`);
  await mkdir(out, { recursive: true });
  tarball(join(out, `${name}.tar.gz`), pack, name);
  const sum = createHash('sha256').update(readFileSync(join(out, `${name}.tar.gz`))).digest('hex');
  await writeFile(join(out, 'SHASUMS256.txt'), `${'0'.repeat(64)}  node-v${ver}.pkg\n${lie ? 'f'.repeat(64) : sum}  ${name}.tar.gz\n`);
  return { base: `file://${join(dir, 'dist')}`, sum };
}

test('node: downloaded once into private/node after its SHA-256 matches; a system node older than 22 is not used', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const bin = await toolPath(s.dir, { oldNode: true });
  const { base, sum } = await fakeDist(s.dir, '22.99.0');
  const env = { PATH: bin, SSP_NODE_VERSION: '22.99.0', SSP_NODE_DIST_BASE: base };
  let r = s.run(env);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /installed Node v22\.99\.0/);
  assert.match(s.log(), /node: the system node \(.*, v18\.20\.4\) is older than 22/);
  assert.match(s.log(), new RegExp(`node: SHA-256 verified \\(${sum}\\)`));
  assert.match(s.log(), /node: private\/node v22\.99\.0 \(installed now, checksum verified\)/);
  assert.deepEqual((await readdir(join(s.priv, 'node'))).sort(), ['LICENSE', 'bin'], 'only the program was unpacked');
  assert.deepEqual((await readdir(s.priv)).filter((n) => n.startsWith('.node-install') || n === 'node.old'), []);
  // The next run uses it and downloads nothing (the release folder is gone).
  await rm(join(s.dir, 'dist'), { recursive: true });
  r = s.run(env);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /installed Node/);
  assert.match(s.log(), /node: private\/node v22\.99\.0\n/);
});

test('node: a download that does not match its checksum is deleted, nothing is installed and nothing runs', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const before = snapshot(join(s.priv, 'data'));
  const bin = await toolPath(s.dir);
  const bad = await fakeDist(s.dir, '22.99.1', { lie: true });
  let r = s.run({ PATH: bin, SSP_NODE_VERSION: '22.99.1', SSP_NODE_DIST_BASE: bad.base });
  assert.equal(r.code, 1);
  assert.match(r.out, /update-data FAILED in \d+s: the downloaded node-v22\.99\.1-linux-\w+\.tar\.gz does not match its SHA-256 .* it was deleted and Node was not installed/);
  // The pinned release must also match the checksum written in the script itself.
  const pinned = readFileSync(join(ROOT, 'deploy', 'update-data.sh'), 'utf8').match(/^NODE_PIN="(22\.\d+\.\d+)"$/m)[1];
  const forged = await fakeDist(s.dir, pinned);
  r = s.run({ PATH: bin, SSP_NODE_DIST_BASE: forged.base });
  assert.equal(r.code, 1);
  assert.match(r.out, /checksum list does not match the checksum pinned in deploy\/update-data\.sh; Node was not installed/);
  // Not a Node 22 release, or a release folder that is not there.
  r = s.run({ PATH: bin, SSP_NODE_VERSION: '24.1.0', SSP_NODE_DIST_BASE: bad.base });
  assert.match(r.out, /SSP_NODE_VERSION must be a Node 22 release/);
  r = s.run({ PATH: bin, SSP_NODE_VERSION: '22.50.0', SSP_NODE_DIST_BASE: bad.base });
  assert.match(r.out, /could not download the Node 22\.50\.0 checksum list/);

  assert.equal(existsSync(join(s.priv, 'node')), false, 'no half-installed Node');
  assert.deepEqual((await readdir(s.priv)).filter((n) => n.startsWith('.node-install') || n.startsWith('.run.')), []);
  assert.deepEqual(s.runs(), [], 'the pipeline never started');
  assert.deepEqual(snapshot(join(s.priv, 'data')), before);
});

// ---------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------
test('backup.sh: nothing to back up yet is not an error', { skip }, async (t) => {
  const s = await sandbox(t);
  const r = s.run({}, { script: join(s.repo, 'deploy', 'backup.sh'), cwd: '/' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /backup: nothing to back up yet/);
  assert.equal(existsSync(join(s.priv, 'backups')), false);
});

test('backup.sh: a consistent copy of the live WAL database, dated ledger copies, newest 14 kept', { skip: skip || (!hasPhp && 'needs php with pdo_sqlite') }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'build'), ledger({ keys: ['b1', 'b2'] }));
  await writeSet(join(s.priv, 'data'), ledger({ keys: ['d1'] }));
  const db = join(s.priv, 'ssp.sqlite');
  // A live database: WAL mode, a connection that stays open with rows not yet checkpointed.
  const holder = spawn('php', ['-r', `
    $db = new PDO("sqlite:" . $argv[1]); $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->query("PRAGMA journal_mode = WAL")->fetchColumn(); $db->exec("PRAGMA wal_autocheckpoint = 0");
    $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)"); $db->exec("PRAGMA user_version = 1");
    for ($i = 0; $i < 500; $i++) { $db->exec("INSERT INTO users (email) VALUES ('u$i@example.test')"); }
    echo "ready\\n"; fgets(STDIN);`, db], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise((res) => holder.stdout.once('data', res));
  assert.ok((await stat(`${db}-wal`)).size > 0, 'rows are still in the write-ahead log');

  const backups = join(s.priv, 'backups');
  await mkdir(backups);
  for (let d = 1; d <= 16; d++) {
    const day = String(d).padStart(2, '0');
    for (const n of [`ssp-202611${day}-080000.sqlite`, `track-202611${day}-080000.json`, `linehist-202611${day}-080000.json`, `displaced-track-202611${day}-080000-build.json`]) await writeFile(join(backups, n), 'old');
  }
  await writeFile(join(backups, 'notes.txt'), 'not a backup: left alone');

  const r = s.run({}, { script: join(s.repo, 'deploy', 'backup.sh'), cwd: '/' });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /backup: ssp-\d{8}-\d{6}\.sqlite \(\d+ bytes, 1 tables, integrity ok\)/);
  assert.match(r.out, /backup: track-\d{8}-\d{6}\.json \(\d+ bytes, from build\/track\.json\)/);
  assert.match(r.out, /backup: linehist-\d{8}-\d{6}\.json/);
  holder.stdin.end();

  const names = await readdir(backups);
  const of = (re) => names.filter((n) => re.test(n)).sort();
  for (const re of [/^ssp-.*\.sqlite$/, /^track-.*\.json$/, /^linehist-.*\.json$/]) {
    const list = of(re);
    assert.equal(list.length, 14, `${re}: 14 kept`);
    assert.match(list[0], /-20261104-/, 'the three oldest went');
    assert.doesNotMatch(list[13], /-202611\d\d-080000/, 'the new one is there');
  }
  assert.equal(of(/^displaced-track-/).length, 14);
  assert.ok(names.includes('notes.txt'));
  assert.deepEqual(names.filter((n) => n.startsWith('.tmp-') || /-(wal|shm)$/.test(n)), [], 'no temporary files left');
  assert.equal((await stat(backups)).mode & 0o777, 0o700);
  const copy = join(backups, of(/^ssp-.*\.sqlite$/)[13]);
  assert.equal((await stat(copy)).mode & 0o077, 0);
  const check = spawnSync('php', ['-r', '$db = new PDO("sqlite:" . $argv[1]); echo implode(",", [$db->query("SELECT count(*) FROM users")->fetchColumn(), $db->query("PRAGMA user_version")->fetchColumn(), $db->query("PRAGMA journal_mode")->fetchColumn(), $db->query("PRAGMA integrity_check")->fetchColumn()]);', copy], { encoding: 'utf8' });
  assert.equal(check.stdout, '500,1,wal,ok', 'every row, the schema version and the journal mode came along');
  assert.deepEqual(keysOf(s.json(backups, of(/^track-.*\.json$/)[13])), ['b1', 'b2'], 'the ledger of private/build, the source of truth');

  // A ledger that does not parse is reported and never pushes a good backup out.
  await writeFile(join(s.priv, 'build', 'track.json'), '{"plays": [cut short');
  const bad = s.run({}, { script: join(s.repo, 'deploy', 'backup.sh') });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /backup: FAILED for track: build\/track\.json is not readable JSON; older backups are untouched/);
  assert.equal((await readdir(backups)).filter((n) => /^track-/.test(n)).length, 14);
});

test('daily backup: once a day, on the first good run after 08:00 UTC', { skip }, async (t) => {
  const s = await sandbox(t);
  await writeSet(join(s.priv, 'data'), ledger());
  const at = (iso) => String(Date.parse(iso) / 1000);
  const count = () => (existsSync(join(s.priv, 'backups')) ? readdirSync(join(s.priv, 'backups')).filter((n) => /^track-/.test(n)).length : 0);
  let r = s.run({ SSP_TEST_NOW: at('2026-12-22T07:59:00Z') });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(count(), 0, 'not before 08:00 UTC');
  r = s.run({ SSP_TEST_NOW: at('2026-12-22T08:03:00Z'), STUB_MODE: 'fail' });
  assert.equal(count(), 0, 'not after a failed run');
  r = s.run({ SSP_TEST_NOW: at('2026-12-22T08:13:00Z') });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /daily backup made/);
  assert.equal(count(), 1);
  assert.equal(readFileSync(join(s.priv, '.backup-day'), 'utf8').trim(), '2026-12-22');
  assert.match(s.log(), /\| backup: track-\d{8}-\d{6}\.json/);
  r = s.run({ SSP_TEST_NOW: at('2026-12-22T23:53:00Z') });
  assert.doesNotMatch(r.out, /daily backup/);
  assert.equal(count(), 1, 'once per day');
  r = s.run({ SSP_TEST_NOW: at('2026-12-23T03:03:00Z') });
  assert.equal(count(), 1, 'the next day, but before 08:00');
  await new Promise((res) => setTimeout(res, 1100)); // backup names carry the second
  r = s.run({ SSP_TEST_NOW: at('2026-12-23T08:03:00Z') });
  assert.match(r.out, /daily backup made/);
  assert.equal(count(), 2);
});
