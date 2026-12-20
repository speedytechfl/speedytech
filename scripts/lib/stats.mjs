// Scoring and sample-size arithmetic for the track record and the internal model lab.
// Pure functions with known-answer tests (test/pipeline-stats.test.mjs). No I/O.

/** American odds -> decimal odds (stake included), or null when there is no usable price. */
export function decimalOdds(american) {
  if (!Number.isFinite(american) || Math.abs(american) < 100) return null;
  return american > 0 ? 1 + american / 100 : 1 + 100 / -american;
}

/** Implied probability of an American price, bookmaker margin still in it. */
export function impliedProb(american) {
  const d = decimalOdds(american);
  return d === null ? null : 1 / d;
}

/**
 * No-vig probabilities from a two-sided price (proportional method: each implied probability
 * divided by their sum). null unless BOTH prices exist: a one-sided price is never completed
 * with a guess, and no default such as -110 is ever assumed.
 */
export function noVig(overPrice, underPrice) {
  const a = impliedProb(overPrice), b = impliedProb(underPrice);
  if (a === null || b === null) return null;
  return { over: a / (a + b), under: b / (a + b), hold: a + b - 1 };
}

/**
 * Profit or loss of a flat 1-unit stake at an American price. The one staking assumption used
 * for every "units" figure outside the staked picks: win pays (decimal - 1), loss costs 1,
 * push and void return the stake (0). null when there was no price or no result yet.
 */
export function flatProfit(result, price) {
  const d = decimalOdds(price);
  if (d === null) return null;
  if (result === 'win') return d - 1;
  if (result === 'loss') return -1;
  if (result === 'push' || result === 'void') return 0;
  return null;
}

/** Mean squared error of probabilities against 0/1 outcomes. pairs: [[p, y], ...]. Lower is better; 0.25 = always saying 50%. */
export function brier(pairs) {
  if (!pairs.length) return null;
  return pairs.reduce((s, [p, y]) => s + (p - y) ** 2, 0) / pairs.length;
}

/** Probabilities are clipped to [LOG_EPS, 1 - LOG_EPS] so one certain-and-wrong call cannot be infinite. */
export const LOG_EPS = 1e-6;
/** Mean negative log likelihood (natural log). Lower is better; ln 2 = 0.6931 = always saying 50%. */
export function logLoss(pairs) {
  if (!pairs.length) return null;
  return pairs.reduce((s, [p, y]) => s + logLossOne(p, y), 0) / pairs.length;
}
export function logLossOne(p, y) {
  const q = Math.min(1 - LOG_EPS, Math.max(LOG_EPS, p));
  return -(y ? Math.log(q) : Math.log(1 - q));
}

/** Calibration: for each probability bucket, how many, what was said on average, what happened. */
export const PROB_BUCKETS = [[0, 0.5, '<50'], [0.5, 0.55, '50-55'], [0.55, 0.6, '55-60'], [0.6, 0.65, '60-65'], [0.65, 1.0000001, '65+']];
export function calibration(pairs, buckets = PROB_BUCKETS) {
  return buckets.map(([lo, hi, label]) => {
    const in_ = pairs.filter(([p]) => p >= lo && p < hi);
    const n = in_.length;
    return { bucket: label, n, predicted: n ? in_.reduce((s, [p]) => s + p, 0) / n : null, actual: n ? in_.reduce((s, [, y]) => s + y, 0) / n : null };
  });
}

/**
 * Largest fall from a running peak of cumulative profit, in units (a positive number, 0 if it
 * never fell). The running total starts at 0, so an opening losing run counts.
 */
export function maxDrawdown(profits) {
  let total = 0, peak = 0, worst = 0;
  for (const x of profits) { total += x; if (total > peak) peak = total; if (peak - total > worst) worst = peak - total; }
  return worst;
}

/**
 * Closing line value in line units, signed so that positive is good for the pick:
 * an over taken at 24.5 that closes 25.5 is +1; an under taken at 24.5 that closes 25.5 is -1.
 */
export function clvLine(side, line, closeLine) {
  if (!Number.isFinite(line) || !Number.isFinite(closeLine) || (side !== 'over' && side !== 'under')) return null;
  return side === 'over' ? closeLine - line : line - closeLine;
}

/**
 * Closing line value in probability: the closing no-vig probability of the picked side minus
 * the no-vig probability when the pick was recorded. Only defined when both moments have a
 * two-sided price ON THE SAME LINE (a probability for a different line is a different bet).
 */
export function clvProb(side, rec, close) {
  if (!rec || !close || rec.line !== close.line) return null;
  const a = noVig(rec.over, rec.under), b = noVig(close.over, close.under);
  if (!a || !b || (side !== 'over' && side !== 'under')) return null;
  return b[side] - a[side];
}

// ---------------------------------------------------------------------------
// Break-even and sample size
// ---------------------------------------------------------------------------
const choose = (n, k) => { let c = 1; for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i; return c; };

/** Expected payout multiple of an n-leg entry when every leg wins with probability p (independent legs, no ties). table: { hits: multiple }. */
export function expectedMultiple(table, n, p) {
  let ev = 0;
  for (const [hits, mult] of Object.entries(table)) { const k = Number(hits); if (k >= 0 && k <= n) ev += choose(n, k) * p ** k * (1 - p) ** (n - k) * mult; }
  return ev;
}

