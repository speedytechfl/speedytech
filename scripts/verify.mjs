#!/usr/bin/env node
// Last check before the site is published. If anything here fails the workflow stops and the
// site that is already online stays as it is. Reads files only; no network.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLeague, findSecret, findResearch, isLedger, MAX_FILE_BYTES, MAX_SITE_BYTES } from './lib/ledger.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = resolve(process.env.SITE_DIR || join(ROOT, 'site'));
const LEAGUES = ['nfl', 'nba', 'mlb'];
const read = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p))); else if (e.isFile()) out.push(p);
  }
  return out;
}

export async function verifySite(site = SITE, { secrets = [process.env.ODDS_API_KEY, process.env.ARCHIVE_TOKEN].filter(Boolean), now = Date.now() } = {}) {
  const errors = [], warnings = [];
  for (const f of ['index.html', 'app.js', 'app.css']) { try { if (!(await stat(join(site, f))).size) errors.push(`${f} is empty`); } catch { errors.push(`${f} is missing`); } }
  const data = join(site, 'data');
  const meta = await read(join(data, 'meta.json'));
  if (!meta || typeof meta.leagues !== 'object' || !meta.generatedAt) errors.push('data/meta.json is missing or unreadable');
  let good = 0;
  for (const lg of LEAGUES) {
    const m = meta?.leagues?.[lg];
    const problems = checkLeague(lg, await read(join(data, `${lg}.json`)), await read(join(data, `${lg}-live.json`)));
    if (!problems.length) { good++; if (m && m.ok === false) warnings.push(`${lg}: update failed (${m.error}); publishing its last good data`); continue; }
    // A league the page would offer (meta lists games for it) must have working files.
    if (m?.games) errors.push(...problems);
    else warnings.push(`${lg}: no data yet (${problems[0]})`);
  }
  if (!good) errors.push('no league has usable data');
  if (meta?.generatedAt && now - Date.parse(meta.generatedAt) > 2 * 3600000) warnings.push('data/meta.json is more than two hours old');
  const track = await read(join(data, 'track.json'));
  if (!isLedger(track) || !track.summary?.overall) errors.push('data/track.json is missing or unreadable');
  let total = 0;
  for (const f of await walk(site)) {
    const size = (await stat(f)).size;
    total += size;
    const rel = relative(site, f);
    if (size > MAX_FILE_BYTES) errors.push(`${rel} is ${(size / 1e6).toFixed(1)} MB (limit ${MAX_FILE_BYTES / 1048576} MB; GitHub refuses 100 MB)`);
    let text = null;
    if (/\.(json|js|html|css|txt|md|jsonl)$/.test(f)) {
      text = await readFile(f, 'utf8');
      const hit = findSecret(text, secrets);
      if (hit) errors.push(`${rel} contains ${hit}: refusing to publish`);
    }
    // The private research archive (every offered market, shadow models, lab reports) must never be published.
    const research = findResearch(rel, text);
    if (research) errors.push(`${rel} is ${research}: refusing to publish (research data stays in the private archive)`);
  }
  if (total > MAX_SITE_BYTES) errors.push(`site is ${(total / 1e6).toFixed(0)} MB (limit ${MAX_SITE_BYTES / 1048576} MB)`);
  return { errors, warnings, totalBytes: total, leagues: good };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await verifySite();
  const gh = Boolean(process.env.GITHUB_ACTIONS);
  for (const w of r.warnings) console.log(gh ? `::warning::${w}` : `warning: ${w}`);
  for (const e of r.errors) console.log(gh ? `::error::${e}` : `ERROR: ${e}`);
  console.log(`verify: ${r.leagues} league(s) ready, site is ${(r.totalBytes / 1e6).toFixed(1)} MB, ${r.errors.length} error(s), ${r.warnings.length} warning(s)`);
  if (r.errors.length) { console.log('Not publishing. The site that is already online is unchanged.'); process.exit(1); }
}
