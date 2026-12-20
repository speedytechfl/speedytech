// The audit-grade prediction ledger: what is frozen at record time, closing lines, forward
// statistics, entries with their own payout tables, and the seal written with each revision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hydrateHistory, actualValue, gradePlays, recordPlays, suggestedPlays, summarize, foldOld, migratePlay, gradeEntry, entrySummary, gradeEntryFiles,
  playKey, runTrack, enforceFrozen, predictionOf, attachClosing, forwardStats, LATER_FIELDS, MODEL_VERSION, FORWARD_LABEL, BREAK_EVEN, ASSUMED_TABLE, ENOUGH, SCHEMA,
} from '../scripts/lib/track.mjs';
import { ledgerIntegrity, ledgerSeal } from '../scripts/lib/ledger.mjs';
import { emptyHist, recordBookLines, closingOf } from '../scripts/lib/linehist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-20T12:00:00Z');
const START = '2026-12-20T18:00Z';
const S = Date.parse(START), H = 3600000;
const AFTER = Date.parse('2026-12-20T22:30Z');
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

const STATS = ['passCmp', 'passAtt', 'passYds', 'passTD', 'passInt', 'rushAtt', 'rushYds', 'rushTD', 'rushLong', 'rec', 'recYds', 'recTD', 'recLong', 'targets', 'tackles', 'soloTackles', 'sacks', 'defInt', 'fgm', 'fga', 'xpm', 'kickPts', 'fumLost'];
const statRow = (gi, s, st = 1) => [gi, 1, st, ...STATS.map((k) => s[k] ?? 0)];
function rawHistory(passYds = 200, g2 = {}) {
  return { league: 'nfl', games: [{ id: 'G1', d: '2026-12-13T18:00Z', h: 'AAA', a: 'BBB', hs: 20, as: 17 }, { id: 'G2', d: START, h: 'AAA', a: 'CCC', hs: 30, as: 10, ...g2 }],
    groups: { all: { stats: STATS, players: [
      { id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', g: [statRow(0, { passYds: 250, passTD: 2 }), statRow(1, { passYds, passTD: 1, rushYds: 12 })] },
      { id: 'W', n: 'Wide Out', t: 'AAA', p: 'WR', g: [statRow(0, { rec: 5, recYds: 60 })] },
    ] } } };
}
const nflHistory = (passYds, g2) => hydrateHistory(rawHistory(passYds, g2), 'nfl');
const boardRow = (o = {}) => ({
  player: { id: 'Q', n: 'Quarter Back', t: 'AAA', p: 'QB', group: 'all' }, marketKey: 'passYds', market: { label: 'Passing Yards' }, line: 225.5,
  lineRec: { gid: 'G2', start: START, live: false, books: [{ b: 'Book', o: -120, u: 100 }] }, game: { id: 'G2', date: START, state: 'pre', home: 'AAA', away: 'CCC' }, opp: 'CCC',
  mkt: { over: 0.5217, book: 'Book' }, rec: { hits: 4, misses: 8 }, star: 3, unknownN: 2,
  why: { verdict: 'under', score: -3, list: [{ key: 'season', label: 'Season record', dir: -1, weight: 1.5, text: 'Under in 8 of 12.' }] },
  bet: { units: 1, side: 'under', price: 100, book: 'Book', prob: 0.6, ev: 0.2 }, ...o,
});
const recorded = (rows, now = NOW, srcAt = '2026-12-20T11:58:00.000Z') => recordPlays([], suggestedPlays('nfl', rows, now, srcAt), now).plays;

// ---------------------------------------------------------------------------
// What a prediction holds when it is written
// ---------------------------------------------------------------------------
test('a recorded prediction carries its id, model version, platform, line, both prices, source time, model and no-vig probability', () => {
  const [p] = recorded([boardRow()]);
  assert.match(p.pid, /^pr_[0-9a-f]{16}$/);
  assert.equal(p.mv, MODEL_VERSION);
  assert.match(MODEL_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(p.v, SCHEMA);
  assert.deepEqual([p.platform, p.line, p.side, p.overPrice, p.underPrice, p.sidePrice, p.priceAt], ['Book', 225.5, 'under', -120, 100, 100, '2026-12-20T11:58:00.000Z']);
  near(p.nvProb, 0.5 / (120 / 220 + 0.5), 1e-4); // the under's share of the two implied probabilities: 0.4783
  assert.equal(p.prob, 0.6);
  assert.equal(p.unknownGames, 2);
  assert.deepEqual([p.status, p.result, p.basis, p.pl, p.closeLine, p.closeAt, p.clvLine, p.clvProb], ['open', 'pending', null, null, null, null, null, null]);
  assert.equal(p.recordedAt, new Date(NOW).toISOString());
  // The same pick offered again by a later run inside the hour has the same id.
  assert.equal(recorded([boardRow()], NOW + 20 * 60000)[0].pid, p.pid);
});

test('prices are recorded as they are: a one-sided price gives no market probability, a pick with no price has none (never -110)', () => {
  const lean = { bet: null, est: 0.44 };
  const [oneSided] = recorded([boardRow({ ...lean, mkt: null, lineRec: { gid: 'G2', start: START, books: [{ b: 'Book', o: -125 }] } })]);
  assert.deepEqual([oneSided.platform, oneSided.overPrice, oneSided.underPrice, oneSided.sidePrice, oneSided.nvProb], ['Book', -125, null, null, null]);
  const [noPrice] = recorded([boardRow({ ...lean, mkt: null, lineRec: { gid: 'G2', start: START, books: [] } })]);
  assert.deepEqual([noPrice.platform, noPrice.overPrice, noPrice.underPrice, noPrice.sidePrice, noPrice.nvProb], [null, null, null, null, null]);
  // Graded later: a hypothetical flat-unit result exists only where the picked side had a price.
  const h = nflHistory();
  const [a, b] = gradePlays([oneSided, noPrice], { nfl: h }, AFTER).plays;
  assert.deepEqual([a.result, a.pl, b.result, b.pl], ['win', null, 'win', null]);
  // A lean WITH a price on its side gets the flat-unit figure although it has no stake.
  const [priced] = gradePlays(recorded([boardRow({ ...lean })]), { nfl: h }, AFTER).plays;
  assert.deepEqual([priced.units, priced.profit, priced.sidePrice, priced.pl], [0, 0, 100, 1]);
});

// ---------------------------------------------------------------------------
// Append-only
// ---------------------------------------------------------------------------
test('append-only: a later run cannot alter a recorded prediction (only closing and settlement fields may be filled in)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  const [original] = recorded([boardRow()]);
  const frozen = predictionOf(original);
  assert.ok(Object.keys(frozen).length > 25 && !('result' in frozen) && !('closeLine' in frozen) && 'line' in frozen && 'prob' in frozen && 'overPrice' in frozen);
  await writeFile(join(dir, 'nfl.json'), JSON.stringify(rawHistory()));
  await writeFile(join(dir, 'track.json'), JSON.stringify({ plays: [original], daily: {} }));
  // Run 2, after the game: grades it.
  const r2 = await runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER, leagues: ['nfl'] });
  assert.equal(r2.repaired, 0);
  let onDisk = JSON.parse(await readFile(join(dir, 'track.json'), 'utf8'));
  assert.deepEqual(predictionOf(migratePlay(onDisk.plays[0])), frozen);
  assert.deepEqual([onDisk.plays[0].result, onDisk.plays[0].status, onDisk.plays[0].basis, onDisk.plays[0].pl], ['win', 'settled', 'line', 1]);
  // Run 3: the box score is corrected (200 -> 240 yards). The grade changes; the prediction does not.
  await writeFile(join(dir, 'nfl.json'), JSON.stringify(rawHistory(240)));
  await runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER + H, leagues: ['nfl'] });
  onDisk = JSON.parse(await readFile(join(dir, 'track.json'), 'utf8'));
  assert.deepEqual(predictionOf(migratePlay(onDisk.plays[0])), frozen);
  assert.deepEqual([onDisk.plays[0].result, onDisk.plays[0].actual, onDisk.plays[0].pl], ['loss', 240, -1]);
  // The guard itself: if any code path did rewrite a prediction field, the original is put back and counted.
  const tampered = { ...original, line: 180.5, side: 'over', prob: 0.9, overPrice: 250, mv: '9.9.9', result: 'win', actual: 200, status: 'settled' };
  const fr = enforceFrozen([original], [tampered, { ...original, key: 'nfl|G2|NEW|passYds' }]);
  assert.equal(fr.repaired, 1);
  assert.deepEqual(predictionOf(fr.plays[0]), frozen);
  assert.deepEqual([fr.plays[0].result, fr.plays[0].actual, fr.plays[0].status], ['win', 200, 'settled']); // the settlement fields are kept
  assert.equal(fr.plays.length, 2); // a new pick is untouched
  assert.equal(enforceFrozen([original], [{ ...original, result: 'loss', closeLine: 230.5 }]).repaired, 0);
  assert.deepEqual(LATER_FIELDS, ['closeLine', 'closeOver', 'closeUnder', 'closePrice', 'closeNv', 'closeAt', 'clvLine', 'clvProb', 'status', 'basis', 'pl', 'result', 'actual', 'profit', 'gradedAt', 'note']);
});

