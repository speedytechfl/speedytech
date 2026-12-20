// INTERNAL model lab: compares shadow models on the private research archive.
// Nothing here is shown to customers and nothing here may be written under site/.
//
// PROMOTION CRITERIA (fixed before any result is looked at; printed at the top of every report):
//   1. The model was REGISTERED (registry.json in the private archive) before it was evaluated,
//      with its definition, primary metric, eligible universe, forward start date and minimum sample.
//   2. Only predictions on or after its forward start date count (its forward period). Anything
//      earlier is exploratory, is labelled so, and can never justify a promotion.
//   3. On the forward period it has at least its minimum sample of settled first-predictions
//      (one per event-market) on the common eligible universe.
//   4. It beats the no-vig market baseline on LOG LOSS, with the game-cluster bootstrap 95%
//      interval of (model - market) entirely below zero.
//   5. That still holds after a Holm correction across EVERY model ever registered (retired
//      ones included), so trying many models cannot manufacture a winner.
//   Never promote on ROI, on win rate, or on a streak. They are reported for context only.
import { readJson } from './http.mjs';
import { join } from 'node:path';
import { brier, logLoss, logLossOne, calibration, maxDrawdown, flatProfit, clvLine, clusterBootstrap, holm } from './stats.mjs';
import { firstPredictions, readEvents, listMonths } from './archive.mjs';

export const MODELS = ['raw', 'pub', 'mkt', 'p20', 'p40'];
export const BASELINE = 'mkt';
export const CRITERIA = [
  'Registered before evaluation (definition, primary metric, universe, forward start, minimum sample).',
  'Judged only on its forward period (predictions on or after its forward start date); earlier results are exploratory.',
  'At least its minimum sample of settled first-predictions (one per event-market) on the common eligible universe.',
  'Beats the no-vig market baseline on log loss: game-cluster bootstrap 95% interval of (model - market) entirely below zero.',
  'Still significant after a Holm correction across every model ever registered.',
  'Never promoted on ROI, win rate or a streak.',
];

/** Settled first-predictions with a 0/1 outcome for the over at the recorded line (pushes and voids are not outcomes). */
export function universe(events) {
  const all = firstPredictions(events).filter((p) => p.elig !== false);
  const settled = all.filter((p) => p.settlement?.status === 'settled' && Number.isFinite(p.settlement.actual) && p.settlement.actual !== p.line)
    .map((p) => ({ ...p, y: p.settlement.actual > p.line ? 1 : 0 }));
  return { offered: all.length, settled };
}

/** Flat 1 unit on the side the model favours, at that side's recorded price. null = no bet (no price, or exactly 50%). */
function betOf(p, prob) {
  if (prob === null || prob === 0.5) return null;
  const side = prob > 0.5 ? 'over' : 'under', price = side === 'over' ? p.over : p.under;
  const pl = flatProfit((side === 'over') === (p.y === 1) ? 'win' : 'loss', price);
  if (pl === null) return null;
  return { pl, clv: p.close && !p.close.missing ? clvLine(side, p.line, p.close.line) : null };
}

/** Metrics of one model on a list of universe rows. */
export function scoreModel(rows, id, { reps = 1000, seed = 1 } = {}) {
  const have = rows.filter((p) => Number.isFinite(p.shadow?.[id]));
  const pairs = have.map((p) => [p.shadow[id], p.y]);
  const bets = have.map((p) => ({ p, b: betOf(p, p.shadow[id]) })).filter((x) => x.b);
  const clvs = bets.map((x) => x.b.clv).filter((v) => v !== null);
  const boot = (stat) => clusterBootstrap(have, (p) => `${p.league}|${p.gameId}`, stat, { reps, seed });
  const ci = (b) => (b.low === null ? null : [b.low, b.high]);
  const roiStat = (xs) => { const bs = xs.map((p) => betOf(p, p.shadow[id])).filter(Boolean); return bs.length ? bs.reduce((s, b) => s + b.pl, 0) / bs.length : null; };
  return {
    id, n: have.length, games: new Set(have.map((p) => `${p.league}|${p.gameId}`)).size,
    brier: brier(pairs), brierCI: ci(boot((xs) => brier(xs.map((p) => [p.shadow[id], p.y])))),
    logLoss: logLoss(pairs), logLossCI: ci(boot((xs) => logLoss(xs.map((p) => [p.shadow[id], p.y])))),
    calibration: calibration(pairs),
    bets: bets.length, roi: bets.length ? bets.reduce((s, x) => s + x.b.pl, 0) / bets.length : null, roiCI: bets.length ? ci(boot(roiStat)) : null,
    clvN: clvs.length, clvAvg: clvs.length ? clvs.reduce((s, v) => s + v, 0) / clvs.length : null,
    maxDrawdown: bets.length ? maxDrawdown(bets.map((x) => x.b.pl)) : null,
  };
}

