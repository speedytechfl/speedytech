#!/usr/bin/env node
// Owner's tools for the PRIVATE research archive. Run them on your own computer against a
// checkout of the private repository; never in the public workflow (their output is research data).
//
//   npm run archive:verify -- --dir <checkout>   integrity of manifests, files and the hash chain
//   npm run archive:health -- --dir <checkout>   the internal health report (also writes HEALTH.md there)
//
// --dir defaults to ARCHIVE_DIR. Exit code 1 when the integrity check fails.
import { writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyArchive, readIndex, readManifest, listMonths, healthOf, healthMarkdown, archiveConfig } from './lib/archive.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(`--${name}`); return i > 0 && args[i + 1] ? args[i + 1] : null; };

async function main() {
  const dir = resolve(opt('dir') || process.env.ARCHIVE_DIR || '');
  if (!opt('dir') && !process.env.ARCHIVE_DIR) { console.error('Give the archive checkout: --dir <folder> (or set ARCHIVE_DIR).'); process.exit(2); }
  if (archiveConfig({ ARCHIVE_DIR: dir }, ROOT).mode === 'invalid') { console.error('That folder is inside the public project. The archive must live outside it.'); process.exit(2); }
  if (process.env.GITHUB_ACTIONS && !process.env.ARCHIVE_ALLOW_CI) { console.error('Refusing to print archive reports inside a workflow run (logs of a public repository are public).'); process.exit(2); }
  const v = await verifyArchive(dir);
  if (cmd === 'verify') {
    for (const e of v.errors) console.log(`PROBLEM: ${e}`);
    console.log(`archive integrity: ${v.ok ? 'ok' : 'FAILED'} - ${v.segments} segments, ${v.records} records, ${(v.bytes / 1024).toFixed(1)} KB in ${v.months.length} month(s)`);
    process.exit(v.ok ? 0 : 1);
  }
  if (cmd === 'health') {
    const months = await listMonths(dir);
    const recent = [];
    for (const m of months.slice(-2)) recent.push(...(await readManifest(dir, m)));
    const md = healthMarkdown(healthOf(await readIndex(dir), v, { recent }));
    await writeFile(join(dir, 'HEALTH.md'), md);
    console.log(md);
    process.exit(v.ok ? 0 : 1);
  }
  console.error('usage: node scripts/archive.mjs verify|health --dir <archive checkout>');
  process.exit(2);
}
main().catch((err) => { console.error(err.message); process.exit(1); });
