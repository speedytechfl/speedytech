#!/usr/bin/env node
// Used by the GitHub workflow to carry state from one run to the next. No network keys.
//
//   node scripts/state.mjs restore [--branch-dir DIR] [--site-url URL] [--backup FILE]
//     Before the update. Puts the best available copy of the track record in site/data
//     (actions cache copy, `data` branch copy, published site copy: most history wins),
//     fills in any site/data file the cache did not bring back from the published site,
//     restores The Odds API state, and writes a backup of the track record.
//
//   node scripts/state.mjs guard --backup FILE
//     After the update. If the new track record lost history, the backup is put back.
//
//   node scripts/state.mjs export --branch-dir DIR
//     Copies what must never be lost into DIR (to be pushed to the `data` branch) and prints
//     changed=true|false for the workflow.
import { mkdir, readFile, writeFile, copyFile, readdir, appendFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLedger, ledgerTotal, ledgerGraded, ledgerIntegrity, pickLedger, ledgerLoss, ledgerHash } from './lib/ledger.mjs';
import { mergeHist, FILE as HIST_FILE } from './lib/linehist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.env.OUT_DIR || join(ROOT, 'site', 'data'));
const CACHE = resolve(process.env.CACHE_DIR || join(ROOT, '.cache'));
const LEAGUES = ['nfl', 'nba', 'mlb'];
const DATA_FILES = ['meta.json', ...LEAGUES.flatMap((l) => [`${l}.json`, `${l}-live.json`])];

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(`--${name}`); return i > 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
const log = (...a) => console.log('state:', ...a);
const read = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };
const exists = async (path) => { try { await readFile(path); return true; } catch { return false; } };
const output = async (k, v) => { if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); log(`${k}=${v}`); };
const annotate = (level, msg) => console.log(process.env.GITHUB_ACTIONS ? `::${level}::${msg}` : `${level.toUpperCase()}: ${msg}`);

async function fetchText(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'cache-control': 'no-cache' } });
      if (res.status === 404) return null;
      if (res.ok) return await res.text();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return null;
}
const fetchJsonFrom = async (url) => { const t = await fetchText(url); if (t === null) return null; try { return { text: t, json: JSON.parse(t) }; } catch { return null; } };

async function restore() {
  const branchDir = opt('branch-dir'), siteUrl = (opt('site-url') || '').replace(/\/+$/, ''), backup = opt('backup');
  await mkdir(OUT, { recursive: true });

  // 1. Track record: the copy with the most history wins.
  const local = await read(join(OUT, 'track.json'));
  const branch = branchDir ? await read(join(branchDir, 'track.json')) : null;
  const candidates = [{ from: 'actions cache', ledger: local }, { from: 'data branch', ledger: branch }];
  // The published site is the last resort: only fetched when one of the others is missing.
  if (siteUrl && (!isLedger(local) || !isLedger(branch))) candidates.push({ from: 'published site', ledger: (await fetchJsonFrom(`${siteUrl}/data/track.json`))?.json || null });
  // A copy that exists but cannot be read (cut short on disk) counts as missing: look at the published site too.
  if (siteUrl && candidates.length === 2 && candidates.some((c) => ledgerIntegrity(c.ledger) === 'corrupt')) candidates.push({ from: 'published site', ledger: (await fetchJsonFrom(`${siteUrl}/data/track.json`))?.json || null });
  for (const c of candidates) log(`track record in ${c.from}: ${isLedger(c.ledger) ? `${ledgerTotal(c.ledger)} picks (${ledgerGraded(c.ledger)} graded), revision ${c.ledger.rev ?? 'none'}, integrity ${ledgerIntegrity(c.ledger)}` : 'none'}`);
  const best = pickLedger(candidates);
  for (const r of best?.rejected || []) annotate('warning', `The track record copy in the ${r.from} was not used: ${r.reason}.`);
  if (best?.warning) annotate('warning', best.warning);
  if (best) {
    if (best.ledger !== local) { await writeFile(join(OUT, 'track.json'), JSON.stringify(best.ledger)); log(`track record restored from the ${best.from}`); }
    if (backup) await writeFile(backup, JSON.stringify(best.ledger));
  } else {
    log('no track record anywhere: starting a new one');
    if (await exists(join(OUT, 'track.json'))) annotate('warning', 'site/data/track.json exists but is unreadable and no other copy was found.');
  }
  await output('ledger_total', best ? best.score[0] : 0);
  await output('ledger_rev', best?.ledger.rev ?? 0);
  await output('ledger_source', best ? best.from.replace(/ /g, '-') : 'none');

  // 2. Board files the cache did not bring back: take the last published copy, so a league
  //    whose source is down today still has its last good data.
  if (siteUrl) {
    for (const name of DATA_FILES) {
      if (await exists(join(OUT, name))) continue;
      const got = await fetchJsonFrom(`${siteUrl}/data/${name}`);
      if (got) { await writeFile(join(OUT, name), got.text); log(`${name} restored from the published site`); }
    }
  }

  // 2b. Line history (what each book hung and when it changed): every copy's observations are kept.
  {
    let hist = await read(join(OUT, HIST_FILE));
    const before = JSON.stringify(hist || null);
    if (branchDir) hist = mergeHist(hist, await read(join(branchDir, HIST_FILE)));
    if (siteUrl && !(hist && Object.keys(hist.games || {}).length)) hist = mergeHist(hist, (await fetchJsonFrom(`${siteUrl}/data/${HIST_FILE}`))?.json || null);
    if (hist && JSON.stringify(hist) !== before && Object.keys(hist.games || {}).length) { await writeFile(join(OUT, HIST_FILE), JSON.stringify(hist)); log(`line history restored or merged: ${Object.keys(hist.games).length} games`); }
  }

  // 3. The Odds API state (what was pulled and spent today): the newest copy wins.
  if (branchDir) {
    let names = [];
    try { names = (await readdir(join(branchDir, 'oddsapi'))).filter((n) => n.endsWith('.json')); } catch { /* none yet */ }
    for (const name of names) {
      const theirs = await read(join(branchDir, 'oddsapi', name));
      const mine = await read(join(CACHE, 'oddsapi', name));
      if (theirs && (!mine || (theirs.savedAt || 0) > (mine.savedAt || 0))) {
        await mkdir(join(CACHE, 'oddsapi'), { recursive: true });
        await copyFile(join(branchDir, 'oddsapi', name), join(CACHE, 'oddsapi', name));
        log(`oddsapi/${name} restored from the data branch`);
      }
    }
  }
}