// ---------------------------------------------------------------------------
// Closing line and CLV
// ---------------------------------------------------------------------------
test('closing line: taken from the line history once the game has started, written once, with CLV in line units and in probability', () => {
  const [p] = recorded([boardRow()]); // under 225.5 at -120 / +100
  const close = { line: 225.5, over: 110, under: -130, at: new Date(S - 5 * 60000).toISOString() };
  // Before the start nothing is attached.
  assert.equal(attachClosing([p], () => close, S - 1).closed, 0);
  const a = attachClosing([p], () => close, AFTER);
  const q = a.plays[0];
  assert.equal(a.closed, 1);
  assert.deepEqual([q.closeLine, q.closeOver, q.closeUnder, q.closePrice, q.closeAt, q.clvLine], [225.5, 110, -130, -130, close.at, 0]);
  const nvRec = 0.5 / (120 / 220 + 0.5), nvClose = (130 / 230) / (130 / 230 + 100 / 210);
  near(q.closeNv, nvClose, 1e-4);
  near(q.clvProb, nvClose - nvRec, 2e-4); // the under got more likely by the close: positive
  assert.ok(q.clvProb > 0);
  // Written once: a different closing line offered later changes nothing.
  assert.deepEqual(attachClosing([q], () => ({ ...close, line: 300.5 }), AFTER + H), { plays: [q], closed: 0 });
  // The line moved: CLV in line units only (a probability on a different line is a different bet).
  const moved = attachClosing([p], () => ({ line: 221.5, over: -110, under: -110, at: close.at }), AFTER).plays[0];
  assert.deepEqual([moved.clvLine, moved.clvProb], [4, null]); // he took the under at 225.5; it closed 221.5: he holds four units the market no longer offers
  assert.equal(attachClosing([{ ...p, side: 'over' }], () => ({ line: 227.5, over: null, under: null, at: close.at }), AFTER).plays[0].clvLine, 2);
  // Never observed, or only "observed" after the start: nothing is filled in.
  for (const c of [null, { line: 225.5, over: -110, under: -110, at: new Date(S + 60000).toISOString() }, { line: null, at: close.at }]) {
    const n = attachClosing([p], () => c, AFTER);
    assert.deepEqual([n.closed, n.plays[0].closeLine, n.plays[0].clvLine], [0, null, null]);
  }
});

