#!/usr/bin/env node
// File-only helpers for deploy/update-data.sh (no network, no secrets). The track-record rules
// are the ones the GitHub workflow used: the exported functions of scripts/lib/ledger.mjs, which
// scripts/state.mjs applies when it restores and guards the ledger between runs.
//
//   node deploy/updater-lib.mjs ledger <track.json>
//       One line about a ledger (picks, graded, revision, integrity). Exit 1 when it is not one.
//   node deploy/updater-lib.mjs pick <label>=<track.json> ...
//       Which copy to continue from (pickLedger: intact seal, highest revision, most history).
//       First line "<label> <integrity>" (or "none -"), then one line per copy. Exit 1 when no copy is usable.
//   node deploy/updater-lib.mjs check <before.json> <after.json>
//       Did the ledger go backwards? Exit 0 = fine, exit 3 = it did (the reason is printed).
//   node deploy/updater-lib.mjs prepublish <dir with the new *.json> <served track.json | -> [served dir]
//       The last look before the swap: every file parses, meta.json names the leagues, and the
//       ledger did not go backwards against the served one. Prints the run summary.
//       Exit 0 = publish, 3 = ledger went backwards, 4 = the set is not sound.
//   node deploy/updater-lib.mjs swap <data dir> <data.next dir> <data.prev dir>
//       The two renames of the swap, back to back in one process, undone if the second fails.
import { readFileSync, readdirSync, renameSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLedger, ledgerTotal, ledgerGraded, ledgerIntegrity, pickLedger, ledgerLoss } from '../scripts/lib/ledger.mjs';

const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

export const describeLedger = (t) => (isLedger(t)
  ? `${ledgerTotal(t)} picks (${ledgerGraded(t)} graded), revision ${Number.isInteger(t.rev) ? t.rev : 'none'}, integrity ${ledgerIntegrity(t)}`
  : 'no readable track record');

/**
 * Why `next` must not replace `prev`, or null when it may. History lost (fewer picks ever held,
 * or an ungraded pick gone: ledgerLoss), a lower revision, or a broken seal.
 */
export function ledgerRegression(prev, next) {
  if (!isLedger(next)) return 'the new track record is missing or unreadable';
  if (ledgerIntegrity(next) === 'corrupt') return 'the new track record fails its integrity seal (cut short or altered)';
  if (!isLedger(prev)) return null;
  const loss = ledgerLoss(prev, next);
  if (loss) return loss;
  if (Number.isInteger(prev.rev) && !Number.isInteger(next.rev)) return `the new track record has no revision, the previous one was revision ${prev.rev}`;
  if (Number.isInteger(prev.rev) && next.rev < prev.rev) return `the new track record is revision ${next.rev}, the previous one was revision ${prev.rev}`;
  return null;
}

/** meta.json must parse and name the leagues. Returns a problem, or null. */
export function metaProblem(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 'meta.json is missing or is not a JSON object';
  if (!meta.leagues || typeof meta.leagues !== 'object' || Array.isArray(meta.leagues) || !Object.keys(meta.leagues).length) return 'meta.json does not name the leagues';
  if (!Object.values(meta.leagues).every((v) => v && typeof v === 'object')) return 'meta.json has a league entry that is not an object';
  if (!Number.isFinite(Date.parse(meta.generatedAt || ''))) return 'meta.json has no build time';
  return null;
}

const short = (s, n = 80) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function leagueSummary(meta) {
  return Object.entries(meta.leagues).map(([k, v]) => (v.ok === false
    ? `${k} FAILED, still showing data from ${v.updatedAt || 'an earlier run'} (${short(v.error)})`
    : `${k} ${v.games ?? '?'} games, ${v.propLines ?? '?'} lines${v.state === 'offseason' ? ' (offseason)' : ''}`)).join('; ');
}

function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'ledger' && args.length === 1) {
    const t = read(args[0]);
    console.log(describeLedger(t));
    return isLedger(t) ? 0 : 1;
  }
  if (cmd === 'pick' && args.length) {
    const candidates = args.map((a) => { const i = a.indexOf('='); return { from: a.slice(0, i), ledger: read(a.slice(i + 1)) }; });
    const best = pickLedger(candidates);
    console.log(best ? `${best.from} ${best.integrity}` : 'none -');
    for (const c of candidates) console.log(`  ${c.from}: ${describeLedger(c.ledger)}`);
    for (const r of best?.rejected || []) console.log(`  not used: ${r.from}: ${r.reason}`);
    if (best?.warning) console.log(`  WARNING: ${best.warning}`);
    return best ? 0 : 1;
  }
  if (cmd === 'check' && args.length === 2) {
    const prev = read(args[0]), next = read(args[1]);
    const why = ledgerRegression(prev, next);
    console.log(why || `track record ok: ${describeLedger(next)}`);
    return why ? 3 : 0;
  }
  if (cmd === 'prepublish' && args.length >= 2) {
    const [dir, servedTrack, servedDir] = args;
    const names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    if (!names.length) { console.log('the build produced no data files'); return 4; }
    let changed = 0;
    for (const n of names) {
      let text;
      try { text = readFileSync(join(dir, n), 'utf8'); } catch { console.log(`${n} cannot be read`); return 4; }
      let doc;
      try { doc = JSON.parse(text); } catch { console.log(`${n} is not valid JSON`); return 4; }
      if (!doc || typeof doc !== 'object') { console.log(`${n} is not a JSON object`); return 4; }
      let old = null;
      if (servedDir) { try { old = readFileSync(join(servedDir, n), 'utf8'); } catch { /* new file */ } }
      if (old !== text) changed++;
    }
    const meta = read(join(dir, 'meta.json'));
    const bad = metaProblem(meta);
    if (bad) { console.log(bad); return 4; }
    const next = read(join(dir, 'track.json'));
    const prev = servedTrack && servedTrack !== '-' ? read(servedTrack) : null;
    const why = ledgerRegression(prev, next);
    if (why) { console.log(why); return 3; }
    const gain = isLedger(prev) ? `, ${ledgerTotal(next) - ledgerTotal(prev) >= 0 ? '+' : ''}${ledgerTotal(next) - ledgerTotal(prev)} picks` : ', first publish';
    console.log(`${names.length} files (${changed} changed): ${leagueSummary(meta)}; track record ${ledgerTotal(next)} picks, revision ${Number.isInteger(next.rev) ? next.rev : 'none'}${gain}`);
    return 0;
  }
  if (cmd === 'swap' && args.length === 3) {
    const [data, next, prev] = args;
    if (!existsSync(join(next, 'meta.json'))) { console.log('the new set has no meta.json'); return 1; }
    rmSync(prev, { recursive: true, force: true });
    const had = existsSync(data);
    if (had) renameSync(data, prev);
    try { renameSync(next, data); } catch (err) {
      if (had) renameSync(prev, data); // put the old set back: visitors keep what they had
      console.log(`could not move the new set into place (${err.code || err.message}); the previous set was put back`);
      return 1;
    }
    rmSync(prev, { recursive: true, force: true });
    return 0;
  }
  console.error('usage: node deploy/updater-lib.mjs ledger|pick|check|prepublish|swap ... (see the top of the file)');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.log(`updater-lib: ${err.message}`); process.exitCode = 1; }
}