/**
 * The leg win probability at which an n-leg entry returns exactly its stake on average
 * (equal, independent legs; no ties; the table as given). Bisection to full double precision.
 * 6-pick flex 25x / 2x / 0.4x -> 0.5420596997070077. null if the table can never break even.
 */
export function breakEvenLeg(table, n) {
  if (expectedMultiple(table, n, 1) < 1) return null;
  let lo = 0, hi = 1;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (expectedMultiple(table, n, mid) < 1) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

/** Inverse of the standard normal distribution function (Acklam's rational approximation, refined by one Halley step). */
export function normInv(p) {
  if (!(p > 0 && p < 1)) return p === 0 ? -Infinity : p === 1 ? Infinity : NaN;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  let x;
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else if (p > 1 - 0.02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else { const q = p - 0.5, r = q * q; x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
  const e = normCdf(x) - p, u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

/** Standard normal distribution function (erfc by a continued-fraction-free series accurate to ~1e-15 near the centre). */
export function normCdf(x) {
  // Abramowitz-Stegun 7.1.26 is too coarse for the Halley step; use the complementary error function by series/continued fraction.
  const z = Math.abs(x) / Math.SQRT2;
  let erfc;
  if (z < 3) {
    // erf by Taylor series
    let sum = z, term = z;
    for (let n = 1; n < 200; n++) { term *= (-z * z) / n; const add = term / (2 * n + 1); sum += add; if (Math.abs(add) < 1e-17) break; }
    erfc = 1 - (2 / Math.sqrt(Math.PI)) * sum;
  } else {
    // continued fraction for large z
    let f = 0;
    for (let n = 60; n >= 1; n--) f = (n / 2) / (z + f);
    erfc = Math.exp(-z * z) / (Math.sqrt(Math.PI) * (z + f));
  }
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}

/**
 * Independent picks needed to tell a true win rate p1 from a baseline p0 (normal approximation
 * to the binomial test): ((z_alpha * sqrt(p0 q0) + z_power * sqrt(p1 q1)) / (p1 - p0))^2.
 * Returns { raw, n } with n = ceil(raw). Picks on the same game or slate are correlated,
 * so a real ledger needs MORE than this, never fewer.
 */
export function sampleSize(p0, p1, { alpha = 0.05, power = 0.8, sides = 1 } = {}) {
  if (!(p0 > 0 && p0 < 1 && p1 > 0 && p1 < 1) || p0 === p1) return null;
  const za = normInv(1 - alpha / (sides === 2 ? 2 : 1)), zb = normInv(power);
  const raw = ((za * Math.sqrt(p0 * (1 - p0)) + zb * Math.sqrt(p1 * (1 - p1))) / (p1 - p0)) ** 2;
  return { raw, n: Math.ceil(raw) };
}

// ---------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------
/** Small seeded generator (mulberry32): the same seed always gives the same resamples. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Cluster bootstrap: resample whole clusters (games) with replacement, so picks from one game
 * rise and fall together as they do in life. items: any array; clusterOf: item -> cluster id;
 * statistic: (items) -> number | null. Returns { estimate, low, high, reps, clusters, p }, a
 * percentile interval, where p is the share of resamples with statistic >= 0 (a one-sided
 * bootstrap p-value for "the statistic is below zero").
 */
export function clusterBootstrap(items, clusterOf, statistic, { reps = 1000, seed = 1, level = 0.95 } = {}) {
  const groups = new Map();
  for (const it of items) { const k = clusterOf(it); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
  const clusters = [...groups.values()];
  const estimate = statistic(items);
  if (clusters.length < 2 || estimate === null) return { estimate, low: null, high: null, reps: 0, clusters: clusters.length, p: null };
  const rand = rng(seed), vals = [];
  for (let r = 0; r < reps; r++) {
    const sample = [];
    for (let i = 0; i < clusters.length; i++) sample.push(...clusters[Math.floor(rand() * clusters.length)]);
    const v = statistic(sample);
    if (v !== null && Number.isFinite(v)) vals.push(v);
  }
  vals.sort((x, y) => x - y);
  const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(f * vals.length)))];
  return { estimate, low: q((1 - level) / 2), high: q(1 - (1 - level) / 2), reps: vals.length, clusters: clusters.length, p: vals.length ? vals.filter((v) => v >= 0).length / vals.length : null };
}

/** Holm step-down correction. pvalues: [{ id, p }]. Returns [{ id, p, adjusted, reject }] at the given alpha, in the input order. */
export function holm(pvalues, alpha = 0.05) {
  const order = pvalues.map((x, i) => ({ ...x, i })).filter((x) => Number.isFinite(x.p)).sort((a, b) => a.p - b.p);
  const m = order.length;
  let running = 0, stop = false;
  const out = new Map();
  order.forEach((x, k) => {
    running = Math.max(running, Math.min(1, (m - k) * x.p));
    if (running > alpha) stop = true;
    out.set(x.i, { id: x.id, p: x.p, adjusted: running, reject: !stop });
  });
  return pvalues.map((x, i) => out.get(i) || { id: x.id, p: x.p ?? null, adjusted: null, reject: false });
}