/**
 * The whole report as data. registry: the archive's registry.json (or null).
 * Coverage and abstention are over the eligible settled universe; every metric is on the
 * COMMON subset (rows where the baseline and every compared model give a probability),
 * so all models are scored on identical predictions with identical timestamps.
 */
export function labReport(events, registry = null, { reps = 1000, seed = 1, alpha = 0.05 } = {}) {
  const { offered, settled } = universe(events);
  const registered = new Map((registry?.models || []).map((m) => [m.id, m]));
  const cover = Object.fromEntries(MODELS.map((id) => { const n = settled.filter((p) => Number.isFinite(p.shadow?.[id])).length; return [id, { n, coverage: settled.length ? n / settled.length : null, abstention: settled.length ? 1 - n / settled.length : null }]; }));
  const common = settled.filter((p) => MODELS.every((id) => Number.isFinite(p.shadow?.[id])));
  const models = MODELS.map((id) => ({ ...scoreModel(common, id, { reps, seed }), registered: registered.has(id), baseline: id === BASELINE }));
  // Primary test per registered model, on ITS forward period only.
  const tests = [];
  for (const m of registry?.models || []) {
    if (m.id === BASELINE || !MODELS.includes(m.id)) { tests.push({ id: m.id, status: m.status || 'registered', n: 0, delta: null, low: null, high: null, p: null, minSample: m.minSample ?? null, forwardFrom: m.forwardFrom ?? null, exploratoryN: 0, note: MODELS.includes(m.id) ? 'baseline' : 'no stored probabilities under this id' }); continue; }
    const from = m.forwardFrom || '9999-12-31';
    const fwd = common.filter((p) => p.t.slice(0, 10) >= from), exploratory = common.length - fwd.length;
    const delta = (xs) => (xs.length ? xs.reduce((s, p) => s + logLossOne(p.shadow[m.id], p.y) - logLossOne(p.shadow[BASELINE], p.y), 0) / xs.length : null);
    const b = clusterBootstrap(fwd, (p) => `${p.league}|${p.gameId}`, delta, { reps, seed });
    tests.push({ id: m.id, status: m.status || 'registered', n: fwd.length, games: b.clusters, delta: b.estimate, low: b.low, high: b.high, p: b.p, minSample: m.minSample ?? null, forwardFrom: m.forwardFrom ?? null, exploratoryN: exploratory });
  }
  // Every model ever registered counts as one comparison; one that cannot be tested yet enters as p = 1.
  const everRegistered = (registry?.models || []).filter((m) => m.id !== BASELINE).length;
  const adj = holm(tests.filter((t) => t.note !== 'baseline').map((t) => ({ id: t.id, p: Number.isFinite(t.p) ? t.p : 1 })), alpha);
  for (const t of tests) {
    const scale = adj.find((x) => x.id === t.id)?.adjusted ?? null;
    t.adjusted = scale;
    const reasons = [];
    if (t.note === 'baseline') reasons.push('it is the baseline');
    if (!(t.n >= (t.minSample ?? Infinity))) reasons.push(`forward sample ${t.n} is under its minimum of ${t.minSample ?? 'unset'}`);
    if (!(t.high !== null && t.high < 0)) reasons.push('the bootstrap interval of (model - market) log loss does not lie below zero');
    if (!(scale !== null && scale < alpha)) reasons.push('not significant after the Holm correction');
    t.promote = reasons.length === 0;
    t.reasons = reasons;
  }
  return { generatedFrom: events.length, offered, settled: settled.length, common: common.length, coverage: cover, models, tests, everRegistered, alpha, reps, seed, unregistered: MODELS.filter((id) => id !== BASELINE && !registered.has(id)) };
}

