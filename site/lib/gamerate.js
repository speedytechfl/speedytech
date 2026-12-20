// Rates an upcoming game as favorable / mixed / unfavorable to bet player props
// on, with the reason for every point added or taken away. No DOM in here.
//
// "Favorable" means conditions are predictable: a close game where starters
// play their normal minutes, settled injury reports, calm weather, a stable
// line. "Unfavorable" means something can break a player's usual workload.
import { starRanks, STAR_COUNT } from './data.js';

const CFG = {
  nba: { blowout: 10.5, close: 4.5, highTotal: 232, lowTotal: 216, spreadMove: 2.5, totalMove: 4 },
  nfl: { blowout: 9.5, close: 3.5, highTotal: 48, lowTotal: 40, spreadMove: 2, totalMove: 2.5 },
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
    if (by >= c.blowout) add(-2, `${fav} favored by ${by}: blowout risk. Starters can sit late on both sides, which hurts overs.`);
    else if (by <= c.close) add(1, `Close game expected (${by === 0 ? 'pick’em' : `${fav} by ${by}`}): starters should play their full minutes.`);
    else add(0, `${fav} favored by ${by}: a normal game script is expected.`);
  }
  if (o && o.total !== null && o.total !== undefined) {
    if (o.total >= c.highTotal) add(1, `High total (${o.total}): more scoring and more plays to go around. Good for overs.`);
    else if (o.total <= c.lowTotal) add(0, `Low total (${o.total}): a slow, low-scoring game is expected. Lean unders; overs need a reason.`);
  }
  if (g.indoor === true) add(0.5, 'Indoors: weather is not a factor.');
  else if (g.weather && league !== 'nba') {
    const w = g.weather, cold = w.temp !== null && w.temp !== undefined && w.temp <= 25;
    const label = `${w.text || 'Weather'}${w.temp !== null && w.temp !== undefined ? `, ${w.temp}°F` : ''}`;
    if (BAD_WEATHER.test(w.text || '') || cold) add(-2, `${label}: bad weather hurts passing${league === 'nfl' ? ' and kicking' : ''}. Lean unders on passing stats.`);
    else add(0.5, `${label}: weather should not matter.`);
  }
  const shaky = inj.filter((i) => UNSETTLED.test(i.status));
  if (shaky.length) add(-Math.min(2, shaky.length), `Unsettled: ${shaky.slice(0, 4).map((i) => `${i.name} (${i.team}, ${i.status.toLowerCase()})`).join(', ')}. Wait for confirmation — lines move when they are ruled in or out.`);
  const sitting = inj.filter((i) => OUT.test(i.status));
  if (sitting.length) add(0, `Confirmed out: ${sitting.slice(0, 4).map((i) => `${i.name} (${i.team})`).join(', ')}. Their teammates pick up the usage — check the teammates' pages.`);
  if (!shaky.length && inj.length === sitting.length && o) add(0.5, 'No popular player is listed as questionable: lineups look settled.');
  if (o?.open) {
    const ds = o.spread !== null && o.open.spread !== null && o.open.spread !== undefined ? Math.abs(o.spread - o.open.spread) : 0;
    const dt = o.total !== null && o.open.total !== null && o.open.total !== undefined ? Math.abs(o.total - o.open.total) : 0;
    if ((c.spreadMove && ds >= c.spreadMove) || (c.totalMove && dt >= c.totalMove)) {
      const bits = [];
      if (c.spreadMove && ds >= c.spreadMove) bits.push(`spread ${o.open.spread} → ${o.spread}`);
      if (c.totalMove && dt >= c.totalMove) bits.push(`total ${o.open.total} → ${o.total}`);
      add(-1, `Big line move (${bits.join(', ')}): news is still being priced in. Find out why before betting.`);
    }
  }
  for (const t of b2b) add(-1, `${t} played yesterday (second night of a back-to-back): tired legs and a higher chance stars rest.`);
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
      const last = h.games[h.teamLast[t]];
      if (last && Date.parse(g.date) - Date.parse(last.d) < 30 * 3600000 && Date.parse(g.date) > Date.parse(last.d)) b2b.push(t);
    }
  }
  return scoreGame(h.league, g, inj, b2b);
}
