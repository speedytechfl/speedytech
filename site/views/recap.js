// Game Recap: one finished game against the pick log, the visitor's own entries and each player's
// season. Pure render, like the Track Record: the numbers come from lib/recap.js, the helpers from app.js.
import * as R from '../lib/recap.js';

const RES = { win: ['Hit', 'o'], loss: ['Miss', 'u'], push: ['Push', 'push'], void: ['Void', 'void'], pending: ['Open', 'pending'], unknown: ['N/A', 'pending'] };
const f1 = (v) => (v === null || v === undefined ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1));
const resTag = (r) => { const [t, c] = RES[r] || RES.pending; return `<span class="rc-res ${c}">${t}</span>`; };
const dayLabel = (key) => new Date(`${key}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
const fullWhen = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
// Eight days, so the Sunday before last is still there on a Monday night.
const DAYS = 8;
const CHEV = '<svg class="rc-chev" viewBox="0 0 8 12" aria-hidden="true"><path d="M1.5 1l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
/** This game's number as a bar, with a tick where the season average sits. */
function bullet(value, avg) {
  const top = Math.max(value, avg, 0.1) * 1.12, w = Math.max(0, Math.min(100, (value / top) * 100)), at = Math.max(0, Math.min(100, (avg / top) * 100));
  return `<span class="rc-bar ${value > avg ? 'up' : value < avg ? 'down' : ''}" aria-hidden="true"><i style="width:${w.toFixed(1)}%"></i><u style="left:${at.toFixed(1)}%"></u></span>`;
}

/**
 * Finished games of the last eight days as compact links, newest day first. Returns '' when there are none.
 * ctx: { h, league, esc, logo, now, skip }
 */
export function recentResults({ h, league, esc, logo, now = Date.now(), skip = null }) {
  const days = R.recentResults(h, { now, days: DAYS, skip });
  if (!days.length) return '';
  const one = ({ game: g }) => {
    const aw = g.as > g.hs, hw = g.hs > g.as;
    return `<a class="rc-result" href="#/${league}/game/${esc(g.id)}" aria-label="${esc(`${g.a} ${g.as}, ${g.h} ${g.hs}. Game recap.`)}"><span class="rc-rt${aw ? ' won' : ''}">${logo(g.a)}<b>${esc(g.a)}</b><span class="rc-rs">${g.as}</span></span><span class="rc-rt${hw ? ' won' : ''}">${logo(g.h)}<b>${esc(g.h)}</b><span class="rc-rs">${g.hs}</span></span><span class="rc-go">Recap${CHEV}</span></a>`;
  };
  return `<section class="section rc-recent" id="recent"><div class="rc-h"><h2>Recent Results</h2><span class="muted small">Last ${DAYS} days. Tap a game for its recap.</span></div>
  ${days.map((d, i) => `<details class="rc-day"${i < 2 ? ' open' : ''}><summary><b>${esc(dayLabel(d.day))}</b><span class="muted small">${d.games.length} ${d.games.length === 1 ? 'game' : 'games'}</span></summary><div class="rc-results">${d.games.map(one).join('')}</div></details>`).join('')}</section>`;
}

/**
 * ctx: { h, live, track, trackOk, league, gameId, entries, free, sortState,
 *        esc, T, plural, logo, faceFor, playerHref, rankCell, lockPanel, LOCK, backHref, backLabel, when }
 * Returns the page title, or null when the game is not in the data.
 */
export function renderRecap(el, ctx) {
  const { h, live, league, esc, T, plural, logo, faceFor, playerHref } = ctx;
  const gi = R.gameIndex(h, ctx.gameId), game = h.games[gi];
  const back = `<a class="backlink" href="${ctx.backHref}" data-back>${esc(ctx.backLabel)}</a>`;
  if (!game) {
    const sg = live?.gameById?.get(String(ctx.gameId));
    el.innerHTML = `<div class="rc-page"><div class="ptop">${back}</div><div class="empty"><h3>${sg ? 'Recap Not Ready Yet' : 'Game Not Found'}</h3><p>${sg ? `${esc(sg.away)} @ ${esc(sg.home)} is not final yet, or its box score has not arrived. The recap opens with the next update after the final whistle.` : 'This game is not in this season\'s data.'}</p></div></div>`;
    return sg ? `${sg.away} @ ${sg.home} Recap` : 'Game Recap';
  }
  const team = (t) => h.teams[t] || { name: t, short: t, abbr: t };
  const sg = live?.gameById?.get(String(game.id)) || null;
  const pHref = (p, marketKey, line) => playerHref(p, marketKey, line);
  /** A logged pick or a saved leg: his photo, his name (a link to his page at that line) and his team. */
  const who = (x) => { const group = x.group || (league === 'mlb' ? null : 'all'), nm = `<b>${esc(x.player)}</b>`; return `${faceFor ? faceFor(league, x.playerId, x.player) : ''}<div class="rc-who">${group && h.players[group]?.has(String(x.playerId)) ? `<a href="${pHref({ id: x.playerId, group }, x.marketKey, x.line)}">${nm}</a>` : nm}<span class="muted small">${esc(x.team || '')}${x.pos ? ` · ${esc(x.pos)}` : ''}</span></div>`; };
  const START = league === 'nfl' ? 'kickoff' : league === 'nba' ? 'tip-off' : 'first pitch';

  // ---- a. score ----
  const ot = R.wentToOvertime(sg), cover = sg ? R.coverFacts(game, sg.odds) : null;
  const aw = game.as > game.hs, hw = game.hs > game.as;
  const side = (t, score, won, cls) => `<div class="rc-team ${cls}${won ? ' won' : ''}" style="--tc:#${esc(team(t).color || '3a3a3a')}">${logo(t)}<div class="rc-tn"><b class="full">${esc(team(t).name || t)}</b><b class="abbr">${esc(t)}</b><span class="muted small">${cls === 'home' ? 'Home' : 'Away'}</span></div><span class="rc-pts">${score}</span></div>`;
  const sp = (v) => (v > 0 ? `+${v}` : `${v}`);
  const closing = cover ? `<div class="rc-close">${cover.spread ? `<div><label>Closing Spread</label><b>${cover.spread.fav ? `${esc(cover.spread.fav)} ${sp(-cover.spread.by)}` : 'Pick\'em'}</b><span class="${cover.spread.result === 'covered' ? 'over' : cover.spread.result === 'missed' ? 'under' : 'muted'}">${cover.spread.fav ? (cover.spread.result === 'covered' ? `${esc(cover.spread.fav)} covered: won by ${cover.spread.margin}` : cover.spread.result === 'push' ? `Push: ${esc(cover.spread.fav)} won by exactly ${cover.spread.margin}` : cover.spread.margin > 0 ? `${esc(cover.spread.fav)} did not cover: won by ${cover.spread.margin}` : cover.spread.margin === 0 ? `${esc(cover.spread.fav)} did not cover: tied` : `${esc(cover.spread.fav)} did not cover: lost by ${-cover.spread.margin}`) : 'No favourite'}</span></div>` : ''}${cover.total ? `<div><label>Closing Total</label><b>${cover.total.line}</b><span class="${cover.total.result === 'over' ? 'over' : cover.total.result === 'under' ? 'under' : 'muted'}">${cover.total.result === 'push' ? 'Push' : T(cover.total.result)}: ${cover.total.points} points</span></div>` : ''}</div>` : '';
  // Time of possession (NFL): one bar split between the two teams, away on the left like the score above.
  const top = R.possession(game);
  const topSide = (s, cls) => `<span class="rc-top-t ${cls}"><b>${esc(s.clock)}</b><small>${esc(s.team)}${s.plays ? ` · ${s.plays} plays` : ''}</small></span>`;
  const topBar = top ? `<div class="rc-top"><label>Time of Possession</label><div class="rc-top-r">${topSide(top.away, 'ta')}<span class="rc-top-bar" role="img" aria-label="${esc(`${top.away.team} held the ball ${top.away.share}% of the time, ${top.home.team} ${top.home.share}%`)}"><i class="ta" style="flex:${top.away.secs}"></i><i class="th" style="flex:${top.home.secs}"></i></span>${topSide(top.home, 'th')}</div></div>` : '';
  const head = `<div class="panel rc-head"><div class="rc-meta"><span class="tag ref">${ot ? esc(ot.label) : 'Final'}</span><span>${esc(fullWhen(game.d))}</span>${sg?.venue ? `<span>${esc(sg.venue)}</span>` : ''}${game.t === 3 ? '<span>Postseason</span>' : ''}</div>
    <div class="rc-score">${side(game.a, game.as, aw, 'away')}<span class="rc-at" aria-hidden="true">@</span>${side(game.h, game.hs, hw, 'home')}</div>${topBar}${closing}</div>`;

  // ---- b. our calls ----
  const calls = R.callsForGame(ctx.track, league, game.id), rec = calls.record, graded = rec.wins + rec.losses;
  const strongTag = '<span class="tag b" data-tip="One of the strongest cases on the board that day.">Strongest</span>';
  const pickText = (p) => `<span class="tag ${p.side === 'over' ? 'o' : 'u'}">${p.side === 'over' ? 'Over' : 'Under'}</span><b>${esc(p.line)}</b><span class="rc-st">${esc(T(p.market))}</span>`;
  const actual = (v, r) => (v === null || v === undefined ? `<div class="rc-act none"><small>${r === 'void' ? 'Did Not Play' : r === 'pending' ? 'Not Graded' : 'No Result'}</small></div>` : `<div class="rc-act"><b>${esc(f1(v))}</b><small>Actual</small></div>`);
  const callRow = (p, i, fold) => `<li class="rc-call ${p.result}${fold && i >= fold ? ' rc-hid' : ''}">${resTag(p.result)}${who(p)}<div class="rc-pick">${pickText(p)}${R.isStrongest(p) ? strongTag : ''}</div>${actual(p.actual, p.result)}${p.note ? `<div class="rc-note muted small">${esc(p.note)}</div>` : ''}</li>`;
  const FOLD = 10;
  const meter = (r) => { const n = r.wins + r.losses + r.pushes + r.voids + r.pending; const seg = (k, c) => (r[k] ? `<i class="${c}" style="flex:${r[k]}"></i>` : ''); return n ? `<div class="rc-meter" role="img" aria-label="${esc(`${r.wins} hit, ${r.losses} missed${r.pushes ? `, ${r.pushes} push` : ''}${r.voids ? `, ${r.voids} void` : ''}${r.pending ? `, ${r.pending} open` : ''}`)}">${seg('wins', 'o')}${seg('losses', 'u')}${seg('pushes', 'p')}${seg('voids', 'p')}${seg('pending', 'q')}</div>` : ''; };
  const counts = (r) => [[r.wins, 'Hit', 'over'], [r.losses, 'Miss', 'under'], [r.pushes, 'Push', ''], [r.voids, 'Void', ''], [r.pending, 'Open', '']].filter((x, i) => x[0] || i < 2).map(([n, l, c]) => `<span><b class="${c}">${n}</b> ${l}</span>`).join('');
  const lockedOpen = ctx.free && Number(ctx.track?.access?.lockedPending) > 0;
  const callsBody = !ctx.trackOk ? '<p class="rc-empty">The track record did not load. Reload to see our calls for this game.</p>'
    : !calls.plays.length ? `<p class="rc-empty">No calls on file for this game.${lockedOpen ? ' Calls that are still open show here once they are graded.' : ''}</p>`
    : `<div class="rc-sum"><div class="rc-big"><b>${R.recordText(rec)}</b><span>${graded ? `Our calls: ${R.recordText(rec)} in this game` : 'Our calls on this game are not graded yet'}</span></div><div class="rc-sum-r">${meter(rec)}<div class="rc-counts">${counts(rec)}${calls.strongest.n ? `<span class="rc-strong">${strongTag} ${calls.strongest.wins}-${calls.strongest.losses}</span>` : ''}</div></div></div>
      <ul class="rc-calls" id="rcCalls">${calls.plays.map((p, i) => callRow(p, i, FOLD)).join('')}</ul>
      ${calls.plays.length > FOLD ? `<button type="button" class="btn rc-all" data-show="#rcCalls">Show All ${calls.plays.length} Calls</button>` : ''}`;
  const ours = `<section class="section rc-sec" id="rc-calls"><div class="rc-h"><h2>Our Calls</h2><span class="muted small">Saved before ${START}. Graded from this box score.</span></div>${callsBody}</section>`;

  // ---- c. your picks ----
  let yoursBody, yourTile;
  if (ctx.free) { yoursBody = ctx.lockPanel('My Entries Is Part of Premium', 'Build your own six-pick entries on the board, then see every leg marked Hit or Miss here after the game.'); yourTile = ['Premium', 'My Entries']; } else {
    const mine = R.userPicks(h, gi, ctx.entries);
    const legRow = ({ leg, result, actual: v, note }) => `<li class="rc-call ${result}">${resTag(result)}${who(leg)}<div class="rc-pick">${pickText(leg)}</div>${actual(v, result)}${note && result !== 'void' ? `<div class="rc-note muted small">${esc(note)}</div>` : ''}</li>`;
    const line = (e) => { const done = e.wins + e.losses; return `${done ? `<b>${e.wins} of ${done}</b> hit in this game` : 'Nothing graded in this game'}${e.pushes ? `, ${plural(e.pushes, 'push', 'pushes')}` : ''}${e.voids ? `, ${e.voids} void` : ''}${e.unknown ? `, ${e.unknown} not gradable` : ''}`; };
    yoursBody = mine.length ? mine.map((e) => `<div class="rc-entry"><div class="rc-entry-h"><b>Entry ${esc(e.name)}</b><span>${line(e)}</span><span class="muted small">${plural(e.legs.length, 'pick')} here, ${e.size} in the entry</span></div><ul class="rc-calls">${e.legs.map(legRow).join('')}</ul></div>`).join('')
      : '<p class="rc-empty">None of your saved picks were in this game.</p>';
    const w = mine.reduce((n, e) => n + e.wins, 0), l = mine.reduce((n, e) => n + e.losses, 0);
    yourTile = mine.length ? [`${w}-${l}`, plural(mine.reduce((n, e) => n + e.legs.length, 0), 'pick')] : ['None', 'No picks in this game'];
  }
  const yours = `<section class="section rc-sec" id="rc-yours"><div class="rc-h"><h2>Your Picks</h2><span class="muted small">From My Entries on this device.</span></div>${yoursBody}</section>`;

  // ---- d. box score ----
  const box = R.boxScore(h, gi, { lines: R.linesFromCalls(calls.plays) });
  const anyMark = box.teams.some((t) => t.sections.some((s) => s.rows.some((r) => r.cells.some((c) => c.mark))));
  const cell = (c) => `<td class="n" data-v="${c.v}">${c.mark ? `<span class="rc-mk ${c.mark.side}" data-tip="${esc(`Line ${c.mark.line} ${T(h.marketByKey[c.mark.marketKey].label)}: ${c.mark.side === 'over' ? 'cleared it' : c.mark.side === 'under' ? 'stayed under it' : 'landed on it'}.`)}"><span class="sr">${c.mark.side === 'over' ? 'Over' : c.mark.side === 'under' ? 'Under' : 'Push at'} ${c.mark.line}: </span>${esc(c.text)}</span>` : esc(c.text)}</td>`;
  const table = (t, s) => {
    const id = `${t.team}-${s.key}`, si = s.cols.findIndex((c) => c.key === s.sort);
    return `<div class="rc-box"><div class="table-wrap"><table class="rc-table${s.cols.length > 8 ? ' wide' : ''}" data-box="${esc(id)}" data-fold="${s.fold}"><thead><tr><th class="sticky sort" data-col="-1" aria-sort="none"><button type="button">${esc(s.label)}</button></th>${s.cols.map((c, i) => `<th class="n sort${i === si ? ' sorted' : ''}" data-col="${i}" data-tip="${esc(c.tip)}" aria-sort="${i === si ? 'descending' : 'none'}"><button type="button">${esc(c.label)}</button></th>`).join('')}</tr></thead>
    <tbody>${s.rows.map((r, i) => `<tr${s.fold && i >= s.fold ? ' class="rc-hid"' : ''}><td class="sticky" data-v="${esc(r.player.n)}"><a href="${pHref(r.player, s.market)}">${esc(r.player.n)}</a><span class="rc-pos">${esc(r.player.p || '')}${league === 'nba' && r.started ? ' · S' : ''}</span></td>${r.cells.map(cell).join('')}</tr>`).join('')}</tbody></table></div>
    ${s.fold && s.rows.length > s.fold ? `<button type="button" class="btn rc-all" data-show="[data-box='${esc(id)}']">Show All ${s.rows.length}</button>` : ''}</div>`;
  };
  const boxHtml = box.teams.some((t) => t.sections.length) ? `<div class="seg fill rc-tsw" role="tablist" aria-label="Team">${box.teams.map((t, i) => `<button type="button" role="tab" data-team="${i}" aria-selected="${i === (ctx.sortState._team || 0)}" class="${i === (ctx.sortState._team || 0) ? 'on' : ''}">${logo(t.team)}<span>${esc(t.team)}</span><b>${t.home ? game.hs : game.as}</b></button>`).join('')}</div><div class="rc-boxes" data-team="${ctx.sortState._team || 0}">${box.teams.map((t) => `<div class="rc-bteam"><h3>${logo(t.team)}${esc(team(t.team).name || t.team)}<span class="muted small">${t.home ? game.hs : game.as} ${league === 'mlb' ? 'runs' : 'points'}</span></h3>${t.sections.map((s) => table(t, s)).join('') || '<p class="rc-empty">No player stats on file.</p>'}</div>`).join('')}</div>` : '<p class="rc-empty">No player stats on file for this game.</p>';
  const boxSec = `<section class="section rc-sec" id="rc-box"><div class="rc-h"><h2>Box Score</h2><span class="muted small">Tap a column to sort. Tap a player for his page.${anyMark ? ' <span class="rc-key"><span class="rc-mk over">Cleared</span><span class="rc-mk under">Missed</span> a line in our pick log</span>' : ''}</span></div>${boxHtml}</section>`;

  // ---- e. for next week ----
  const nw = R.nextWeek(h, live, gi), blocks = [];
  const name = (p, mk) => `<a href="${pHref(p, mk)}"><b>${esc(p.n)}</b></a>`;
  if (nw.next.length) blocks.push(`<div class="rc-blk"><h3>Next Up</h3><div class="rc-next">${nw.next.map((x) => `<div class="panel rc-nx">${logo(x.team)}<div><b>${esc(x.team)} ${x.home ? 'vs' : '@'} ${esc(x.opp)}</b><span class="muted small">${esc(ctx.when(x.date, x.upcoming))}</span></div></div>`).join('')}</div></div>`);
  const stand = (x) => `<li class="rc-fact">${faceFor ? faceFor(league, x.player.id, x.player.n) : ''}<div class="rc-fx"><div class="rc-fl">${name(x.player, x.marketKey)}<span class="muted small">${esc(x.team)}${x.player.p ? ` · ${esc(x.player.p)}` : ''}</span></div><p><b class="rc-num">${f1(x.value)}</b> ${esc(T(x.label).toLowerCase())} in this game. He has averaged <b>${f1(x.avg)}</b> over ${plural(x.games, 'game')}.${x.low ? ' A low-usage game for him.' : ''}</p>${bullet(x.value, x.avg)}</div></li>`;
  if (nw.standouts.up.length || nw.standouts.down.length) blocks.push(`<div class="rc-blk"><h3>Furthest From Their Own Average</h3><div class="rc-two">${[['up', 'Above Average'], ['down', 'Below Average']].filter(([k]) => nw.standouts[k].length).map(([k, l]) => `<div class="panel rc-card"><div class="lbl"><i class="tri ${k}"></i>${l}</div><ul>${nw.standouts[k].map(stand).join('')}</ul></div>`).join('')}</div><p class="note">The bar is this game. The tick is his season average.</p></div>`);
  if (nw.defense.length) {
    blocks.push(ctx.free ? `<div class="rc-blk"><h3>Defense vs Position</h3><a class="lockline" href="#/pricing">${ctx.LOCK}<b>Defense vs Position</b><span>What each defense allowed to each position in this game, next to its season rank.</span><span class="go">Premium</span></a></div>`
      : `<div class="rc-blk"><h3>Defense vs Position</h3><div class="rc-two">${nw.defense.map((d) => `<div class="panel rc-card"><div class="lbl">${logo(d.team)}${esc(d.team)} Defense, vs ${esc(d.opp)}</div><ul>${d.rows.map((r) => `<li class="rc-fact dv"><div class="rc-fx"><p>Allowed <b class="rc-num">${f1(r.allowed)}</b> ${esc(T(r.label).toLowerCase())} to ${esc(r.bucketLabel.toLowerCase())}. It has allowed <b>${f1(r.season)}</b> a game this season, rank ${ctx.rankCell([r.season, r.rank], r.teams)} of ${r.teams}.</p>${bullet(r.allowed, r.season)}</div></li>`).join('')}</ul></div>`).join('')}</div><p class="note">The bar is this game. The tick is the season average. Rank 1 allows the least.</p></div>`);
  }
  if (nw.availability.length) {
    const part = (x) => (x.part ? ` (${esc(x.part.toLowerCase())})` : '');
    const row = (cls, tag, html) => `<li class="rc-av"><span class="tag ${cls}">${tag}</span><span>${html}</span></li>`;
    blocks.push(`<div class="rc-blk"><h3>Out or Limited</h3><div class="rc-two">${nw.availability.map((a) => `<div class="panel rc-card"><div class="lbl">${logo(a.team)}${esc(a.team)}</div><ul>${[
      ...a.out.map((x) => row('u', 'Did Not Play', `${name(x.player)} did not play${x.missed > 1 ? `, his ${x.missed === 2 ? '2nd' : x.missed === 3 ? '3rd' : `${x.missed}th`} game missed in a row` : ''}.${x.status ? ` Listed now: <b>${esc(x.status)}</b>${part(x)}.` : ''}`)),
      ...a.limited.map((x) => row('w', 'Limited', `${name(x.player)}: ${esc(x.text)}`)),
      ...a.listed.map((x) => row('w', 'Listed Now', `${name(x.player)} played in this game. Listed now: <b>${esc(x.status)}</b>${part(x)}.`)),
    ].join('')}</ul></div>`).join('')}</div><p class="note">Players with a regular role only. Listed now is today's injury report.</p></div>`);
  }
  const nextSec = `<section class="section rc-sec" id="rc-next"><div class="rc-h"><h2>For Next ${league === 'nfl' ? 'Week' : 'Game'}</h2><span class="muted small">What happened here. No predictions.</span></div>${blocks.join('') || '<p class="rc-empty">Nothing to add for this game yet.</p>'}</section>`;

  // ---- page ----
  const tiles = `<div class="rc-jump" role="group" aria-label="Sections">
    <button type="button" data-jump="rc-box"><label>Box Score</label><b>${box.teams.reduce((n, t) => n + new Set(t.sections.flatMap((s) => s.rows.map((r) => r.player.id))).size, 0)}</b><small>Players with stats</small></button>
    <button type="button" data-jump="rc-calls"><label>Our Calls</label><b class="${graded ? '' : 'none'}">${calls.plays.length ? R.recordText(rec) : 'None'}</b><small>${calls.plays.length ? `${plural(calls.plays.length, 'call')}${calls.strongest.n ? `, ${calls.strongest.n} strongest` : ''}` : 'No calls on file'}</small></button>
    <button type="button" data-jump="rc-yours"><label>Your Picks</label><b class="${/\d/.test(yourTile[0]) ? '' : 'none'}">${ctx.free ? ctx.LOCK : ''}${yourTile[0]}</b><small>${yourTile[1]}</small></button>
    <button type="button" data-jump="rc-next"><label>For Next ${league === 'nfl' ? 'Week' : 'Game'}</label><b>${blocks.length}</b><small>${blocks.length === 1 ? 'Block of facts' : 'Blocks of facts'}</small></button></div>`;
  el.innerHTML = `<div class="rc-page"><div class="ptop">${back}<div class="phead"><div><h1>${esc(game.a)} @ ${esc(game.h)} Recap</h1></div></div></div>${head}${tiles}${boxSec}${ours}${yours}${nextSec}</div>`;

  // ---- behaviour ----
  el.querySelectorAll('.rc-tsw button').forEach((b) => { b.onclick = () => { ctx.sortState._team = Number(b.dataset.team); el.querySelector('.rc-boxes').dataset.team = b.dataset.team; el.querySelectorAll('.rc-tsw button').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-selected', on); }); }; });
  el.querySelectorAll('[data-jump]').forEach((b) => { b.onclick = () => el.querySelector(`#${b.dataset.jump}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  el.querySelectorAll('.rc-all').forEach((b) => { b.onclick = () => { const t = el.querySelector(b.dataset.show); if (!t) return; t.classList.add('rc-open'); if (t.dataset.box) (ctx.sortState[t.dataset.box] ||= {}).open = true; b.remove(); }; });
  const sortTable = (tbl, col, dir) => {
    const body = tbl.tBodies[0], rows = [...body.rows], at = col + 1;
    const key = (tr) => { const v = tr.cells[at].dataset.v; return at === 0 ? v : Number(v); };
    rows.sort((a, b) => { const x = key(a), y = key(b); return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir; });
    const fold = Number(tbl.dataset.fold) || 0;
    rows.forEach((tr, i) => { tr.classList.toggle('rc-hid', Boolean(fold) && i >= fold); body.appendChild(tr); });
    tbl.querySelectorAll('th').forEach((th) => { const on = Number(th.dataset.col) === col; th.classList.toggle('sorted', on); th.classList.toggle('asc', on && dir > 0); th.setAttribute('aria-sort', on ? (dir > 0 ? 'ascending' : 'descending') : 'none'); });
  };
  el.querySelectorAll('table.rc-table').forEach((tbl) => {
    const st = ctx.sortState[tbl.dataset.box];
    if (st?.open) { tbl.classList.add('rc-open'); tbl.closest('.rc-box').querySelector('.rc-all')?.remove(); }
    if (st?.dir) sortTable(tbl, st.col, st.dir);
    tbl.querySelectorAll('th.sort').forEach((th) => { th.onclick = () => {
      const col = Number(th.dataset.col), cur = (ctx.sortState[tbl.dataset.box] ||= {});
      // Numbers start highest first, names A to Z; a second tap flips it.
      const dir = th.classList.contains('sorted') ? (th.classList.contains('asc') ? -1 : 1) : col < 0 ? 1 : -1;
      cur.col = col; cur.dir = dir; sortTable(tbl, col, dir);
    }; });
  });
  return `${game.a} @ ${game.h} Recap`;
}
