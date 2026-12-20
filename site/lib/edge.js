// Core betting math. Pure functions, no dependencies. Shared by the data
// pipeline (Node) and the dashboard (browser).

// Number() turns null and '' into 0, which would count a missing game as a real
// zero. Treat anything that is not an actual number as missing instead.
const num = (raw) => (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean' ? NaN : Number(raw));

/** American odds -> decimal odds. +150 -> 2.5, -200 -> 1.5 */
export function americanToDecimal(american) {
  const a = num(american);
  if (!Number.isFinite(a) || a === 0 || Math.abs(a) < 100) return NaN;
  return a > 0 ? 1 + a / 100 : 1 + 100 / -a;
}

/** American odds -> implied probability INCLUDING the book's margin (vig). */
export function americanToImplied(american) {
  const d = americanToDecimal(american);
  return Number.isFinite(d) ? 1 / d : NaN;
}

/** Probability (0-1, exclusive) -> fair American odds, rounded to integer. */
export function probToAmerican(p) {
  if (!(p > 0 && p < 1)) return NaN;
  const a = p >= 0.5 ? (-100 * p) / (1 - p) : (100 * (1 - p)) / p;
  return Math.round(a);
}

/**
 * Remove the vig from a two-way market (multiplicative / proportional method).
 * Returns the no-vig probabilities for each side plus the book's hold.
 */
export function devigTwoWay(americanA, americanB) {
  const a = americanToImplied(americanA);
  const b = americanToImplied(americanB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const total = a + b;
  return { a: a / total, b: b / total, hold: total - 1 };
}

/** Expected profit per 1 unit staked, given a true win probability. */
export function expectedValue(prob, american) {
  const d = americanToDecimal(american);
  if (!Number.isFinite(d) || !(prob >= 0 && prob <= 1)) return NaN;
  return prob * (d - 1) - (1 - prob);
}

/** Full-Kelly fraction of bankroll. Never negative (0 = no bet). */
export function kellyFraction(prob, american) {
  const d = americanToDecimal(american);
  if (!Number.isFinite(d) || !(prob >= 0 && prob <= 1)) return NaN;
  const b = d - 1;
  return Math.max(0, (prob * b - (1 - prob)) / b);
}

/**
 * How often a list of game results cleared a line.
 * Pushes (value exactly on the line) are counted separately and excluded from
 * the rate, matching how sportsbooks grade them.
 */
export function hitRate(values, line, side = 'over') {
  let hits = 0, misses = 0, pushes = 0;
  for (const raw of values) {
    const v = num(raw);
    if (!Number.isFinite(v)) continue;
    if (v === line) pushes++;
    else if ((side === 'over') === (v > line)) hits++;
    else misses++;
  }
  const graded = hits + misses;
  return { hits, misses, pushes, games: graded + pushes, rate: graded ? hits / graded : null };
}

/**
 * Current streak, values ordered most-recent-first.
 * Returns e.g. { side: 'over', length: 4 }. A push ends the streak.
 */
export function currentStreak(values, line) {
  let side = null, length = 0;
  for (const raw of values) {
    const v = num(raw);
    if (!Number.isFinite(v) || v === line) break;
    const s = v > line ? 'over' : 'under';
    if (side === null) side = s;
    if (s !== side) break;
    length++;
  }
  return { side, length };
}

export function mean(values) {
  const v = values.map(num).filter(Number.isFinite);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}

export function median(values) {
  const v = values.map(num).filter(Number.isFinite).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * Wilson score interval for a hit rate. Small samples give wide intervals;
 * the lower bound is the honest "at least this good" number.
 */
export function wilsonInterval(hits, n, z = 1.96) {
  if (!n) return null;
  const p = hits / n, z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/**
 * Line shopping across books for one two-way market at one line.
 * quotes: [{ book, over, under }] in American odds (either side may be null).
 * Fair probability = average of each two-sided book's no-vig probability.
 * Edge = EV of the best available price measured against that consensus.
 */
export function shopMarket(quotes) {
  const twoSided = [];
  let bestOver = null, bestUnder = null;
  for (const q of quotes) {
    const od = americanToDecimal(q.over), ud = americanToDecimal(q.under);
    if (Number.isFinite(od) && (!bestOver || od > bestOver.decimal))
      bestOver = { book: q.book, price: num(q.over), decimal: od };
    if (Number.isFinite(ud) && (!bestUnder || ud > bestUnder.decimal))
      bestUnder = { book: q.book, price: num(q.under), decimal: ud };
    const dv = devigTwoWay(q.over, q.under);
    if (dv) twoSided.push(dv);
  }
  if (!twoSided.length) return { books: 0, fairOver: null, fairUnder: null, bestOver, bestUnder, evOver: null, evUnder: null };
  const fairOver = twoSided.reduce((s, d) => s + d.a, 0) / twoSided.length;
  const fairUnder = 1 - fairOver;
  return {
    books: twoSided.length,
    fairOver, fairUnder,
    bestOver, bestUnder,
    evOver: bestOver ? expectedValue(fairOver, bestOver.price) : null,
    evUnder: bestUnder ? expectedValue(fairUnder, bestUnder.price) : null,
    // If the best over and best under together imply < 100%, it is an arbitrage.
    arbitrage: bestOver && bestUnder ? 1 / bestOver.decimal + 1 / bestUnder.decimal < 1 : false,
  };
}
