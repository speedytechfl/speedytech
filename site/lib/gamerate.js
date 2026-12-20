// Rates an upcoming game as favorable / mixed / unfavorable to bet player props
// on, with the reason for every point added or taken away. No DOM in here.
//
// "Favorable" means conditions are predictable: a close game where starters
// play their normal minutes, settled injury reports, calm weather, a stable
// line. "Unfavorable" means something can break a player's usual workload.
import { starRanks, STAR_COUNT, nightBefore } from './data.js';

const CFG = {
  nba: { blowout: 10.5, close: 4.5, highTotal: 232, lowTotal: 216, spreadMove: 2.5, totalMove: 4 },
  // The NFL "open" is the look-ahead number posted a week or more before kickoff, so a
  // few points of drift is routine (the median slate game moves 2.5 on the spread and 3
  // on the total). Only a move well beyond that is flagged.
  nfl: { blowout: 9.5, close: 3.5, highTotal: 48, lowTotal: 40, spreadMove: 5, totalMove: 6, staleOpen: true },
  mlb: { blowout: null, close: null, highTotal: 9.5, lowTotal: 7.5, spreadMove: null, totalMove: 1 },
};
const UNSETTLED = /question|doubt|day-to-day|game.time/i;
const OUT = /^out|suspen|reserve|injured list|\d+-day/i;
const BAD_WEATHER = /rain|snow|storm|wind|shower|sleet|blizzard/i;

/** Pure scoring. `inj` = [{ name, team, status, rank }] for the two teams' popular players. */
export function scoreGame(league, g, inj = [], b2b = []) {
  const c = CFG[league], o = g.odds, out = [];
  const add = (pts, text) => out.push({ pts, text });
  if (o && o.spread !== null && o.spread !== undefined && c.blowout) {
    const fav = o.spread < 0 ? g.home : g.away, by = Math.abs(o.spread);
    if (by >= c.blowout) add(-2, `${fav} favored by ${by}: blowout risk. ${league === 'nfl' ? 'The leader runs the ball late; passing numbers can stall.' : 'Starters may sit late.'}`);
    else if (by <= c.close) add(1, `Close game expected (${by === 0 ? 'pick’em' : `${fav} by ${by}`}): starters play full minutes.`);
    else add(0, `${fav} favored by ${by}: normal game expected.`);
  }
  if (o && o.total !== null && o.total !== undefined) {
    // Context only: the total is public, so every prop line is already set with it in mind.
    if (o.total >= c.highTotal) add(0, `High total (${o.total}): more scoring expected, but the prop lines already account for it.`);
    else if (o.total <= c.lowTotal) add(0, `Low total (${o.total}): less scoring expected, but the prop lines already account for it.`);
  }
  // Basketball is always indoors, so it earns nothing for it.
  if (league === 'nba') { /* no weather */ }
  else if (g.indoor === true) add(0.5, 'Indoors: no weather worries.');
  else if (g.weather && league !== 'nba') {
    const w = g.weather, cold = w.temp !== null && w.temp !== undefined && w.temp <= 25;
    const label = `${w.text || 'Weather'}${w.temp !== null && w.temp !== undefined ? `, ${w.temp}°F` : ''}`;
    if (BAD_WEATHER.test(w.text || '') || cold) add(-2, league === 'nfl' ? `${label}: bad weather hurts passing and kicking. Lean unders on passing.` : `${label}: bad weather can delay or shorten the game and cut a starter's outing short.`);
    else add(0.5, `${label}: weather should not matter.`);
  }
  const shaky = inj.filter((i) => UNSETTLED.test(i.status));
  if (shaky.length) add(-Math.min(2, shaky.length), `Unsettled: ${shaky.slice(0, 4).map((i) => `${i.name} (${i.team}, ${i.status.toLowerCase()})`).join(', ')}. Wait for news.`);
  const sitting = inj.filter((i) => OUT.test(i.status));
  if (sitting.length) add(0, `Confirmed out: ${sitting.slice(0, 4).map((i) => `${i.name} (${i.team})`).join(', ')}. Teammates get more.`);
  if (!shaky.length && inj.length === sitting.length && o) add(0.5, 'Lineups look settled.');
  if (o?.open) {
    const ds = o.spread !== null && o.open.spread !== null && o.open.spread !== undefined ? Math.abs(o.spread - o.open.spread) : 0;
    const dt = o.total !== null && o.open.total !== null && o.open.total !== undefined ? Math.abs(o.total - o.open.total) : 0;
    if ((c.spreadMove && ds >= c.spreadMove) || (c.totalMove && dt >= c.totalMove)) {
      const bits = [];
      if (c.spreadMove && ds >= c.spreadMove) bits.push(`spread ${o.open.spread} → ${o.spread}`);
      if (c.totalMove && dt >= c.totalMove) bits.push(`total ${o.open.total} → ${o.total}`);
      add(-1, `Big line move ${c.staleOpen ? 'since the early line ' : ''}(${bits.join(', ')}): find out why first.`);
    }
  }
  for (const t of b2b) add(-1, `${t} is on the second night of a back-to-back: stars may rest.`);
  if (!o) add(0, 'No odds posted yet.');
  const score = out.reduce((s, r) => s + r.pts, 0);
  const worst = Math.min(0, ...out.map((r) => r.pts));
  const verdict = !o ? 'none' : score <= -1.5 || worst <= -2 ? 'bad' : score >= 1 && worst > -1 ? 'good' : 'mixed';
  return { score, verdict, reasons: out.sort((a, b) => a.pts - b.pts) };
}

/** Rating for one slate game using the loaded history + live data. */
export function rateGame(h, live, g) {
  const st = starRanks(h), max = STAR_COUNT[h.league];
  const inj = live.injuries
    .filter((i) => (i.team === g.home || i.team === g.away) && i.id && st.get(i.id) <= max)
    .map((i) => ({ name: i.name, team: i.team, status: i.status, rank: st.get(i.id) }))
    .sort((a, b) => a.rank - b.rank);
  const b2b = [];
  if (h.league === 'nba') {
    for (const t of [g.away, g.home]) {
      // The night before may be a finished game in the history or a game still on the slate.
      if (nightBefore(h, live, t, g)) b2b.push(t);
    }
  }
  return scoreGame(h.league, g, inj, b2b);
}