async function guard() {
  const backup = opt('backup');
  const before = backup ? await read(backup) : null;
  const after = await read(join(OUT, 'track.json'));
  const loss = ledgerLoss(before, after);
  if (!loss) { log(`track record ok: ${ledgerTotal(after)} picks (${ledgerGraded(after)} graded)`); await output('ledger_ok', 'true'); return; }
  if (isLedger(before)) {
    await writeFile(join(OUT, 'track.json'), JSON.stringify(before));
    annotate('warning', `Track record protected: ${loss}. The previous track record was put back; nothing was lost, but picks from this run were not recorded.`);
    await output('ledger_ok', 'restored');
  } else {
    annotate('error', `Track record problem: ${loss}, and there is no backup to restore.`);
    await output('ledger_ok', 'false');
    process.exitCode = 1;
  }
}

async function exportState() {
  const branchDir = opt('branch-dir');
  if (!branchDir) throw new Error('export needs --branch-dir');
  const now = await read(join(OUT, 'track.json'));
  if (!isLedger(now)) { annotate('warning', 'No readable track record to save.'); await output('changed', 'false'); return; }
  const was = await read(join(branchDir, 'track.json'));
  let changed = ledgerHash(now) !== ledgerHash(was);
  if (isLedger(was) && ledgerTotal(now) < ledgerTotal(was)) { annotate('warning', 'The saved track record holds more picks than the new one: not overwriting it.'); await output('changed', 'false'); return; }
  await mkdir(join(branchDir, 'oddsapi'), { recursive: true });
  await writeFile(join(branchDir, 'track.json'), JSON.stringify(now));
  // Line history travels with it (already public on the site). Saved when the ledger is saved, or at most hourly on its own.
  try {
    const a = await readFile(join(OUT, HIST_FILE), 'utf8');
    let b = null; try { b = await readFile(join(branchDir, HIST_FILE), 'utf8'); } catch { /* new */ }
    const age = b ? Date.now() - (Date.parse(JSON.parse(b).updatedAt || '') || 0) : Infinity;
    if (a !== b && (changed || age > 3600000)) { await writeFile(join(branchDir, HIST_FILE), a); changed = true; }
  } catch { /* no line history yet */ }
  let names = [];
  try { names = (await readdir(join(CACHE, 'oddsapi'))).filter((n) => n.endsWith('.json')); } catch { /* no key, no state */ }
  for (const name of names) {
    const a = await readFile(join(CACHE, 'oddsapi', name), 'utf8');
    let b = null; try { b = await readFile(join(branchDir, 'oddsapi', name), 'utf8'); } catch { /* new */ }
    if (a !== b) { await writeFile(join(branchDir, 'oddsapi', name), a); changed = true; }
  }
  await writeFile(join(branchDir, 'README.md'), `# Saved state (written by the "Update data and publish" workflow)\n\nDo not edit or delete this branch. It holds the track record (every pick the board has made\nand how it was graded) and the day's Odds API usage, so that neither can be lost between runs.\nThis branch is rewritten in place and keeps no history.\n\nLast saved: ${new Date().toISOString()} — ${ledgerTotal(now)} picks, ${ledgerGraded(now)} graded.\n`);
  await output('changed', String(changed));
}

const run = { restore, guard, export: exportState }[cmd];
if (!run) { console.error('usage: node scripts/state.mjs restore|guard|export [options]'); process.exit(2); }
run().catch((err) => { console.error(err); process.exit(1); });
