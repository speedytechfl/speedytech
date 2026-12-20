// PRIVATE research archive: every offered player-market, frozen at first sight, with its
// revisions, market snapshots, closing line, settlement and corrections. Append-only.
//
// THIS IS NOT PART OF THE PUBLIC SITE. Nothing in here may be written under site/, to the
// public data branch, to an actions cache, to a log or to a step summary. The archive lives in
// a separate PRIVATE repository; this file only ever logs counts and a status word.
//
// Layout (in the archive working directory = a checkout of the private repository):
//   archive/YYYY-MM/NNNNNN.jsonl.gz   one gzip segment per run that had something to record.
//                                     A segment is written once and never rewritten.
//   archive/YYYY-MM/manifest.jsonl    one line per segment: seq, day, file, records, counts,
//                                     bytes, sha256 of the file, prev (the previous entry's
//                                     hash) and hash = sha256(prev|file|records|sha256).
//                                     The chain runs across months, so a removed, shortened or
//                                     altered segment (or manifest line) is detectable.
//   index.json                        running totals, the chain head, Odds API credits by day.
//   HEALTH.md                         the internal health report, rewritten each run.
//   registry.json                     registered experiments (see scripts/lab.mjs).
//
// Events (one JSON object per line; `e` is the type):
//   init        the first record of a new archive.
//   prediction  the frozen first record of one platform's line on one event-market: ids, line,
//               both prices, no-vig probability, source time, the public recommendation
//               (over / under / none), the inputs behind it, and the shadow-model probabilities.
//   revision    a meaningful pregame change (line, price, probability, injury status or
//               recommendation) to a prediction: the new values, never an edit of the original.
//   close       once the game has started: the closing line and the market snapshots nearest
//               to 24 h / 6 h / 90 min / 30 min / 5 min before the start, each with its ACTUAL
//               observation time or { missing: true }. Never interpolated.
//   settlement  the result of an event-market: actual value, status, participation basis.
//   correction  a later change to a settlement (stat correction): the old and the new values.
//
// Shadow models (probability of the OVER, from information available at record time only):
//   raw   season hit rate against the line       pub   the public estimate shown on the site
//   mkt   the market's no-vig probability        p20   record shrunk toward the market, prior 20
//   p40   the same with prior 40
// They are stored here and nowhere else.
import { mkdir, readFile, writeFile, readdir, rename, rm, stat, appendFile, cp, mkdtemp } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { bookRows, appRows, dfsApps } from '../../site/lib/data.js';
import * as M from '../../site/lib/markets.js';
import { readJson, etDate } from './http.mjs';
import { noVig } from './stats.mjs';
import { eventMarketId, offerId, predictionId, snapshotId } from './ids.mjs';
import { hydrateHistory, hydrateLive, actualValue, priceOf, MODEL_VERSION, MAX_LIVE_AGE_MS } from './track.mjs';
import { seriesFor, marksOf, MARKS } from './linehist.mjs';

