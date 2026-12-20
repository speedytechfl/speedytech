#!/usr/bin/env node
// Records today's suggested plays and grades finished ones into site/data/track.json.
// Reads only the files already in site/data (and picks/); no network. Safe to run any time.
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTrack } from './lib/track.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.env.OUT_DIR || join(ROOT, 'site', 'data'));
const PICKS = resolve(process.env.PICKS_DIR || join(ROOT, 'picks'));

export async function main({ log = console.log } = {}) {
  const { out, recorded, graded, folded } = await runTrack({ dataDir: OUT, picksDir: PICKS, log });
  const s = out.summary.overall, a = s.all;
  log(`track: recorded ${Object.entries(recorded).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; ${graded} newly graded; ${folded} folded into daily counters; ${s.plays} rows (${s.pending} pending); accuracy ${a.accuracy === null ? '–' : `${Math.round(a.accuracy * 1000) / 10}%`} (${a.wins} of ${a.n}); ${out.entries.length} pick'em entries`);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