test('runTrack reads the closing line of the pick\'s own platform from the line history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  const [p] = recorded([boardRow()]);
  await writeFile(join(dir, 'nfl.json'), JSON.stringify(rawHistory()));
  await writeFile(join(dir, 'track.json'), JSON.stringify({ plays: [p], daily: {} }));
  const hist = emptyHist();
  const line = (b, l, o, u) => [{ g: 'all', pid: 'Q', m: 'passYds', line: l, main: true, books: [{ b, o, u }], gid: 'G2', start: '2026-12-20T18:00:00Z' }];
  recordBookLines(hist, 'nfl', line('Book', 225.5, -120, 100), S - 6 * H);
  recordBookLines(hist, 'nfl', line('Book', 222.5, -110, -110), S - 1 * H);
  recordBookLines(hist, 'nfl', line('Other', 199.5, -110, -110), S - 0.5 * H); // another book's line is not his closing line
  assert.equal(closingOf(hist, 'nfl', 'G2', 'all', 'Q', 'passYds', 'Book').line, 222.5);
  const r = await runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER, leagues: ['nfl'], lineHist: hist });
  assert.equal(r.closed, 1);
  const q = r.out.plays[0];
  assert.deepEqual([q.closeLine, q.closeOver, q.closeUnder, q.closePrice, q.clvLine, q.closeAt], [222.5, -110, -110, -110, 3, new Date(S - 1 * H).toISOString()]);
  assert.equal(q.clvProb, undefined); // different line: no probability CLV (null fields are not written)
  // A later run with an empty history keeps what was written.
  const again = await runTrack({ dataDir: dir, picksDir: join(dir, 'none'), now: AFTER + H, leagues: ['nfl'], lineHist: emptyHist() });
  assert.deepEqual([again.closed, again.out.plays[0].closeLine, again.out.plays[0].clvLine], [0, 222.5, 3]);
});