export const ARCHIVE_SCHEMA = 1;
const GENESIS = '0'.repeat(64);
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);
const prevMonth = (m) => { const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
const SKIP_MARKETS = new Set(['recLong', 'rushLong']);
/** A probability change smaller than this is noise, not a revision. */
export const REVISION_PROB = 0.02;
/** A game with no final this long after its start is settled void (same rule as the public ledger). */
const MISSING_AFTER_MS = 7 * 86400000;
/** Settlements are re-checked for stat corrections this long after the start. */
const CORRECTION_MS = 10 * 86400000;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
/**
 * Where the archive goes, from the environment (names only; values are never logged):
 *   ARCHIVE_REPO   "owner/name" of the PRIVATE repository (a repository variable)
 *   ARCHIVE_TOKEN  a fine-grained token for that one repository, Contents read/write (an environment secret)
 *   ARCHIVE_DIR    optional working directory (the workflow passes a folder under RUNNER_TEMP)
 *   ARCHIVE_REMOTE optional git remote instead of github.com (tests and local mirrors)
 * mode: 'git' (clone, append, commit, push), 'dir' (ARCHIVE_DIR alone: a local folder, for
 * development), 'off'. The working directory may never be inside the public project.
 */
export function archiveConfig(env = process.env, root = null) {
  const repo = (env.ARCHIVE_REPO || '').trim(), token = (env.ARCHIVE_TOKEN || '').trim(), remote = (env.ARCHIVE_REMOTE || '').trim();
  let dir = (env.ARCHIVE_DIR || '').trim();
  let mode = 'off', why = 'research archive not configured';
  if (remote || (repo && token)) mode = 'git';
  else if (repo || token) why = `research archive not configured (${repo ? 'ARCHIVE_TOKEN' : 'ARCHIVE_REPO'} is not set)`;
  else if (dir && !env.GITHUB_ACTIONS) mode = 'dir'; // a folder alone is a development archive; a workflow needs the repository and the token
  if (mode === 'git' && repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { mode: 'off', why: 'research archive not configured (ARCHIVE_REPO is not "owner/name")' };
  if (mode === 'off') return { mode, why };
  if (!dir) dir = join(env.RUNNER_TEMP || tmpdir(), 'ssp-research-archive');
  dir = resolve(dir);
  if (root && insideOf(resolve(root), dir)) return { mode: 'invalid', why: 'the archive working directory is inside the public project; refusing to use it' };
  return { mode, dir, repo, token, remote: remote || `https://github.com/${repo}.git`, why: null };
}
const insideOf = (parent, child) => { const rel = relative(parent, child); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };

// ---------------------------------------------------------------------------
// Files: segments, manifest, index
// ---------------------------------------------------------------------------
const monthDir = (dir, month) => join(dir, 'archive', month);
const emptyIndex = () => ({ schema: ARCHIVE_SCHEMA, head: GENESIS, seq: 0, lastWrite: null, months: {}, credits: {} });
export const emptyCounts = () => ({ prediction: 0, revision: 0, close: 0, settlement: 0, correction: 0, init: 0, em: 0, gradedPredictions: 0, marks: {}, basis: {} });

export async function readIndex(dir) {
  const i = await readJson(join(dir, 'index.json'));
  return i && i.schema === ARCHIVE_SCHEMA ? i : emptyIndex();
}
export async function readManifest(dir, month) {
  let text = '';
  try { text = await readFile(join(monthDir(dir, month), 'manifest.jsonl'), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
export const entryHash = (e) => sha(`${e.prev}|${e.file}|${e.records}|${e.sha256}`);
const parseLines = (buf) => gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Every event of the given months, oldest first. Throws if a listed segment is unreadable. */
export async function readEvents(dir, months) {
  const out = [];
  for (const month of months) for (const e of await readManifest(dir, month)) out.push(...parseLines(await readFile(join(monthDir(dir, month), e.file))));
  return out;
}
export async function listMonths(dir) {
  try { return (await readdir(join(dir, 'archive'))).filter((n) => /^\d{4}-\d{2}$/.test(n)).sort(); } catch { return []; }
}

/** What one batch of events adds to the running totals. */
export function countEvents(events) {
  const c = emptyCounts();
  for (const ev of events) {
    c[ev.e] = (c[ev.e] || 0) + 1;
    if (ev.e === 'prediction' && ev.firstOfEm) c.em++;
    if (ev.e === 'close') for (const [k, m] of Object.entries(ev.marks || {})) { const s = (c.marks[k] ||= [0, 0]); s[m?.missing ? 1 : 0]++; }
    if (ev.e === 'settlement') { c.basis[ev.basis || 'none'] = (c.basis[ev.basis || 'none'] || 0) + 1; if (ev.status === 'settled') c.gradedPredictions += ev.predictions || 0; }
  }
  return c;
}
function addCounts(into, c) {
  for (const [k, v] of Object.entries(c)) {
    if (typeof v === 'number') into[k] = (into[k] || 0) + v;
    else if (k === 'marks') for (const [m, [a, b]] of Object.entries(v)) { const s = (into.marks[m] ||= [0, 0]); s[0] += a; s[1] += b; }
    else if (k === 'basis') for (const [m, n] of Object.entries(v)) into.basis[m] = (into.basis[m] || 0) + n;
  }
  return into;
}

/**
 * Append one segment. Order: segment file (temp, then rename), manifest line, index. A crash
 * in between leaves a segment the manifest does not list; it was never acknowledged, so the
 * next append removes it. Returns the manifest entry.
 */
export async function appendSegment(dir, events, now = Date.now(), fsx = { writeFile, appendFile, rename }) {
  if (!events.length) return null;
  const index = await readIndex(dir);
  const month = monthOf(now), mdir = monthDir(dir, month);
  await mkdir(mdir, { recursive: true });
  const listed = new Set((await readManifest(dir, month)).map((e) => e.file));
  for (const n of await readdir(mdir)) if (/\.jsonl\.gz(\.tmp)?$/.test(n) && !listed.has(n)) await rm(join(mdir, n)); // never acknowledged
  const seq = index.seq + 1;
  const file = `${String(seq).padStart(6, '0')}.jsonl.gz`;
  const buf = gzipSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'), { level: 9 });
  await fsx.writeFile(join(mdir, `${file}.tmp`), buf);
  await fsx.rename(join(mdir, `${file}.tmp`), join(mdir, file));
  const counts = countEvents(events);
  const entry = { seq, day: new Date(now).toISOString().slice(0, 10), file, records: events.length, counts, bytes: buf.length, sha256: sha(buf), prev: index.head, writtenAt: new Date(now).toISOString() };
  entry.hash = entryHash(entry);
  await fsx.appendFile(join(mdir, 'manifest.jsonl'), `${JSON.stringify(entry)}\n`);
  const m = (index.months[month] ||= { segments: 0, records: 0, bytes: 0, counts: emptyCounts(), first: seq, last: seq, lastHash: null });
  m.segments++; m.records += events.length; m.bytes += buf.length; m.last = seq; m.lastHash = entry.hash; addCounts(m.counts, counts);
  index.seq = seq; index.head = entry.hash; index.lastWrite = entry.writtenAt;
  await fsx.writeFile(join(dir, 'index.json'), `${JSON.stringify(index, null, 1)}\n`);
  return entry;
}

/**
 * Integrity check over manifests and files. months: which to check (default: all present).
 * Checks, per manifest entry: the file exists, its SHA-256 and size match, it unzips to exactly
 * `records` lines of JSON, seq numbers are consecutive, `prev` equals the previous entry's
 * hash and `hash` recomputes; plus: no segment file the manifest does not list, and the last
 * entry equals index.json's head. `partial: true` (a sparse checkout that does not start at
 * the first month) accepts the first entry's `prev` as given.
 */
export async function verifyArchive(dir, { months = null, partial = false } = {}) {
  const errors = [];
  const index = await readIndex(dir);
  const all = await listMonths(dir);
  const check = (months || all).filter((m) => all.includes(m)).sort();
  let prev = null, seq = null, segments = 0, records = 0, bytes = 0;
  const startsAtGenesis = !partial || (all.length && check[0] === all[0] && (index.months[check[0]]?.first ?? 1) === 1);
  for (const month of check) {
    let entries;
    try { entries = await readManifest(dir, month); } catch (err) { errors.push(`${month}: manifest unreadable (${err.message})`); continue; }
    const listed = new Set(entries.map((e) => e.file));
    for (const n of await readdir(monthDir(dir, month))) if (/\.jsonl\.gz$/.test(n) && !listed.has(n)) errors.push(`${month}/${n}: segment not listed in the manifest`);
    for (const e of entries) {
      if (prev === null) {
        // The entry before the first one checked: the very beginning, or (sparse checkout) the last hash index.json holds for the month before.
        const before = Object.keys(index.months).filter((m) => m < month).sort().pop();
        const expected = startsAtGenesis && month === all[0] ? GENESIS : before ? index.months[before].lastHash : null;
        if (expected && e.prev !== expected) errors.push(`${month}/${e.file}: the chain does not connect to what came before it`);
      }
      else if (e.prev !== prev) errors.push(`${month}/${e.file}: chain broken (a segment or manifest line before it is missing or was changed)`);
      if (seq !== null && e.seq !== seq + 1) errors.push(`${month}/${e.file}: sequence jumps from ${seq} to ${e.seq} (missing segment)`);
      if (entryHash(e) !== e.hash) errors.push(`${month}/${e.file}: manifest entry hash mismatch`);
      let buf = null;
      try { buf = await readFile(join(monthDir(dir, month), e.file)); } catch { errors.push(`${month}/${e.file}: file missing`); }
      if (buf) {
        if (sha(buf) !== e.sha256) errors.push(`${month}/${e.file}: SHA-256 mismatch (file changed or cut short)`);
        else { try { const n = parseLines(buf).length; if (n !== e.records) errors.push(`${month}/${e.file}: ${n} records, manifest says ${e.records}`); } catch { errors.push(`${month}/${e.file}: not readable gzip JSONL`); } }
        bytes += buf.length;
      }
      prev = e.hash; seq = e.seq; segments++; records += e.records;
    }
    const im = index.months[month];
    if (im && im.segments !== entries.length) errors.push(`${month}: index lists ${im.segments} segments, manifest has ${entries.length} (missing or extra lines)`);
    if (!im && entries.length) errors.push(`${month}: not in index.json`);
  }
  const lastChecked = check[check.length - 1];
  if (lastChecked && lastChecked === all[all.length - 1] && prev !== null && index.head !== prev) errors.push('index.json head does not match the last manifest entry (truncated manifest or stale index)');
  for (const m of Object.keys(index.months)) if (!all.includes(m) && (!months || months.includes(m))) errors.push(`${m}: listed in index.json but its folder is missing`);
  return { ok: errors.length === 0, errors, segments, records, bytes, months: check };
}

// ---------------------------------------------------------------------------
// State rebuilt from the archive's own events
// ---------------------------------------------------------------------------
const offerKey = (em, platform) => `${em}|${platform}`;
/** Fold events into what the next run needs: predictions with their latest state, closes, settlements. */
export function buildState(events) {
  const preds = new Map(), byEm = new Map(), settled = new Map(), predById = new Map();
  for (const ev of events) {
    if (ev.e === 'prediction') {
      const st = { pred: ev, states: [stateOf(ev)], closed: false };
      preds.set(offerKey(ev.em, ev.platform), st); predById.set(ev.id, st);
      if (!byEm.has(ev.em)) byEm.set(ev.em, []);
      byEm.get(ev.em).push(st);
    } else if (ev.e === 'revision') predById.get(ev.pred)?.states.push(stateOf(ev));
    else if (ev.e === 'close') { const st = predById.get(ev.pred); if (st) st.closed = true; }
    else if (ev.e === 'settlement') settled.set(ev.em, { id: ev.id, status: ev.status, actual: ev.actual ?? null, basis: ev.basis ?? null });
    else if (ev.e === 'correction') settled.set(ev.em, { id: ev.of, ...ev.now });
  }
  return { preds, byEm, settled };
}
const stateOf = (ev) => ({ t: ev.t, line: ev.line, over: ev.over ?? null, under: ev.under ?? null, nv: ev.nv ?? null, rec: ev.rec, prob: ev.prob ?? null, injury: ev.input?.injury ?? ev.injury ?? null, mv: ev.mv });

/** Probability of the over under each shadow model, from the row as it stood at record time. */
export function shadowProbs(row) {
  const s = row.season, f = row.rec || s;
  const n = s.hits + s.misses, fn = f.hits + f.misses;
  const mkt = row.mkt ? row.mkt.over : null, base = mkt ?? 0.5;
  let pub = null;
  if (row.bet && Number.isFinite(row.bet.prob)) pub = row.bet.side === 'over' ? row.bet.prob : 1 - row.bet.prob;
  else if (Number.isFinite(row.est)) pub = row.est;
  return { raw: n ? r4(s.hits / n) : null, pub: r4(pub), mkt: r4(mkt), p20: r4((f.hits + 20 * base) / (fn + 20)), p40: r4((f.hits + 40 * base) / (fn + 40)) };
}

function describe(league, row, now, srcAt) {
  const px = priceOf(row), g = row.game || {};
  const ids = { league, gameId: String(row.lineRec?.gid ?? g.id), playerId: String(row.player.id), marketKey: row.marketKey };
  const em = eventMarketId(ids);
  const staked = row.bet?.units > 0;
  const rec = staked ? row.bet.side : (row.why?.verdict === 'over' || row.why?.verdict === 'under' ? row.why.verdict : 'none');
  const shadow = shadowProbs(row);
  const ok = typeof M.statsFor === 'function' ? M.statsFor(league, row.player) : null;
  const hr = (x) => (x ? [x.hits, x.hits + x.misses] : null);
  return {
    em, platform: px.platform, ids,
    body: {
      em, offer: offerId(em, px.platform, row.line), mv: MODEL_VERSION, ...ids,
      start: row.lineRec?.start || g.date || null, player: row.player.n, team: row.player.t, opp: row.opp || null, pos: row.player.p || null, group: row.player.group,
      platform: px.platform, kind: row.app ? 'app' : 'book', line: row.line, over: px.over, under: px.under, nv: px.nv ? r4(px.nv.over) : null,
      srcAt: row.lineRec?.snapshotAt ? new Date(row.lineRec.snapshotAt).toISOString() : srcAt,
      rec, pick: staked ? 'staked' : rec === 'none' ? null : 'lean', prob: shadow.pub, score: r4(row.why?.score ?? 0),
      elig: !SKIP_MARKETS.has(row.marketKey) && (!ok || !row.market?.sum || row.market.sum.every((k) => ok.has(k))),
      input: {
        season: hr(row.season), full: hr(row.rec), l5: hr(row.l5), l10: hr(row.l10), avg: r4(row.season?.avg), games: row.games ?? null, lowN: row.lowN || 0, unknownN: row.unknownN || 0,
        why: (row.why?.list || []).filter((x) => x.dir && x.weight > 0).map((x) => [String(x.key || '').split(':')[0], x.dir, x.weight]),
        injury: row.injury?.status || null, star: row.star ?? null, open: row.lineRec?.open?.line ?? null,
      },
      shadow,
    },
  };
}

/** Which fields changed enough to be a revision ([] = nothing worth recording). */
export function changedFields(last, b) {
  const out = [];
  if (last.line !== b.line) out.push('line');
  if ((last.over === null) !== (b.over === null) || (last.under === null) !== (b.under === null)) out.push('price');
  else if (last.nv !== null && b.nv !== null && Math.abs(last.nv - b.nv) >= REVISION_PROB) out.push('price');
  if (last.prob !== null && b.prob !== null ? Math.abs(last.prob - b.prob) >= REVISION_PROB : last.prob !== b.prob) out.push('probability');
  if ((last.injury || null) !== (b.input.injury || null)) out.push('injury');
  if (last.rec !== b.rec) out.push('recommendation');
  return out;
}

/**
 * The events this run adds. Pure: given the state rebuilt from the archive, the offered rows
 * per league, the histories and the line history, it returns new events and touches nothing.
 * leagues: { nfl: { h, rows, srcAt }, ... } (rows may be [] when the board file is stale).
 */
export function planEvents({ state, leagues, lineHist, now = Date.now(), fresh = false }) {
  const t = new Date(now).toISOString();
  const events = [];
  if (fresh) events.push({ e: 'init', id: `in_${sha(t).slice(0, 16)}`, t, mv: MODEL_VERSION, schema: ARCHIVE_SCHEMA, note: 'Research archive started.' });
  const seenEm = new Set(state.byEm.keys());
  for (const [league, L] of Object.entries(leagues)) {
    for (const row of L.rows || []) {
      if (row.reference) continue;
      const d = describe(league, row, now, L.srcAt || null);
      const start = Date.parse(d.body.start || '');
      if (!d.platform || !d.ids.gameId || d.ids.gameId === 'undefined' || !Number.isFinite(start) || start <= now) continue; // only before the start
      const have = state.preds.get(offerKey(d.em, d.platform));
      if (!have) {
        const ev = { e: 'prediction', id: predictionId(d.body.offer, t), t, ...d.body };
        if (!seenEm.has(d.em)) { ev.firstOfEm = true; seenEm.add(d.em); }
        events.push(ev);
        const st = { pred: ev, states: [stateOf(ev)], closed: false };
        state.preds.set(offerKey(d.em, d.platform), st);
        if (!state.byEm.has(d.em)) state.byEm.set(d.em, []);
        state.byEm.get(d.em).push(st);
        continue;
      }
      if (have.closed) continue;
      const last = have.states[have.states.length - 1], changed = changedFields(last, d.body);
      if (!changed.length) continue;
      const b = d.body;
      const ev = { e: 'revision', id: snapshotId(have.pred.id, t, changed.join(',')), t, pred: have.pred.id, em: d.em, offer: b.offer, mv: b.mv, changed, line: b.line, over: b.over, under: b.under, nv: b.nv, srcAt: b.srcAt, rec: b.rec, pick: b.pick, prob: b.prob, score: b.score, injury: b.input.injury, input: b.input, shadow: b.shadow };
      events.push(ev);
      have.states.push(stateOf(ev));
    }
  }
  // Close + market snapshots, once, for every prediction whose game has started.
  for (const st of state.preds.values()) {
    const p = st.pred, start = Date.parse(p.start || '');
    if (st.closed || !Number.isFinite(start) || start > now) continue;
    const ser = seriesFor(lineHist, p.league, p.gameId, p.group, p.playerId, p.marketKey)?.[p.platform] || null;
    const obs = lineHist?.games?.[`${p.league}|${p.gameId}`]?.obs?.[p.kind === 'app' ? 'a' : 'b'] || [];
    const marks = marksOf(ser, obs, Math.floor(start / 1000));
    // What the model said, and the player's availability, at each observation: the latest recorded state at or before it.
    for (const m of Object.values(marks)) {
      if (m.missing) continue;
      const at = new Date(m.t * 1000).toISOString();
      let s = st.states[0];
      for (const x of st.states) if (x.t <= at) s = x;
      Object.assign(m, { t: at, platform: p.platform, nv: r4(noVig(m.over, m.under)?.over ?? null), availability: s.injury || 'not listed', mv: s.mv, prob: s.prob, rec: s.rec });
    }
    const c = marks.close.missing ? null : marks.close;
    events.push({ e: 'close', id: snapshotId(p.id, 'close'), t, pred: p.id, em: p.em, offer: c ? offerId(p.em, p.platform, c.line) : null, platform: p.platform, line: c?.line ?? null, over: c?.over ?? null, under: c?.under ?? null, nv: c?.nv ?? null, at: c?.t ?? null, missing: !c, marks });
    st.closed = true;
  }
  // Settlement (and later corrections) per event-market.
  for (const [em, list] of state.byEm) {
    const p = list[0].pred, start = Date.parse(p.start || ''), h = leagues[p.league]?.h;
    if (!h || !Number.isFinite(start) || start > now || now - start > CORRECTION_MS + MISSING_AFTER_MS) continue;
    const a = actualValue(h, { playerId: p.playerId, marketKey: p.marketKey, gameId: p.gameId, group: p.group, start: p.start });
    let res;
    if (a.state === 'pending') { if (now - start < MISSING_AFTER_MS) continue; res = { status: 'void', actual: null, basis: 'missing' }; }
    else res = a.state === 'void' ? { status: 'void', actual: null, basis: a.basis || null } : { status: 'settled', actual: a.value, basis: a.basis || 'line' };
    const was = state.settled.get(em);
    if (!was) {
      const id = `st_${sha(em).slice(0, 16)}`;
      events.push({ e: 'settlement', id, t, em, league: p.league, gameId: p.gameId, ...res, note: a.note || null, predictions: list.length });
      state.settled.set(em, { id, ...res });
    } else if (was.status !== res.status || was.actual !== res.actual || was.basis !== res.basis) {
      if (a.state === 'pending') continue;
      events.push({ e: 'correction', id: snapshotId(was.id, t, 'correction'), t, em, of: was.id, was: { status: was.status, actual: was.actual, basis: was.basis }, now: res, note: a.note || null });
      state.settled.set(em, { id: was.id, ...res });
    }
  }
  return events;
}

/**
 * One row per event-market for statistics: its FIRST prediction (earliest record; a sportsbook
 * before an app when recorded together), joined with its closing line and its settlement after
 * corrections. The same player-market offered by a sportsbook and four apps counts once.
 */
export function firstPredictions(events) {
  const first = new Map(), close = new Map(), settle = new Map();
  for (const ev of events) {
    if (ev.e === 'prediction') {
      const cur = first.get(ev.em);
      const better = !cur || ev.t < cur.t || (ev.t === cur.t && ((ev.kind === 'book') > (cur.kind === 'book') || ((ev.kind === 'book') === (cur.kind === 'book') && ev.id < cur.id)));
      if (better) first.set(ev.em, ev);
    } else if (ev.e === 'close') close.set(ev.pred, ev);
    else if (ev.e === 'settlement') settle.set(ev.em, { status: ev.status, actual: ev.actual ?? null, basis: ev.basis ?? null });
    else if (ev.e === 'correction') settle.set(ev.em, ev.now);
  }
  return [...first.values()].map((p) => ({ ...p, close: close.get(p.id) || null, settlement: settle.get(p.em) || null })).sort((a, b) => (a.start || '').localeCompare(b.start || '') || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Health report (private)
// ---------------------------------------------------------------------------
/** Totals from index.json plus an integrity result -> the numbers of the health report. */
export function healthOf(index, integrity, { now = Date.now(), recent = [] } = {}) {
  const total = emptyCounts();
  let segments = 0, records = 0, bytes = 0;
  for (const m of Object.values(index.months)) { addCounts(total, m.counts); segments += m.segments; records += m.records; bytes += m.bytes; }
  const pct = (a, b) => (a + b ? Math.round((1000 * b) / (a + b)) / 10 : null);
  const marks = Object.fromEntries(['first', ...MARKS.map((m) => m[0]), 'close'].map((k) => { const [f, miss] = total.marks[k] || [0, 0]; return [k, { filled: f, missing: miss, missingPct: pct(f, miss) }]; }));
  const filled = Object.values(marks).reduce((s, m) => s + m.filled, 0), missing = Object.values(marks).reduce((s, m) => s + m.missing, 0);
  const settledN = Object.values(total.basis).reduce((s, n) => s + n, 0);
  const week = recent.filter((e) => now - Date.parse(e.writtenAt) <= 7 * 86400000);
  const weekBytes = week.reduce((s, e) => s + e.bytes, 0);
  const month = monthOf(now), cr = index.credits?.[month] || {};
  return {
    generatedAt: new Date(now).toISOString(),
    uniqueProps: total.em, predictions: total.prediction, revisions: total.revision,
    marketSnapshots: filled, snapshotMarks: marks, snapshotMissingPct: pct(filled, missing),
    settledEventMarkets: total.settlement, gradedPredictions: total.gradedPredictions, corrections: total.correction,
    participation: Object.fromEntries(['line', 'zero', 'dnp', 'unknown', 'missing', 'game', 'none'].map((k) => [k, { n: total.basis[k] || 0, pct: settledN ? Math.round((1000 * (total.basis[k] || 0)) / settledN) / 10 : null }])),
    lastWrite: index.lastWrite, segments, records, bytes,
    integrity: integrity ? { ok: integrity.ok, errors: integrity.errors.length, checkedSegments: integrity.segments, months: integrity.months } : null,
    growth: { last7DaysBytes: weekBytes, perMonthBytes: Math.round((weekBytes * 30) / 7), basis: `${week.length} segments written in the last 7 days` },
    oddsApi: { month, spent: Object.values(cr.days || {}).reduce((s, n) => s + n, 0), remaining: cr.remaining ?? null, remainingAt: cr.remainingAt ?? null },
  };
}
export function healthMarkdown(h) {
  const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
  const L = [
    '# Research archive health (internal: do not publish)', '',
    `Generated ${h.generatedAt}`, '',
    `- Unique props recorded (event-markets): **${h.uniqueProps}**`,
    `- Predictions (one per platform per event-market): ${h.predictions}; revisions: ${h.revisions}`,
    `- Market snapshots recorded: **${h.marketSnapshots}** (${h.snapshotMissingPct ?? '-'}% of marks missing)`,
    `- Graded predictions: **${h.gradedPredictions}** on ${h.settledEventMarkets} settled or void event-markets; corrections: ${h.corrections}`,
    `- Last successful archive write: ${h.lastWrite || 'never'}`,
    `- Integrity (manifests + hash chain): **${h.integrity ? (h.integrity.ok ? 'ok' : `FAILED (${h.integrity.errors} problem(s))`) : 'not checked'}**${h.integrity ? `, ${h.integrity.checkedSegments} segments checked in ${h.integrity.months.join(', ') || 'no months'}` : ''}`,
    `- Size: ${kb(h.bytes)} in ${h.segments} segments, ${h.records} records`,
    `- Estimated growth: ${kb(h.growth.perMonthBytes)} per month (${h.growth.basis})`,
    `- Odds API credits ${h.oddsApi.month}: ${h.oddsApi.spent} spent by this pipeline; remaining ${h.oddsApi.remaining ?? 'unknown'}${h.oddsApi.remainingAt ? ` (as of ${h.oddsApi.remainingAt})` : ''}`,
    '', '## Missing data by snapshot mark', '', '| mark | filled | missing | missing % |', '|---|---|---|---|',
    ...Object.entries(h.snapshotMarks).map(([k, m]) => `| ${k} | ${m.filled} | ${m.missing} | ${m.missingPct ?? '-'} |`),
    '', '## Settlement by participation basis', '', '| basis | n | % |', '|---|---|---|',
    ...Object.entries(h.participation).map(([k, m]) => `| ${k} | ${m.n} | ${m.pct ?? '-'} |`), '',
  ];
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// git (private repository). The token is passed to git through its environment as an
// http.extraheader, never in a URL, an argument or a message.
// ---------------------------------------------------------------------------
function gitEnv(cfg) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'speedy-archive', GIT_AUTHOR_EMAIL: 'archive@users.noreply.github.com', GIT_COMMITTER_NAME: 'speedy-archive', GIT_COMMITTER_EMAIL: 'archive@users.noreply.github.com' };
  delete env.ARCHIVE_TOKEN;
  if (cfg.token) {
    const basic = Buffer.from(`x-access-token:${cfg.token}`).toString('base64');
    Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${cfg.remote}.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` });
  }
  return env;
}
/** Remove anything secret from text that might be shown. */
export function scrub(text, cfg) {
  let s = String(text ?? '');
  if (cfg?.token) { s = s.split(cfg.token).join('***'); s = s.split(Buffer.from(`x-access-token:${cfg.token}`).toString('base64')).join('***'); }
  return s.replace(/(authorization:\s*)\S+(\s+\S+)?/gi, '$1***').replace(/https:\/\/[^@\s/]+@/g, 'https://***@');
}
function git(cfg, args, { cwd = cfg.dir, allowFail = false } = {}) {
  return new Promise((res, rej) => {
    execFile('git', args, { cwd, env: gitEnv(cfg), maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !allowFail) { const e = new Error(`git ${args[0]} failed: ${scrub(stderr || err.message, cfg).trim().split('\n').slice(-2).join(' / ').slice(0, 300)}`); e.stderr = scrub(stderr, cfg); return rej(e); }
      res({ ok: !err, stdout: String(stdout), stderr: scrub(stderr, cfg) });
    });
  });
}
const sparsePaths = (months) => months.map((m) => `archive/${m}`);

/** A fresh checkout of the archive's main branch (only the months asked for), or a new empty archive. */
export async function gitOpen(cfg, months) {
  if (process.env.GITHUB_ACTIONS && cfg.token) console.log(`::add-mask::${Buffer.from(`x-access-token:${cfg.token}`).toString('base64')}`);
  await rm(cfg.dir, { recursive: true, force: true });
  await mkdir(cfg.dir, { recursive: true });
  await git(cfg, ['init', '--quiet', '--initial-branch', 'main']);
  await git(cfg, ['remote', 'add', 'origin', cfg.remote]);
  await git(cfg, ['config', 'core.sparseCheckout', 'true']);
  await git(cfg, ['sparse-checkout', 'set', '--cone', ...sparsePaths(months)]);
  const heads = await git(cfg, ['ls-remote', '--heads', 'origin']); // fails loudly on a bad token or repository
  const has = (b) => new RegExp(`refs/heads/${b}$`, 'm').test(heads.stdout);
  if (has('main')) {
    await git(cfg, ['fetch', '--quiet', '--depth', '50', '--filter=blob:none', 'origin', 'main']);
    await git(cfg, ['checkout', '--quiet', '-B', 'main', 'FETCH_HEAD']);
  }
  return { isNew: !has('main'), hasBackup: has('backup') };
}

/** Put the working tree's archive back to what the backup branch holds (history is kept: this becomes a new commit on main). */
export async function restoreFromBackup(cfg) {
  await git(cfg, ['fetch', '--quiet', '--depth', '50', '--filter=blob:none', 'origin', 'backup']);
  await rm(join(cfg.dir, 'archive'), { recursive: true, force: true });
  await git(cfg, ['checkout', 'FETCH_HEAD', '--', '.']);
}

/** Commit everything, push to main without force (retrying once on top of a newer main), then fast-forward the backup branch. */
export async function gitPublish(cfg, message, { tagMonth = null } = {}) {
  await git(cfg, ['add', '-A']);
  const dirty = await git(cfg, ['status', '--porcelain']);
  if (dirty.stdout.trim()) await git(cfg, ['commit', '--quiet', '-m', message]);
  let pushed = await git(cfg, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { allowFail: true });
  if (!pushed.ok) {
    await git(cfg, ['fetch', '--quiet', '--depth', '50', '--filter=blob:none', 'origin', 'main']);
    await git(cfg, ['rebase', '--quiet', 'FETCH_HEAD']);
    pushed = await git(cfg, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { allowFail: true });
    if (!pushed.ok) throw new Error(`git push failed: ${pushed.stderr.trim().split('\n').slice(-1)[0].slice(0, 200)}`);
  }
  return pushed;
}
/** After main is pushed and verified: move `backup` forward (fast-forward only) and tag a finished month. */
export async function gitBackup(cfg, { tagMonth = null } = {}) {
  const b = await git(cfg, ['push', '--quiet', 'origin', 'HEAD:refs/heads/backup'], { allowFail: true });
  let tagged = false;
  if (tagMonth) {
    const have = await git(cfg, ['ls-remote', '--tags', 'origin', `refs/tags/month-${tagMonth}`], { allowFail: true });
    if (have.ok && !have.stdout.trim()) { await git(cfg, ['tag', `month-${tagMonth}`], { allowFail: true }); tagged = (await git(cfg, ['push', '--quiet', 'origin', `refs/tags/month-${tagMonth}`], { allowFail: true })).ok; }
  }
  return { backup: b.ok, tagged };
}

// ---------------------------------------------------------------------------
// One archive run
// ---------------------------------------------------------------------------
const REPO_README = `# Research archive (private)\n\nWritten by the "Update data and publish" workflow of the public site. Append-only: segments are\nnever rewritten and this repository is never force-pushed, so its commit history is a backup.\nThe \`backup\` branch follows \`main\` only after an integrity check passes; \`month-YYYY-MM\` tags mark\nfinished months. Check it with \`npm run archive:verify -- --dir <checkout>\` from the public project.\nDo not make this repository public.\n`;

/** Read the public data files the way the tracker does and build every offered row. */
export async function offeredRows(dataDir, now, leagues = Object.keys(M.LEAGUES)) {
  const out = {};
  for (const lg of leagues) {
    const raw = await readJson(join(dataDir, `${lg}.json`));
    if (!raw) continue;
    const h = hydrateHistory(raw, lg);
    out[lg] = { h, rows: [], srcAt: null };
    const liveRaw = await readJson(join(dataDir, `${lg}-live.json`));
    if (!liveRaw) continue;
    const age = now - Date.parse(liveRaw.generatedAt || '');
    if (Number.isFinite(age) && age > MAX_LIVE_AGE_MS) continue; // a stale board is not a fresh observation
    const live = hydrateLive(liveRaw);
    out[lg].srcAt = liveRaw.lines?.updatedAt || liveRaw.generatedAt || null;
    const rows = bookRows(h, live);
    for (const app of dfsApps(live)) rows.push(...appRows(h, live, app));
    out[lg].rows = rows;
  }
  return out;
}

/**
 * Record this run in the archive. Returns { status: 'off' | 'written' | 'unchanged', records, ... }.
 * THROWS when the archive is configured and anything fails (open, integrity, write, push):
 * the caller must then not publish this run's new recommendations (fail closed).
 * Logs counts and status words only, never contents.
 */
export async function runArchive(cfg, { dataDir, lineHist, now = Date.now(), log = () => {}, budget = null, fsx = undefined, offered = null } = {}) {
  if (cfg.mode === 'off') { log(cfg.why); return { status: 'off' }; }
  if (cfg.mode === 'invalid') throw new Error(cfg.why);
  const months = [prevMonth(monthOf(now)), monthOf(now)];
  let isNew = false, restored = false;
  if (cfg.mode === 'git') {
    const o = await gitOpen(cfg, months);
    isNew = o.isNew;
    let v = await verifyArchive(cfg.dir, { months, partial: true });
    // A main branch that exists but has lost its index is damage, not a new archive.
    const lostIndex = !isNew && !(await readJson(join(cfg.dir, 'index.json')));
    if (lostIndex) v = { ok: false, errors: ['index.json is missing or unreadable on main'] };
    if (!v.ok && o.hasBackup) {
      await restoreFromBackup(cfg);
      v = await verifyArchive(cfg.dir, { months, partial: true });
      restored = v.ok;
    }
    if (!v.ok) throw new Error(`archive integrity check failed (${v.errors.length} problem(s)); nothing was written`);
  } else {
    await mkdir(cfg.dir, { recursive: true });
    const v = await verifyArchive(cfg.dir, { months, partial: true });
    if (!v.ok) throw new Error(`archive integrity check failed (${v.errors.length} problem(s)); nothing was written`);
    isNew = !(await listMonths(cfg.dir)).length && (await readIndex(cfg.dir)).seq === 0;
  }
  const index0 = await readIndex(cfg.dir);
  const state = buildState(await readEvents(cfg.dir, months));
  const leagues = offered || await offeredRows(dataDir, now); // `offered` lets tests hand in rows directly
  const events = planEvents({ state, leagues, lineHist, now, fresh: index0.seq === 0 });
  const entry = fsx ? await appendSegment(cfg.dir, events, now, fsx) : await appendSegment(cfg.dir, events, now);
  // Odds API credits used by this pipeline, by UTC day (the budget's own counter; the day's largest value).
  const index = await readIndex(cfg.dir);
  if (budget?.day) {
    const c = (index.credits[budget.day.slice(0, 7)] ||= { days: {}, remaining: null, remainingAt: null });
    c.days[budget.day] = Math.max(c.days[budget.day] || 0, budget.spent || 0);
    if (budget.remaining !== null && budget.remaining !== undefined) { c.remaining = budget.remaining; c.remainingAt = budget.remainingAt ? new Date(budget.remainingAt).toISOString() : null; }
  }
  if (!entry && !isNew && !restored && JSON.stringify(index.credits) === JSON.stringify(index0.credits)) { log('archive: nothing new to record'); return { status: 'unchanged', records: 0, integrity: 'ok' }; }
  await writeFile(join(cfg.dir, 'index.json'), `${JSON.stringify(index, null, 1)}\n`);
  const integrity = await verifyArchive(cfg.dir, { months, partial: true });
  if (!integrity.ok) throw new Error(`archive integrity check failed after writing (${integrity.errors.length} problem(s))`);
  const recent = [...(await readManifest(cfg.dir, months[0])), ...(await readManifest(cfg.dir, months[1]))];
  await writeFile(join(cfg.dir, 'HEALTH.md'), healthMarkdown(healthOf(index, integrity, { now, recent })));
  try { await stat(join(cfg.dir, 'README.md')); } catch { await writeFile(join(cfg.dir, 'README.md'), REPO_README); }
  try { await stat(join(cfg.dir, 'registry.json')); } catch { await writeFile(join(cfg.dir, 'registry.json'), `${JSON.stringify(DEFAULT_REGISTRY(now), null, 1)}\n`); }
  let backup = null;
  if (cfg.mode === 'git') {
    await gitPublish(cfg, `archive: ${entry ? `${entry.records} records (segment ${entry.seq})` : 'health'} ${new Date(now).toISOString().slice(0, 16)}Z${restored ? ' [restored from backup]' : ''}`);
    // A month is finished when this run is the first to write into a newer one.
    const firstOfMonth = entry && index.months[monthOf(now)]?.segments === 1 && index.months[months[0]];
    backup = await gitBackup(cfg, { tagMonth: firstOfMonth ? months[0] : null });
  }
  const records = entry ? entry.records : 0;
  log(`archive: written, ${records} records, integrity ok${restored ? ' (main was restored from the backup branch first)' : ''}${backup && !backup.backup ? ' (backup branch not updated)' : ''}`);
  return { status: 'written', records, integrity: 'ok', restored, seq: entry?.seq ?? index.seq, backup };
}

// ---------------------------------------------------------------------------
// Fail closed: a run whose archive write failed publishes nothing new.
// ---------------------------------------------------------------------------
/**
 * Call BEFORE the run writes anything to the public data folder. When the archive is configured
 * it keeps a copy of that folder as it stood (the site and ledger already published); when the
 * archive is off it does nothing and the run behaves as it always did.
 */
export async function beginPublish(cfg, outDir) {
  if (!cfg || cfg.mode === 'off') return { outDir, snap: null };
  const snap = await mkdtemp(join(tmpdir(), 'ssp-out-'));
  let names = [];
  try { names = await readdir(outDir); } catch { /* nothing published yet */ }
  for (const n of names) await cp(join(outDir, n), join(snap, n), { recursive: true });
  return { outDir, snap, names };
}
/**
 * Run the archive write. If it throws, the public data folder is put back exactly as
 * beginPublish found it (files this run added are removed), so no recommendation whose original
 * was not archived is published or entered in the ledger; the next run tries again.
 * Returns { failed, result, message } (message is already scrubbed of secrets).
 */
export async function finishPublish(guard, write, cfg = null) {
  try {
    const result = await write();
    return { failed: false, result, message: null };
  } catch (err) {
    if (guard.snap) {
      let now = [];
      try { now = await readdir(guard.outDir); } catch { /* nothing */ }
      for (const n of now) await rm(join(guard.outDir, n), { recursive: true, force: true });
      await mkdir(guard.outDir, { recursive: true });
      for (const n of guard.names) await cp(join(guard.snap, n), join(guard.outDir, n), { recursive: true });
    }
    return { failed: true, result: null, message: scrub(err?.message ?? String(err), cfg) };
  } finally {
    if (guard.snap) await rm(guard.snap, { recursive: true, force: true });
  }
}

/** The registry a new archive starts with: the five built-in models, registered the day the archive starts. */
export function DEFAULT_REGISTRY(now = Date.now()) {
  const day = etDate(new Date(now));
  const reg = (id, definition) => ({ id, definition, primaryMetric: 'log loss minus the no-vig market log loss, on the common eligible universe (negative is better)', universe: 'first prediction per event-market; eligible (elig) markets; settled win or loss on the over at the recorded line', registeredAt: day, forwardFrom: day, minSample: 1000, status: 'registered' });
  return {
    schema: 1,
    note: 'Register a model HERE, before looking at its results. Never delete or edit an entry: retire it with status "retired". The lab counts every entry ever registered when it corrects for multiple comparisons.',
    baseline: 'mkt',
    models: [
      reg('raw', 'Season hit rate against the line, all games.'),
      reg('pub', 'The public estimate shown on the site (record shrunk toward the no-vig price, or toward 50% without one).'),
      reg('p20', 'Full-game record shrunk toward the market (or 50%) with a prior of 20 games.'),
      reg('p40', 'Full-game record shrunk toward the market (or 50%) with a prior of 40 games.'),
    ],
  };
}
