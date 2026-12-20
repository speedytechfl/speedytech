#!/usr/bin/env node
// INTERNAL model lab report. Run on your own computer against a checkout of the PRIVATE
// research archive:
//
//   npm run lab -- --dir <archive checkout> [--reps 2000] [--seed 1] [--out <file outside this project>]
//
// It prints the report (promotion criteria first). It refuses to run inside a workflow of the
// public repository, and refuses to write its report inside this project: lab output is
// research data and must never reach site/, a public branch or a public log.
import { writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLab, labReport, labText } from './lib/lab.mjs';
import { archiveConfig } from './lib/archive.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : null; };

async function main() {
  if (process.env.GITHUB_ACTIONS && !process.env.ARCHIVE_ALLOW_CI) { console.error('Refusing to run the lab inside a workflow run (logs of a public repository are public).'); process.exit(2); }
  const dirArg = opt('dir') || process.env.ARCHIVE_DIR;
  if (!dirArg) { console.error('Give the archive checkout: npm run lab -- --dir <folder> (or set ARCHIVE_DIR).'); process.exit(2); }
  const inside = (p) => archiveConfig({ ARCHIVE_DIR: resolve(p) }, ROOT).mode === 'invalid';
  if (inside(dirArg)) { console.error('That folder is inside the public project. The archive must live outside it.'); process.exit(2); }
  const out = opt('out');
  if (out && inside(out)) { console.error('Refusing to write the lab report inside the public project.'); process.exit(2); }
  const { events, registry, months } = await loadLab(resolve(dirArg));
  const text = labText(labReport(events, registry, { reps: Number(opt('reps') || 1000), seed: Number(opt('seed') || 1) }));
  console.log(`Archive months read: ${months.join(', ') || 'none'}\n`);
  console.log(text);
  if (out) await writeFile(resolve(out), `${text}\n`);
}
main().catch((err) => { console.error(err.message); process.exit(1); });