// ---------------------------------------------------------------------------
// Five-way participation at grading
// ---------------------------------------------------------------------------
test('grading basis: line / confirmed zero / confirmed did not play / unknown / missing are never merged', () => {
  const pick = (o) => { const p = { league: 'nfl', kind: 'lean', gameId: 'G2', start: START, playerId: 'W', group: 'all', marketKey: 'rec', line: 2.5, side: 'under', units: 0, price: null, sidePrice: -110, result: 'pending', actual: null, profit: null, ...o }; p.key = playKey(p); return p; };
  const grade = (h, o) => gradePlays([pick(o)], { nfl: h }, AFTER).plays[0];
  // line
  let g = grade(nflHistory(), { playerId: 'Q', marketKey: 'passYds', line: 225.5 });
  assert.deepEqual([g.result, g.status, g.basis, g.actual], ['win', 'settled', 'line', 200]);
  // confirmed zero: the roster was read and lists him as having played
  g = grade(nflHistory(200, { rc: 1, np: { z: ['W'], x: ['B'] } }), {});
  assert.deepEqual([g.result, g.status, g.basis, g.actual], ['win', 'settled', 'zero', 0]);
  near(g.pl, 100 / 110, 1e-4);
  // confirmed did not play
  g = grade(nflHistory(200, { rc: 1, np: { z: [], x: ['W'] } }), {});
  assert.deepEqual([g.result, g.status, g.basis, g.actual, g.pl], ['void', 'void', 'dnp', null, 0]);
  // an old game whose roster was read (rc) but whose lists are no longer carried: he has a log and no row here, so he did not play
  g = grade(nflHistory(200, { rc: 1 }), {});
  assert.deepEqual([g.result, g.basis], ['void', 'dnp']);
  // unknown: no roster could be read. Not a zero (the under is not handed a win) and not a did-not-play.
  g = grade(nflHistory(), {});
  assert.deepEqual([g.result, g.status, g.basis, g.actual], ['void', 'void', 'unknown', null]);
  assert.match(g.note, /^Not confirmed/);
  // unknown: the roster was read but could not settle THIS player (contradictory flags, or a quarterback with no line)
  g = grade(nflHistory(200, { rc: 1, pu: ['W'], np: { z: [], x: [] } }), {});
  assert.deepEqual([g.result, g.basis], ['void', 'unknown']);
  assert.match(g.note, /^Not confirmed/);
  assert.equal(actualValue(nflHistory(200, { rc: 1, pu: ['W'], np: { z: ['W'], x: [] } }), pick({})).basis, 'unknown'); // unknown wins over any list
  // missing: the game never shows up
  g = gradePlays([pick({ gameId: 'G9' })], { nfl: nflHistory() }, S + 8 * 86400000).plays[0];
  assert.deepEqual([g.result, g.status, g.basis], ['void', 'void', 'missing']);
  // unknown becomes a grade only when a later run can confirm it
  const first = gradePlays([pick({})], { nfl: nflHistory() }, AFTER).plays;
  const second = gradePlays(first, { nfl: nflHistory(200, { rc: 1, np: { z: ['W'], x: [] } }) }, AFTER + H).plays[0];
  assert.deepEqual([first[0].basis, second.basis, second.result, second.actual], ['unknown', 'zero', 'win', 0]);
});