const f = (x, d = 4) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : x.toFixed(d));
const pc = (x) => (x === null || x === undefined ? '-' : `${(x * 100).toFixed(1)}%`);
const iv = (ci, d = 4) => (ci ? `[${f(ci[0], d)}, ${f(ci[1], d)}]` : '[-]');

/** The report as text (for the owner's terminal or the private repository; never for a public log). */
export function labText(r) {
  const L = ['MODEL LAB (internal). Forward-tested on the private research archive; no backtest.', '', 'Promotion criteria (fixed in advance):', ...CRITERIA.map((c, i) => `  ${i + 1}. ${c}`), '',
    `Universe: ${r.offered} eligible event-markets offered (first prediction each; the same prop on several platforms counts once); ${r.settled} settled win/loss; ${r.common} on the common subset where every model and the market give a probability.`,
    `Intervals: 95% percentile intervals from a cluster bootstrap that resamples whole GAMES (${r.reps} resamples, seed ${r.seed}), because picks in one game are not independent.`, '',
    'Coverage on the eligible settled universe:', ...Object.entries(r.coverage).map(([id, c]) => `  ${id.padEnd(4)} gives a probability on ${c.n} (${pc(c.coverage)}); abstains on ${pc(c.abstention)}`), '',
    'Metrics on the common subset (identical predictions and timestamps for every model):'];
  for (const m of r.models) {
    L.push(`  ${m.id.padEnd(4)}${m.baseline ? ' (baseline)' : m.registered ? '' : ' (NOT REGISTERED: exploratory only)'}  n=${m.n} in ${m.games} games`);
    L.push(`        Brier ${f(m.brier)} ${iv(m.brierCI)}   log loss ${f(m.logLoss)} ${iv(m.logLossCI)}`);
    L.push(`        flat-unit ROI ${pc(m.roi)} ${m.roiCI ? `[${pc(m.roiCI[0])}, ${pc(m.roiCI[1])}]` : '[-]'} on ${m.bets} priced bets   avg CLV ${f(m.clvAvg, 3)} line units (n=${m.clvN})   max drawdown ${f(m.maxDrawdown, 2)}u`);
    L.push(`        calibration: ${m.calibration.filter((b) => b.n).map((b) => `${b.bucket}: said ${pc(b.predicted)}, was ${pc(b.actual)} (n=${b.n})`).join('; ') || '-'}`);
  }
  L.push('', `Primary test (log loss minus market, forward period only). Models ever registered: ${r.everRegistered}. Holm correction at ${r.alpha}.`);
  if (!r.tests.length) L.push('  No registry found: every result above is exploratory and nothing can be promoted.');
  for (const t of r.tests) {
    L.push(`  ${t.id.padEnd(4)} forward from ${t.forwardFrom ?? '-'}: n=${t.n} (minimum ${t.minSample ?? '-'}), exploratory rows before that date: ${t.exploratoryN}; delta ${f(t.delta)} [${f(t.low)}, ${f(t.high)}], bootstrap p=${f(t.p, 3)}, Holm-adjusted p=${f(t.adjusted, 3)}`);
    L.push(`        ${t.promote ? 'PROMOTE: every criterion holds.' : `do not promote: ${t.reasons.join('; ')}.`}`);
  }
  if (r.unregistered.length) L.push('', `Not registered (exploratory, can never be promoted from these results): ${r.unregistered.join(', ')}`);
  return L.join('\n');
}

export async function loadLab(dir) {
  const months = await listMonths(dir);
  return { events: await readEvents(dir, months), registry: await readJson(join(dir, 'registry.json')), months };
}
