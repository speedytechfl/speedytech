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

/**
 * Bet size in units (1 unit = 1% of bankroll) from fractional Kelly.
 * Quarter Kelly by default, capped, rounded to quarter units; anything
 * smaller than a quarter unit, or any bet without positive EV, is a pass.
 */
export function sizing(prob, american, { fraction = 0.25, cap = 2 } = {}) {
  const ev = expectedValue(prob, american);
  if (!Number.isFinite(ev)) return null;
  const raw = kellyFraction(prob, american) * fraction * 100;
  const units = ev > 0 ? Math.min(cap, Math.round(raw * 4) / 4) : 0;
  return { ev, units, breakEven: americanToImplied(american), winPerUnit: americanToDecimal(american) - 1 };
}

/**
 * Two-sided position: back the over at one price and the under at another.
 * Stakes are split so both outcomes return the same amount.
 * margin < 0 means a guaranteed profit (arbitrage) when both bets are on the same line.
 */
export function arbStakes(overAmerican, underAmerican, total = 100) {
  const a = americanToDecimal(overAmerican), b = americanToDecimal(underAmerican);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(total > 0)) return null;
  const inv = 1 / a + 1 / b;
  const stakeOver = total * (1 / a) / inv, stakeUnder = total * (1 / b) / inv;
  const payout = total / inv; // returned whichever single side wins
  return { isArb: inv < 1, margin: inv - 1, stakeOver, stakeUnder, payout, profit: payout - total, roi: payout / total - 1, middlePayout: stakeOver * a + stakeUnder * b - total };
}

/**
 * Scan one player/market across books and lines.
 * lines: [{ line, books: [{ b, o, u }] }]
 * Arbitrage: over and under on the SAME line at different books that together cost < 100%.
 * Middle: over a LOWER line and under a HIGHER line; both win if the result lands between.
 */
export function scanMarket(lines) {
  const overs = [], unders = [];
  for (const l of lines) for (const q of l.books) {
    if (Number.isFinite(americanToDecimal(q.o))) overs.push({ line: l.line, book: q.b, price: Number(q.o) });
    if (Number.isFinite(americanToDecimal(q.u))) unders.push({ line: l.line, book: q.b, price: Number(q.u) });
  }
  const arbs = [], middles = [];
  for (const o of overs) for (const u of unders) {
    if (o.book === u.book || u.line < o.line) continue;
    const s = arbStakes(o.price, u.price, 100);
    if (u.line === o.line) { if (s.isArb) arbs.push({ over: o, under: u, ...s }); }
    else middles.push({ over: o, under: u, window: [o.line, u.line], ...s });
  }
  arbs.sort((x, y) => y.roi - x.roi);
  middles.sort((x, y) => y.roi - x.roi || (y.window[1] - y.window[0]) - (x.window[1] - x.window[0]));
  return { arbs, middles };
}

// ---------------------------------------------------------------------------
// Lean helpers (pure). Used by the "why" engine in data.js.
// ---------------------------------------------------------------------------

/** The single lean for a prop: the weighted reason score against a fixed threshold. */
export const LEAN_THRESHOLD = 1.5;
export function verdictOf(score, threshold = LEAN_THRESHOLD) {
  return score >= threshold ? 'over' : score <= -threshold ? 'under' : 'none';
}

/**
 * Does a lean have enough behind it to be shown as a pick?
 * raw: the verdict of the score alone ('over' | 'under' | 'none').
 * graded / hits: the season record against this line (pushes left out).
 * reasons: [{ key, label, dir, weight }].
 * A lean is held back (verdict 'none', with the reason in `held`) when
 *  - fewer than MIN_VERDICT_GAMES graded games stand behind it, or
 *  - only one counted reason points its way, unless that one reason is the season
 *    record itself and its 95% Wilson interval sits wholly on that side of 50%, or
 *  - the estimated chance of that side (pSide, when known) is under 50%: a lean must
 *    never contradict the probability shown beside it.
 */