// ---------------------------------------------------------------------------
// Forward statistics
// ---------------------------------------------------------------------------
/** 40 graded overs on four days (10 a day): days 1 and 4 all win, days 2 and 3 all lose. Model says 0.6, market 0.5, price -110. */
function fortyPlays() {
  const plays = [];
  for (let d = 0; d < 4; d++) for (let i = 0; i < 10; i++) {
    const n = d * 10 + i, win = d === 0 || d === 3;
    const p = { league: 'nfl', kind: 'lean', gameId: `G${d}`, start: `2026-12-${10 + d}T18:00:00Z`, playerId: `P${n}`, group: 'all', marketKey: 'rec', line: 4.5, side: 'over', units: 0, price: null, sidePrice: -110, prob: 0.6, nvProb: 0.5,
      clvLine: n < 30 ? 1 : -0.5, clvProb: n < 20 ? 0.02 : null, result: win ? 'win' : 'loss', status: 'settled', basis: 'line', actual: win ? 6 : 3, profit: 0, pl: win ? 0.9091 : -1 };
    p.key = playKey(p);
    plays.push(p);
  }
  return plays;
}

test('forward statistics: Brier and log loss for the model and the no-vig market on the same picks, CLV, flat-unit profit, drawdown', () => {
  const f = summarize(fortyPlays(), {}, NOW).overall.forward;
  assert.equal(f.label, FORWARD_LABEL);
  assert.match(f.label, /^Forward-tested/); assert.match(f.label, /Nothing here is a backtest/);
  assert.equal(f.minSample, ENOUGH);
  assert.deepEqual([f.scoring.n, f.scoring.enough, f.scoring.note], [40, true, null]);
  near(f.scoring.model.brier, (0.16 + 0.36) / 2, 1e-4); // 0.26
  near(f.scoring.market.brier, 0.25, 1e-4);
  near(f.scoring.model.logLoss, (-Math.log(0.6) - Math.log(0.4)) / 2, 1e-4); // 0.7136
  near(f.scoring.market.logLoss, Math.LN2, 1e-4);
  assert.deepEqual(f.scoring.reference, { brier: 0.25, logLoss: 0.6931 });
  assert.deepEqual([f.clv.n, f.clv.avgLine, f.clv.sharePositive], [40, 0.625, 0.75]); // (30 x 1 + 10 x -0.5) / 40; 30 of 40 positive
  assert.deepEqual([f.clv.prob.n, f.clv.prob.enough, f.clv.prob.avg, f.clv.prob.sharePositive], [20, false, null, null]); // 20 picks: withheld
  assert.match(f.clv.prob.note, /too few to judge \(20 of the 30 needed\)/);
  assert.equal(f.flat.n, 40);
  near(f.flat.units, 20 * 0.9091 - 20, 0.01); // -1.82
  near(f.flat.roi, (20 * 0.9091 - 20) / 40, 1e-4); // -4.5%
  assert.match(f.flat.assumption, /Flat 1 unit on every pick that had a price/);
  near(f.drawdown.maxUnits, 20, 0.01); // +9.09, -10, -10, +9.09: the fall from the day-1 peak
  assert.match(f.drawdown.granularity, /daily totals/);
  // Calibration by bucket: said 60%, half of them won.
  const cal = f.calibration.find((b) => b.bucket === '60-65');
  assert.deepEqual([cal.n, cal.enough, cal.predicted, cal.actual], [40, true, 0.6, 0.5]);
  // Folding rows into the day counters changes none of it.
  const daily = {};
  const folded = foldOld(fortyPlays(), daily, Date.parse('2027-02-01T00:00:00Z'));
  assert.equal(folded.plays.length, 0);
  assert.deepEqual(summarize([], daily, NOW).overall.forward, f);
});

