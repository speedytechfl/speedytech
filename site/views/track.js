// Track record page: every play the board suggested, written down before the game and
// graded after it. Pure render: renderTrack(el, { track, league, esc, playerHref }).
// `track` is the parsed site/data/track.json, or null/undefined when it is missing.

const LEAGUE_NAMES = { nba: 'NBA', nfl: 'NFL', mlb: 'MLB' };
const RESULT = { win: ['W', 'o', 'Win'], loss: ['L', 'u', 'Loss'], push: ['P', 'push', 'Push'], void: ['V', 'void', 'Void'], pending: ['–', 'pending', 'Pending'] };

const odds = (p) => (p === null || p === undefined ? '–' : p > 0 ? `+${p}` : String(p));
const pct = (x) => (x === null || x === undefined ? '–' : `${Math.round(x * 1000) / 10}%`);
const signedU = (x) => (x === null || x === undefined ? '–' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(Math.round(x * 100) / 100)}u`);
const tone = (x) => (x > 0 ? 'over' : x < 0 ? 'under' : '');
const when = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const day = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
};

function tiles(s, title, esc) {
  if (!s) return '';
  const done = s.wins + s.losses + s.pushes;
  return `<div class="tr-block">
    <div class="tr-block-head"><b>${esc(title)}</b> <span class="muted small">${s.plays} recorded · ${s.pending} waiting on games${s.voids ? ` · ${s.voids} void` : ''}</span></div>
    <div class="tiles">
      <div class="tile"><label>Record</label><b>${s.wins}-${s.losses}-${s.pushes}</b><small>wins - losses - pushes</small></div>
      <div class="tile"><label>Win rate</label><b class="${s.winRate === null ? '' : s.winRate >= 0.5 ? 'over' : 'under'}">${pct(s.winRate)}</b><small>${done ? 'pushes not counted' : 'no finished picks yet'}</small></div>
      <div class="tile"><label>Units won</label><b class="${tone(s.unitsWon)}">${signedU(s.unitsWon)}</b><small>${s.unitsStaked}u staked</small></div>
      <div class="tile"><label>ROI</label><b class="${tone(s.roi)}">${s.roi === null ? '–' : `${s.roi > 0 ? '+' : ''}${pct(s.roi)}`}</b><small>units won ÷ units staked</small></div>
    </div></div>`;
}

const pickText = (p, esc) => `<span class="tag ${p.side === 'over' ? 'o' : 'u'}">${p.side === 'over' ? 'OVER' : 'UNDER'}</span> <b>${esc(p.line)}</b> ${esc(p.market)}`;
const resultTag = (r) => { const [s, c, t] = RESULT[r] || RESULT.pending; return `<span class="tr-res ${c}" title="${t}">${s}</span>`; };
const kindTag = (p) => (p.kind === 'lean' ? '<span class="tag ref" title="No price was posted, so no stake: graded win/loss only.">LEAN</span>' : `<span class="tag b">${p.units}u</span>`);

function who(p, league, esc, playerHref) {
  const name = `<b>${esc(p.player)}</b>`;
  const linked = p.league === league && playerHref && p.group ? `<a href="${playerHref({ id: p.playerId, group: p.group }, p.marketKey, p.line)}">${name}</a>` : name;
  return `<div class="tr-who">${linked}<span class="muted small">${esc(p.team || '')}${p.opp ? ` ${p.home == null || p.home === p.team ? 'vs' : '@'} ${esc(p.opp)}` : ''}</span></div>`;
}

function entriesBlock(entries, league, note, esc, playerHref) {
  if (!entries?.length) return '';
  const statusTag = (e) => e.status === 'graded'
    ? `<span class="tag ${e.flexMultiplier > 0 ? 'o' : 'u'}">${e.hits} of ${e.size} hit</span>`
    : e.status === 'pending' ? `<span class="tag ref">${e.hits} of ${e.size} hit so far · ${e.pending} to play</span>`
    : `<span class="tag w" title="A push or a player who did not play shrinks a pick'em entry. Check the payout in the app.">${e.hits} of ${e.size} hit · needs manual check</span>`;
  const payout = (e) => (e.status === 'graded' ? `<div class="small">Flex: <b class="${e.flexMultiplier > 0 ? 'over' : 'under'}">${e.flexMultiplier}x</b> · Power: <b class="${e.powerMultiplier > 0 ? 'over' : 'under'}">${e.powerMultiplier}x</b> <span class="muted">(assumed tables)</span></div>` : '');
  return `<section class="tr-section">
    <h3>Pick'em entries</h3>
    <p class="muted small">Imaginary 6-pick entries saved before kickoff. Each leg is marked when its game is final. ${esc(note || '')}</p>
    <div class="tr-entries">${entries.map((e) => `<div class="panel tr-entry">
      <div class="tr-entry-head"><b>Entry ${esc(e.name)}</b> <span class="muted small">${esc(e.slate || LEAGUE_NAMES[e.league] || '')}</span> ${statusTag(e)}</div>
      ${e.theme ? `<div class="muted small tr-theme">${esc(e.theme)}</div>` : ''}
      ${payout(e)}
      <ul class="tr-legs">${e.legs.map((l) => `<li class="tr-leg ${l.result}">${resultTag(l.result)} ${who({ ...l, league: e.league, group: e.league === 'mlb' ? null : 'all', home: null }, league, esc, e.league === league ? playerHref : null)} <span class="tr-leg-pick">${pickText(l, esc)}</span> <span class="tr-actual">${l.actual === null || l.actual === undefined ? (l.result === 'void' ? '<span class="muted small">did not play</span>' : '') : `<span class="muted small">actual</span> <b>${esc(l.actual)}</b>`}</span></li>`).join('')}</ul>
    </div>`).join('')}</div></section>`;
}

function pendingBlock(plays, league, esc, playerHref) {
  if (!plays.length) return `<section class="tr-section"><h3>Waiting on games</h3><div class="empty">No ${LEAGUE_NAMES[league] || ''} picks waiting right now. New ones are written down automatically before each game.</div></section>`;
  const sorted = [...plays].sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || (b.units || 0) - (a.units || 0));
  const shown = sorted.slice(0, 250);
  return `<section class="tr-section">
    <h3>Waiting on games <span class="muted small">${plays.length} pick${plays.length === 1 ? '' : 's'}, locked in before kickoff</span></h3>
    <div class="table-wrap tr-table"><table><thead><tr><th>Game</th><th>Player</th><th>Pick</th><th>Price</th><th>Stake</th><th>Main reason</th></tr></thead><tbody>
    ${shown.map((p) => `<tr><td class="small">${esc(when(p.start))}</td><td>${who(p, league, esc, playerHref)}</td><td>${pickText(p, esc)}</td><td>${odds(p.price)}</td><td>${kindTag(p)}</td><td class="small tr-why">${esc(p.reasons?.[0]?.text || '')}</td></tr>`).join('')}
    </tbody></table></div>
    ${sorted.length > shown.length ? `<p class="muted small">Showing the first ${shown.length}.</p>` : ''}</section>`;
}

function gradedBlock(plays, league, esc, playerHref) {
  if (!plays.length) return `<section class="tr-section"><h3>Finished picks</h3><div class="empty">Nothing graded yet. Picks are graded automatically once their game is final.</div></section>`;
  const sorted = [...plays].sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || a.player.localeCompare(b.player));
  return `<section class="tr-section">
    <h3>Finished picks <span class="muted small">newest first</span></h3>
    <div class="table-wrap tr-table"><table><thead><tr><th>Date</th><th>Player</th><th>Pick</th><th>Line</th><th>Price</th><th>Actual</th><th>Result</th><th>Units</th></tr></thead><tbody>
    ${sorted.map((p) => `<tr class="tr-row ${p.result}"><td class="small">${esc(day(p.start))}</td><td>${who(p, league, esc, playerHref)}</td><td>${pickText(p, esc)}</td><td>${esc(p.line)}</td><td>${odds(p.price)}</td><td>${p.actual === null ? `<span class="muted small" title="${esc(p.note || '')}">${p.result === 'void' ? 'did not play' : '–'}</span>` : `<b>${esc(p.actual)}</b>`}</td><td>${resultTag(p.result)}</td><td class="${tone(p.profit)}">${p.kind === 'lean' ? '<span class="muted small">lean</span>' : signedU(p.profit)}</td></tr>`).join('')}
    </tbody></table></div></section>`;
}

export function renderTrack(el, { track, league, esc, playerHref } = {}) {
  esc ||= (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const name = LEAGUE_NAMES[league] || (league || '').toUpperCase();
  const intro = `<div class="tr-intro panel"><b>Track record</b>
    <p class="small">Every pick this board suggests is written down <b>before</b> the game, at the line shown then, and graded automatically once the game is final. Nothing is edited afterwards, so this is an honest scoreboard.</p>
    <p class="small muted">It starts empty and fills in as games finish. <b>Staked</b> picks had a price and a suggested stake (1 unit = 1% of bankroll). <b>Leans</b> had no price posted (most NFL props), so they count for wins and losses but not units.</p></div>`;
  if (!track || !Array.isArray(track.plays)) {
    el.innerHTML = `${intro}<div class="empty"><h3>No track record yet</h3>The track record file has not been created yet. It appears after the next data update.</div>`;
    return;
  }
  const mine = track.plays.filter((p) => p.league === league);
  const pending = mine.filter((p) => p.result === 'pending');
  const graded = mine.filter((p) => p.result !== 'pending');
  const s = track.summary || {};
  el.innerHTML = `${intro}
    <div class="tr-tiles">
      ${tiles(s.leagues?.[league], `${name} picks`, esc)}
      ${tiles(s.overall, 'All leagues', esc)}
    </div>
    ${track.plays.length ? '' : '<div class="empty"><h3>Nothing recorded yet</h3>Picks are written down automatically before each game. Check back once games are on the board.</div>'}
    ${entriesBlock(track.entries, league, track.payoutNote, esc, playerHref)}
    ${pendingBlock(pending, league, esc, playerHref)}
    ${gradedBlock(graded, league, esc, playerHref)}
    <p class="muted small tr-foot">Updated ${esc(when(track.generatedAt))}. Win rate leaves out pushes and voids (player did not play). Units: a win pays the stake times the decimal odds minus 1; a loss costs the stake.</p>`;
}