export const MIN_VERDICT_GAMES = 8;
export function supportedVerdict(raw, { graded = 0, hits = 0, reasons = [], pSide = null } = {}) {
  if (raw !== 'over' && raw !== 'under') return { verdict: 'none', held: null };
  const want = raw === 'over' ? 1 : -1;
  if (graded < MIN_VERDICT_GAMES) {
    return { verdict: 'none', held: `The reasons add up to the ${raw}, but only ${graded} game${graded === 1 ? '' : 's'} this season can be judged against this line. That is too few to call a side, so no pick is given.` };
  }
  if (Number.isFinite(pSide) && pSide < 0.5) {
    return { verdict: 'none', held: `The reasons add up to the ${raw}, but his season record against this line puts the estimated chance of the ${raw} at ${Math.round(pSide * 100)}%, under 50-50. The two disagree, so no pick is given.` };
  }
  const agree = reasons.filter((x) => x.dir === want && x.weight > 0);
  if (agree.length >= 2) return { verdict: raw, held: null };
  const lone = agree[0];
  if (lone && lone.key === 'season') {
    const ci = wilsonInterval(hits, graded);
    if (ci && (want > 0 ? ci.low > 0.5 : ci.high < 0.5)) return { verdict: raw, held: null };
    return { verdict: 'none', held: `Only the season record points to the ${raw} and nothing else backs it up. ${hits} of ${graded} is not far enough from 50-50 to stand on its own, so no pick is given.` };
  }
  return { verdict: 'none', held: `Only one reason points to the ${raw}${lone ? ` (${lone.label})` : ''} and nothing else backs it up, so no pick is given.` };
}

/**
 * Is `later` on the calendar day after `earlier`? Used for back-to-backs: a 1 PM game
 * followed by a 7:30 PM game the next day is one (30.5 hours apart), a 10:30 PM game
 * followed by a noon game two days later is not (37.5 hours). Days are counted in
 * US Pacific standard time, where no NBA game crosses midnight.
 */
export function isNextDay(earlier, later) {
  const day = (d) => Math.floor((Date.parse(d) - 8 * 3600000) / 86400000);
  const a = day(earlier), b = day(later);
  return Number.isFinite(a) && Number.isFinite(b) && b - a === 1;
}

/**
 * A trend ("he does less on the road", "his last 5 are down") is measured against the
 * player's own average, not against the line. It may only count for a side when the
 * games behind it did not clearly land on the OTHER side of the line: a dip that still
 * cleared the line in 6 of 8 is not a reason to take the under.
 * trend: +1 / -1 / 0. Returns the trend, or 0 when those games went the other way
 * 60% of the time or more (the same bar the season record has to clear to count).
 */
export function confirmDir(trend, hits, misses, bar = 0.6) {
  if (!trend) return 0;
  const n = hits + misses;
  if (n === 0) return 0;
  const over = hits / n;
  if (trend > 0) return 1 - over >= bar - 1e-9 ? 0 : 1;
  return over >= bar - 1e-9 ? 0 : -1;
}

/**
 * Line movement since the open. A move says the market changed its expectation; the
 * current line already contains that, so a move is context, never a reason for a side.
 * sharp = moved by 10% or more of the opening number.
 */
export function lineMove(open, line, sharpAt = 0.1) {
  const o = num(open), l = num(line);
  if (!Number.isFinite(o) || !Number.isFinite(l) || o === l || o <= 0) return null;
  const pct = (l - o) / o;
  return { open: o, line: l, up: l > o, pct, sharp: Math.abs(pct) >= sharpAt - 1e-9 };
}

/**
 * Is this game too small a workload to say anything about a normal game?
 * usage: this game's workload (pass attempts for a quarterback, targets + carries otherwise).
 * typical: his median workload across the season.
 * A quarterback who usually throws 15+ times: fewer than 10 attempts, or under 40% of typical.
 * Anyone else who usually gets 4+ looks: a game with none at all.
 */
export function isLowUsage(kind, usage, typical) {
  const u = num(usage), t = num(typical);
  if (!Number.isFinite(u) || !Number.isFinite(t)) return false;
  if (kind === 'qb') return t >= 15 && u < Math.max(10, 0.4 * t);
  return t >= 4 && u === 0;
}