test('forward statistics are withheld under the 30-pick floor, each with its own sample size', () => {
  const f = summarize(fortyPlays().slice(0, 29), {}, NOW).overall.forward;
  for (const part of [f.scoring, f.clv, f.flat, f.drawdown]) { assert.equal(part.n, 29); assert.equal(part.enough, false); assert.match(part.note, /too few to judge \(29 of the 30 needed\)/); }
  assert.deepEqual([f.scoring.model.brier, f.scoring.model.logLoss, f.scoring.market.brier, f.scoring.market.logLoss], [null, null, null, null]);
  assert.deepEqual([f.clv.avgLine, f.clv.sharePositive, f.flat.units, f.flat.roi, f.drawdown.maxUnits], [null, null, null, null, null]);
  assert.deepEqual([f.calibration[0].n, f.calibration[0].enough, f.calibration[0].predicted, f.calibration[0].actual], [29, false, null, null]);
  // Picks without a market probability are left out of the scoring comparison, not scored against a guess.
  const noMkt = summarize(fortyPlays().map((p) => ({ ...p, nvProb: null })), {}, NOW).overall.forward;
  assert.deepEqual([noMkt.scoring.n, noMkt.scoring.model.brier, noMkt.flat.n], [0, null, 40]);
  // Voids count nowhere; picks without a price are left out of the flat-unit figures.
  const mixed = summarize(fortyPlays().map((p, i) => (i < 5 ? { ...p, result: 'void', status: 'void', pl: 0 } : i < 10 ? { ...p, sidePrice: null, pl: null } : p)), {}, NOW).overall.forward;
  assert.deepEqual([mixed.scoring.n, mixed.flat.n, mixed.clv.n], [35, 30, 35]);
  const empty = forwardStats();
  assert.deepEqual([empty.scoring.n, empty.flat.n, empty.drawdown.maxUnits], [0, 0, null]);
});

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------
const leg = (o) => ({ player: 'Quarter Back', playerId: 'Q', gameId: 'G2', marketKey: 'passYds', line: 190.5, side: 'over', ...o });
const SIX = [leg(), leg({ marketKey: 'passTD', line: 0.5 }), leg({ marketKey: 'rushYds', line: 10.5 }), leg({ marketKey: 'passAtt', line: 0.5, side: 'under' }), leg({ marketKey: 'passCmp', line: 0.5, side: 'under' }), leg({ marketKey: 'passInt', line: 0.5, side: 'under' })];
const PAYOUT = { asOf: '2026-12-20', source: 'entry slip', table: { 6: 25, 5: 2, 4: 0.4 }, reduced: { 5: { 5: 10, 4: 2, 3: 0.4 } } };
const own = (o = {}) => ({ name: 'Own', platform: 'PrizePicks', entryType: 'flex', stake: 2, payout: PAYOUT, legs: SIX, ...o });

test('entries: an entry that stores its payout table is paid from it; per-leg settlement is win / loss / tie / dnp', () => {
  const h = { nfl: nflHistory(200, { rc: 1, np: { z: [], x: ['W'] } }) };
  let e = gradeEntry(own(), 'nfl', h);
  assert.deepEqual([e.status, e.hits, e.multiplier, e.returnUnits, e.stake, e.payoutBasis], ['graded', 6, 25, 48, 2, 'entry payout table']); // 2 x (25 - 1)
  assert.deepEqual(e.payoutTable, { id: 'entry:PrizePicks:flex:2026-12-20', asOf: '2026-12-20', source: 'entry slip' });
  assert.deepEqual([e.platform, e.entryType, e.flexMultiplier, e.powerMultiplier, e.manual], ['PrizePicks', 'flex', null, null, null]);
  assert.equal(e.breakEvenLeg, 0.5420596997070077); // solved from THIS entry's table
  assert.ok(e.legs.every((l) => l.settlement === 'win' && l.basis === 'line'));
  // Two misses: 4 of 6 pays 0.4x, a loss of 60% of the stake.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 4), leg({ marketKey: 'passCmp', line: 0.5 }), leg({ marketKey: 'passInt', line: 0.5 })] }), 'nfl', h);
  assert.deepEqual([e.hits, e.misses, e.multiplier, e.returnUnits], [4, 2, 0.4, -1.2]);
  assert.deepEqual(e.legs.slice(4).map((l) => l.settlement), ['loss', 'loss']);
  // Three misses: nothing back.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 3), leg({ line: 300.5 }), leg({ marketKey: 'passCmp', line: 0.5 }), leg({ marketKey: 'passInt', line: 0.5 })] }), 'nfl', h);
  assert.deepEqual([e.hits, e.multiplier, e.returnUnits], [3, 0, -2]);
  // A did-not-play leg: the entry is paid from the table it stores for five live picks.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 5), leg({ playerId: 'W', marketKey: 'rec', line: 2.5 })] }), 'nfl', h);
  assert.deepEqual([e.status, e.hits, e.dnps, e.ties, e.multiplier, e.returnUnits, e.payoutBasis], ['graded', 5, 1, 0, 10, 18, 'entry payout table, reduced to 5 picks']);
  assert.deepEqual([e.legs[5].settlement, e.legs[5].basis], ['dnp', 'dnp']);
  // A tie (landed on the line) shrinks it the same way.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 5), leg({ line: 200 })] }), 'nfl', h);
  assert.deepEqual([e.ties, e.legs[5].settlement, e.multiplier, e.returnUnits], [1, 'tie', 10, 18]);
  // Two legs out and no table stored for four picks: needs manual check, and no return is guessed.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 4), leg({ line: 200 }), leg({ playerId: 'W', marketKey: 'rec', line: 2.5 })] }), 'nfl', h);
  assert.deepEqual([e.status, e.multiplier, e.returnUnits], ['needs manual check', null, null]);
  assert.match(e.manual, /left 4 live picks and the entry does not store the table/);
  // Unknown participation is a dnp-style reboot too (never a zero), and says why.
  e = gradeEntry(own({ legs: [...SIX.slice(0, 5), leg({ playerId: 'W', marketKey: 'rec', line: 2.5, side: 'under' })] }), 'nfl', { nfl: nflHistory() });
  assert.deepEqual([e.legs[5].settlement, e.legs[5].basis], ['dnp', 'unknown']);
  assert.match(e.legs[5].note, /^Not confirmed/);
  // Pending legs keep it pending.
  assert.equal(gradeEntry(own({ legs: [...SIX.slice(0, 5), leg({ gameId: 'G9' })] }), 'nfl', h).status, 'pending');
  // A stake that is missing or nonsense counts as 1 unit.
  assert.equal(gradeEntry(own({ stake: undefined }), 'nfl', h).returnUnits, 24);
});

