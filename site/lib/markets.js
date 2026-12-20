// League + market definitions shared by the pipeline and the dashboard.
// A "group" is one kind of game log (MLB has two: batters and pitchers).
// A market's value in a game is the sum of the stat keys in `sum`.
// `min` hides a player/market on the props board unless their recent average
// reaches it, so the board is not flooded with e.g. linemen "rushing yards".

const m = (key, label, group, sum, min = 0, extra = {}) => ({ key, label, group, sum, min, ...extra });

export const LEAGUES = {
  nba: {
    name: 'NBA',
    groups: {
      all: { label: 'Players', stats: ['min', 'pts', 'reb', 'ast', 'fg3m', 'stl', 'blk', 'tov', 'fgm', 'fga', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb', 'pf'] },
    },
    markets: [
      m('pts', 'Points', 'all', ['pts'], 6),
      m('reb', 'Rebounds', 'all', ['reb'], 2.5),
      m('ast', 'Assists', 'all', ['ast'], 2),
      m('fg3m', '3-Pointers Made', 'all', ['fg3m'], 0.8),
      m('pra', 'Pts + Reb + Ast', 'all', ['pts', 'reb', 'ast'], 10),
      m('pr', 'Pts + Reb', 'all', ['pts', 'reb'], 8),
      m('pa', 'Pts + Ast', 'all', ['pts', 'ast'], 8),
      m('ra', 'Reb + Ast', 'all', ['reb', 'ast'], 4),
      m('stl', 'Steals', 'all', ['stl'], 0.7),
      m('blk', 'Blocks', 'all', ['blk'], 0.6),
      m('stocks', 'Steals + Blocks', 'all', ['stl', 'blk'], 1),
      m('tov', 'Turnovers', 'all', ['tov'], 1.2),
      m('fgm', 'Field Goals Made', 'all', ['fgm'], 3),
      m('ftm', 'Free Throws Made', 'all', ['ftm'], 1.5),
      m('min', 'Minutes', 'all', ['min'], 12),
    ],
    dvp: { buckets: ['G', 'F', 'C'], bucketLabels: { G: 'Guards', F: 'Forwards', C: 'Centers' } },
  },
  nfl: {
    name: 'NFL',
    groups: {
      all: { label: 'Players', stats: ['passCmp', 'passAtt', 'passYds', 'passTD', 'passInt', 'rushAtt', 'rushYds', 'rushTD', 'rushLong', 'rec', 'recYds', 'recTD', 'recLong', 'targets', 'tackles', 'soloTackles', 'sacks', 'defInt', 'fgm', 'fga', 'xpm', 'kickPts', 'fumLost'] },
    },
    markets: [
      m('passYds', 'Passing Yards', 'all', ['passYds'], 80),
      m('passTD', 'Passing TDs', 'all', ['passTD'], 0.4),
      m('passCmp', 'Completions', 'all', ['passCmp'], 8),
      m('passAtt', 'Pass Attempts', 'all', ['passAtt'], 12),
      m('passInt', 'Interceptions Thrown', 'all', ['passInt'], 0.25, { needs: 'passAtt' }),
      m('rushYds', 'Rushing Yards', 'all', ['rushYds'], 12),
      m('rushAtt', 'Rush Attempts', 'all', ['rushAtt'], 4),
      m('recYds', 'Receiving Yards', 'all', ['recYds'], 12),
      m('rec', 'Receptions', 'all', ['rec'], 1.5),
      m('targets', 'Targets', 'all', ['targets'], 2.5),
      m('rushRecYds', 'Rush + Rec Yards', 'all', ['rushYds', 'recYds'], 25),
      m('passRushYds', 'Pass + Rush Yards', 'all', ['passYds', 'rushYds'], 100, { needs: 'passAtt' }),
      m('anyTD', 'Rush + Rec TDs (anytime TD)', 'all', ['rushTD', 'recTD'], 0.25),
      m('recLong', 'Longest Reception', 'all', ['recLong'], 8),
      m('rushLong', 'Longest Rush', 'all', ['rushLong'], 5),
      m('tackles', 'Tackles + Assists', 'all', ['tackles'], 3.5),
      m('sacks', 'Sacks', 'all', ['sacks'], 0.3),
      m('fgm', 'Field Goals Made', 'all', ['fgm'], 0.8),
      m('kickPts', 'Kicking Points', 'all', ['kickPts'], 4),
    ],
    dvp: { buckets: ['QB', 'RB', 'WR', 'TE'], bucketLabels: { QB: 'Quarterbacks', RB: 'Running backs', WR: 'Wide receivers', TE: 'Tight ends' } },
  },
  mlb: {
    name: 'MLB',
    groups: {
      bat: { label: 'Hitters', stats: ['pa', 'ab', 'h', 'r', 'rbi', 'hr', 'bb', 'k', 'tb', 'sb', 'b2', 'b3', 'slot'] },
      pit: { label: 'Pitchers', stats: ['outs', 'k', 'h', 'er', 'bb', 'hr', 'pitches', 'bf'] },
    },
    markets: [
      m('h', 'Hits', 'bat', ['h'], 0.5),
      m('tb', 'Total Bases', 'bat', ['tb'], 0.8),
      m('hrr', 'Hits + Runs + RBIs', 'bat', ['h', 'r', 'rbi'], 1),
      m('hr', 'Home Runs', 'bat', ['hr'], 0.08),
      m('rbi', 'RBIs', 'bat', ['rbi'], 0.3),
      m('r', 'Runs', 'bat', ['r'], 0.3),
      m('bb', 'Walks', 'bat', ['bb'], 0.25),
      m('k', 'Batter Strikeouts', 'bat', ['k'], 0.5),
      m('sb', 'Stolen Bases', 'bat', ['sb'], 0.1),
      m('pk', 'Pitcher Strikeouts', 'pit', ['k'], 2.5),
      m('pouts', 'Pitching Outs', 'pit', ['outs'], 9),
      m('ph', 'Hits Allowed', 'pit', ['h'], 2.5),
      m('per', 'Earned Runs Allowed', 'pit', ['er'], 0.8),
      m('pbb', 'Walks Allowed', 'pit', ['bb'], 0.8),
    ],
    // BAT: what a team's pitching staff allows to opposing hitters.
    // SP: what a team's lineup allows to opposing STARTING pitchers.
    dvp: { buckets: ['BAT', 'SP'], bucketLabels: { BAT: 'Opposing hitters', SP: 'Opposing starting pitchers' } },
  },
};

export const LEAGUE_KEYS = Object.keys(LEAGUES);

/** Value of a market in one game-log row, given the group's stat order. */
export function marketValue(market, statIndex, statRow) {
  let total = 0;
  for (const k of market.sum) {
    const v = statRow[statIndex[k]];
    if (v === null || v === undefined) return null;
    total += v;
  }
  return total;
}

export function statIndexOf(group) {
  const idx = {};
  group.stats.forEach((k, i) => { idx[k] = i; });
  return idx;
}

/**
 * Defense-vs-position bucket for a player.
 * NBA: G/F/C. NFL: QB/RB/WR/TE. MLB: all hitters, or starting pitchers.
 */
export function bucketOf(league, group, pos, started) {
  if (league === 'nba') { const c = (pos || '').slice(-1); return c && 'GFC'.includes(c) ? c : null; }
  if (league === 'nfl') { const p = pos === 'FB' ? 'RB' : pos; return ['QB', 'RB', 'WR', 'TE'].includes(p) ? p : null; }
  if (league === 'mlb') return group === 'bat' ? 'BAT' : started ? 'SP' : null;
  return null;
}

// ---------- stats that belong to a position ----------
// A quarterback can be credited with a tackle after an interception, but it is
// not a stat anyone should be shown for him. NFL stats are limited by position;
// NBA and MLB players all share the stats of their group.
const NFL_FAMILY = {
  pass: ['passCmp', 'passAtt', 'passYds', 'passTD', 'passInt'],
  rush: ['rushAtt', 'rushYds', 'rushTD', 'rushLong'],
  rec: ['rec', 'recYds', 'recTD', 'recLong', 'targets'],
  def: ['tackles', 'soloTackles', 'sacks', 'defInt'],
  kick: ['fgm', 'fga', 'xpm', 'kickPts'],
  ball: ['fumLost'],
};
const NFL_POS = { QB: ['pass', 'rush', 'ball'], RB: ['rush', 'rec', 'ball'], FB: ['rush', 'rec', 'ball'], WR: ['rec', 'rush', 'ball'], TE: ['rec', 'rush', 'ball'], K: ['kick'], PK: ['kick'], P: [], LS: [] };
const NFL_OFFENSE_LINE = new Set(['OT', 'OG', 'G', 'T', 'C', 'OL']);

/** Stat keys that make sense for this player, or null when every stat of his group does. */
export function statsFor(league, player) {
  if (league !== 'nfl' || !player?.p) return null;
  if (NFL_OFFENSE_LINE.has(player.p)) return new Set();
  const fams = NFL_POS[player.p] || ['def'];
  return new Set(fams.flatMap((f) => NFL_FAMILY[f]));
}
/** The markets worth showing for this player. */
export function marketsFor(league, player, markets) {
  const ok = statsFor(league, player);
  return ok ? markets.filter((m) => m.sum.every((k) => ok.has(k))) : markets;
}

/**
 * Does "what this defense allows to his position" mean anything for this stat?
 * The table is a per-game total over every player at the position, so it is not used for
 *  - a stat outside the player's position (a receiver bucket on a two-way player's tackles),
 *  - longest reception / longest rush (adding up several players' longest plays describes nothing),
 *  - minutes (a defense does not allow minutes).
 */
const NO_DVP = new Set(['recLong', 'rushLong', 'min']);
export function dvpApplies(league, player, market) {
  if (!market || NO_DVP.has(market.key)) return false;
  const ok = statsFor(league, player);
  return !ok || market.sum.every((k) => ok.has(k));
}