test('entries without a stored table: labelled "assumed payout table" with the table version, and no return figure', () => {
  const h = { nfl: nflHistory() };
  const e = gradeEntry({ name: 'Old', legs: SIX }, 'nfl', h);
  assert.deepEqual([e.status, e.payoutBasis, e.flexMultiplier, e.powerMultiplier, e.multiplier, e.returnUnits, e.breakEvenLeg], ['graded', 'assumed payout table', 25, 37.5, null, null, null]);
  assert.deepEqual(e.payoutTable, { id: ASSUMED_TABLE.id, asOf: '2026-12-20', source: 'assumed (the entry stores no payout table)' });
  assert.equal(ASSUMED_TABLE.id, 'assumed-prizepicks-6pick-2026-12');
  assert.equal(BREAK_EVEN, 0.5420596997070077);
  // An empty or malformed table is not a table.
  assert.equal(gradeEntry({ name: 'Bad', payout: { table: { x: 'y' } }, legs: SIX }, 'nfl', h).payoutBasis, 'assumed payout table');
});

test('entry-level returns are reported apart from leg accuracy', () => {
  const h = { nfl: nflHistory(200, { rc: 1, np: { z: [], x: ['W'] } }) };
  const entries = [
    gradeEntry(own(), 'nfl', h), // +48 on 2
    gradeEntry(own({ stake: 1, legs: [...SIX.slice(0, 4), leg({ marketKey: 'passCmp', line: 0.5 }), leg({ marketKey: 'passInt', line: 0.5 })] }), 'nfl', h), // -0.6 on 1
    gradeEntry(own({ legs: [...SIX.slice(0, 4), leg({ line: 200 }), leg({ playerId: 'W', marketKey: 'rec', line: 2.5 })] }), 'nfl', h), // needs manual check
    gradeEntry(own({ legs: [...SIX.slice(0, 5), leg({ gameId: 'G9' })] }), 'nfl', h), // pending
    gradeEntry({ name: 'Old', legs: SIX }, 'nfl', h), // assumed table
  ];
  const s = entrySummary(entries);
  assert.deepEqual([s.entries, s.pending, s.needsManualCheck], [5, 1, 1]);
  assert.deepEqual([s.assumedTable.entries, s.assumedTable.table], [1, 'assumed-prizepicks-6pick-2026-12']);
  assert.deepEqual([s.ownTable.entries, s.ownTable.settled, s.ownTable.unitsStaked, s.ownTable.unitsReturned, s.ownTable.roi, s.ownTable.enough], [4, 2, 3, 47.4, 15.8, false]);
  assert.match(s.ownTable.note, /too few to judge \(2 of the 30 needed\)/);
  assert.match(s.note, /separately from leg accuracy/);
});

test('the picks files already in the repository still grade, all under the assumed table', async () => {
  const entries = await gradeEntryFiles(join(ROOT, 'picks'), {});
  assert.ok(entries.length > 0);
  assert.ok(entries.every((e) => e.payoutBasis === 'assumed payout table' && e.payoutTable.id === ASSUMED_TABLE.id && e.returnUnits === null));
});

// ---------------------------------------------------------------------------
// The file: revision, seal, labels, older rows
// ---------------------------------------------------------------------------
test('every write raises the revision and seals the file; the summary carries the break-even and sample-size figures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  await mkdir(join(dir, 'picks'));
  await writeFile(join(dir, 'nfl.json'), JSON.stringify(rawHistory()));
  const one = (await runTrack({ dataDir: dir, picksDir: join(dir, 'picks'), now: AFTER, leagues: ['nfl'] })).out;
  assert.deepEqual([one.rev, one.writtenAt, one.schema, one.modelVersion], [1, new Date(AFTER).toISOString(), SCHEMA, MODEL_VERSION]);
  assert.equal(one.hash, ledgerSeal(one));
  const disk1 = JSON.parse(await readFile(join(dir, 'track.json'), 'utf8'));
  assert.equal(ledgerIntegrity(disk1), 'ok');
  const two = (await runTrack({ dataDir: dir, picksDir: join(dir, 'picks'), now: AFTER + H, leagues: ['nfl'] })).out;
  assert.equal(two.rev, 2);
  assert.notEqual(two.hash, one.hash);
  assert.equal(ledgerIntegrity(JSON.parse(await readFile(join(dir, 'track.json'), 'utf8'))), 'ok');
  // A file from before revisions existed continues at 1.
  await writeFile(join(dir, 'track.json'), JSON.stringify({ plays: [], daily: {} }));
  assert.equal((await runTrack({ dataDir: dir, picksDir: join(dir, 'picks'), now: AFTER + 2 * H, leagues: ['nfl'] })).out.rev, 1);
  assert.equal(two.breakEven, 0.5420596997070077);
  assert.deepEqual(two.needed, { target: 0.56, oneSided: 4757, twoSided: 6041, alpha: 0.05, power: 0.8, note: 'Independent picks; correlated picks need more.' });
  assert.match(two.rules.sample, /about 4,757 independent picks \(one-sided 5% test, 80% power\) or 6,041 \(two-sided\)/);
  assert.match(two.rules.sample, /move together, so the real number is higher/);
  assert.match(two.rules.accuracy, /54\.206% per leg/);
  assert.equal(two.testing, FORWARD_LABEL);
  assert.match(two.rules.forward, /Nothing here is a backtest/);
  assert.equal(two.summary.overall.forward.scoring.note, 'too few to judge (0 of the 30 needed)');
  assert.deepEqual([two.entrySummary.entries, two.entrySummary.ownTable.entries], [0, 0]);
});

test('older rows load unchanged: what they did not record stays unknown, never filled in', () => {
  const v2 = { key: 'nfl|G2|Q|passYds', v: 2, league: 'nfl', kind: 'staked', gameId: 'G2', start: START, playerId: 'Q', group: 'all', marketKey: 'passYds', line: 225.5, side: 'under', price: -110, book: 'DraftKings', units: 1, prob: 0.58, recordedAt: '2026-12-20T11:00:00.000Z', result: 'win', actual: 200, profit: 0.9091 };
  const m = migratePlay(v2);
  assert.deepEqual([m.v, m.platform, m.sidePrice, m.status], [2, 'DraftKings', -110, 'settled']); // only what the row itself states
  near(m.pl, 0.9091, 1e-4);
  assert.match(m.pid, /^pr_/);
  assert.deepEqual([m.mv, m.overPrice, m.underPrice, m.nvProb, m.priceAt, m.closeLine, m.clvLine, m.basis], [null, null, null, null, null, null, null, null]);
  const lean = migratePlay({ ...v2, kind: 'lean', price: null, book: null, units: 0, result: 'pending', actual: null, profit: null });
  assert.deepEqual([lean.platform, lean.sidePrice, lean.status, lean.pl], [null, null, 'open', null]);
  // They are counted in the record as before, and simply absent from the figures they have no data for.
  const s = summarize([m], {}, NOW).overall;
  assert.deepEqual([s.all.wins, s.forward.scoring.n, s.forward.flat.n, s.forward.clv.n], [1, 0, 1, 0]);
});
