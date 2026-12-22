// Track record page. Every lean the board made is saved before the game and graded after it.
// Pure render: renderTrack(el, { track, league, esc, playerHref, showStakes, title, T }).
// `track` is the parsed site/data/track.json, or null/undefined when it is missing.

// ---------- pick'em payouts and break-even ----------
// The payout tables this site assumes: PrizePicks' standard tables, entered December 2026.
// Apps change these and can lower them for popular picks, so every page that uses them says
// "Check the current payouts in your app". `table` maps correct picks to the payout multiplier.
export const PLAYS = [
  { key: 'flex6', label: '6-Pick Flex', n: 6, table: { 6: 25, 5: 2, 4: 0.4 }, pays: '25x for 6, 2x for 5, 0.4x for 4' },
  { key: 'flex5', label: '5-Pick Flex', n: 5, table: { 5: 10, 4: 2, 3: 0.4 }, pays: '10x for 5, 2x for 4, 0.4x for 3' },
  { key: 'power4', label: '4-Pick Power', n: 4, table: { 4: 10 }, pays: '10x' },
  { key: 'power3', label: '3-Pick Power', n: 3, table: { 3: 5 }, pays: '5x' },
  { key: 'power2', label: '2-Pick Power', n: 2, table: { 2: 3 }, pays: '3x' },
  { key: 'power6', label: '6-Pick Power', n: 6, table: { 6: 37.5 }, pays: '37.5x' },
];
PLAYS.asOf = 'entered December 2026';
const choose = (n, k) => { let c = 1; for (let i = 1; i <= k; i++) c = (c * (n - k + i)) / i; return c; };
/** Expected payout of an entry when every pick wins with chance p (picks treated as independent). */
export const expectedPayout = (play, p) => Object.entries(play.table).reduce((t, [k, m]) => t + choose(play.n, Number(k)) * p ** k * (1 - p) ** (play.n - k) * m, 0);
/**
 * The per-pick win chance at which an entry pays back exactly what it costs.
 * For an all-or-nothing entry paying M on n picks this is M^(-1/n); a flex entry is solved by bisection.
 */
export function breakEven(play) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (expectedPayout(play, mid) < 1) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

const LEAGUE_NAMES = { nba: 'NBA', nfl: 'NFL', mlb: 'MLB' };
const RESULT = { win: ['W', 'o', 'Win'], loss: ['L', 'u', 'Loss'], push: ['T', 'push', 'Tie'], void: ['V', 'void', 'Void'], pending: ['–', 'pending', 'Pending'] };
const STRENGTH = { '1.5-2.5': 'Mild', '2.5-4': 'Solid', '4+': 'Strong' };
const ENOUGH_DEFAULT = 30;

const odds = (p) => (p === null || p === undefined ? '–' : p > 0 ? `+${p}` : String(p));
const pct = (x, d = 0) => (x === null || x === undefined ? '–' : `${(x * 100).toFixed(d)}%`);
const signedU = (x) => (x === null || x === undefined ? '–' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(Math.round(x * 100) / 100)}u`);
const tone = (x) => (x > 0 ? 'over' : x < 0 ? 'under' : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const day = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
};

/** The one colour rule for a record: green only above break-even on enough picks, red only under 50% on enough picks. */
export const accuracyClass = (s) => (!s || !s.enough || s.accuracy === null || s.accuracy === undefined ? '' : s.accuracy >= breakEven(PLAYS[0]) ? 'over' : s.accuracy < 0.5 ? 'under' : '');
const LOCK = '<svg class="lk" viewBox="0 0 12 14" aria-hidden="true"><path d="M3.4 6.2V4.1a2.6 2.6 0 0 1 5.2 0v2.1" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="1.4" y="6" width="9.2" height="7" rx="1.6" fill="currentColor"/></svg>';

/**
 * cta: { href, label } for a visitor who is not premium (accounts backend only). The server holds back
 * open picks on locked games from free visitors and says how many in track.access; everything graded is sent to everyone.
 */
export function renderTrack(el, { track, league, esc, playerHref, faceFor = null, showStakes = false, title, T = (s) => s, cta = null } = {}) {
  esc ||= (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ENOUGH = track?.enough || ENOUGH_DEFAULT, BE = breakEven(PLAYS[0]);
  const name = LEAGUE_NAMES[league] || (league || '').toUpperCase();
  const KIND = { staked: showStakes ? 'Staked' : 'Price Backed', top: 'Strongest Cases', lean: 'Other Leans' };
  const access = track?.access && track.access.tier === 'free' ? track.access : null;
  const ctx = { league, esc, playerHref, faceFor, showStakes, T, KIND, cta, lockedPending: Number(access?.lockedPending) || 0 };

  // Green: above break-even on enough picks. Red: under 50% on enough picks. Otherwise neutral.
  const cls = accuracyClass;
  const acc = (s) => (!s || !s.n ? '<span class="muted">No results yet</span>'
    : `<b class="${cls(s)}">${pct(s.accuracy)}</b> <span class="muted small">${s.wins} of ${s.n}${s.enough ? '' : ', too few to judge'}</span>`);
  const range = (s) => (s?.n ? `<span class="muted small detail"> Range ${pct(s.low)}–${pct(s.high)}</span>` : '');
  const row = (label, s) => `<tr><td>${label}</td><td>${acc(s)}${range(s)}</td></tr>`;
  const mini = (head, rows, cls2 = '') => `<div class="panel tr-mini ${cls2}"><h3>${head}</h3><table><tbody>${rows}</tbody></table></div>`;

  const head = `<div class="pagehead"><h1>${esc(title || `${name} Track Record`)}</h1>
    <p class="key-line"><span>Saved before the game. Graded after it. Nothing edited.</span><span>6-pick flex breaks even at ${pct(BE, 1)} a pick</span></p></div>`;
  const wrap = (body) => { el.innerHTML = `<div class="tr-page">${head}${body}</div>`; };
  if (!track || !Array.isArray(track.plays)) { wrap('<div class="empty"><h3>No Track Record Yet</h3><p>The first leans are saved with the next data update, before their games start.</p></div>'); return; }
  const s = track.summary?.leagues?.[league] || null;
  const mine = track.plays.filter((p) => p.league === league);
  const pending = mine.filter((p) => p.result === 'pending');
  const graded = mine.filter((p) => p.result !== 'pending');
  const waiting = pending.length || s?.pending || 0;
  const entries = (track.entries || []).filter((e) => e.league === league);

  // ---- headline ----
  const headline = s && s.all.n
    ? `<div class="tr-headline"><b class="${cls(s.all)}">${pct(s.all.accuracy)}</b><span>${s.all.wins} of ${plural(s.all.n, `${name} lean`)} correct${s.all.enough ? '' : `. Too few to judge: it takes ${ENOUGH}.`}</span>
      <span class="tr-sub">Last 7 days: ${s.last7?.n ? `<b class="${cls(s.last7)}">${pct(s.last7.accuracy)}</b>, ${s.last7.wins} of ${s.last7.n}` : 'none graded'}</span></div>`
    : `<div class="banner"><b>No ${name} games have been graded yet.</b> ${waiting ? `${plural(waiting, 'lean is', 'leans are')} saved and waiting on ${waiting === 1 ? 'its game' : 'their games'}. Accuracy appears here once the first games finish.` : 'Leans are saved here before each game and graded once it finishes.'}</div>`;

  const u = s?.units;
  const tiles = s && s.all.n ? `<div class="tiles">
    <div class="tile"><label>Record</label><b>${s.all.wins}-${s.all.losses}-${s.all.pushes}</b><small>Wins, losses, ties</small></div>
    ${showStakes ? `<div class="tile"><label>Units</label><b class="${tone(u?.unitsWon)}">${u?.unitsStaked ? signedU(u.unitsWon) : '–'}</b><small>${u?.unitsStaked ? `${u.unitsStaked}u risked on ${u.n} picks` : 'No staked picks graded'}</small></div>` : ''}
    <div class="tile"><label>Waiting</label><b>${waiting}</b><small>Leans not played yet</small></div>
  </div>` : '';

  // ---- breakdowns ----
  let breakdowns = '';
  if (s && s.all.n) {
    const strength = mini('By Strength', Object.entries(STRENGTH).map(([k, label]) => row(label, s.byStrength?.[k])).join(''));
    const side = mini('Over vs Under', row('<span class="tag o">Over</span>', s.bySide?.over) + row('<span class="tag u">Under</span>', s.bySide?.under));
    const kinds = mini('By Type', Object.entries(KIND).filter(([k]) => s.byKind?.[k]).map(([k, label]) => row(label, s.byKind[k])).join(''));
    const pop = mini('Popular Players', row('Top 25 Names', s.byPopularity?.star) + row('Everyone Else', s.byPopularity?.rest), 'detail');
    const mk = (s.byMarket || []).filter((m) => m.n);
    const stats = mini('By Stat', mk.map((m, i) => row(esc(T(m.label)), m).replace('<tr>', i < 5 ? '<tr>' : '<tr class="detail">')).join('') || '<tr><td class="muted">No results yet</td></tr>');
    const reasons = (s.byReason || []).filter((r) => r.with.n);
    const good = reasons.filter((r) => r.with.enough && r.with.accuracy >= BE);
    const bad = reasons.filter((r) => r.needsReview || (r.with.enough && r.with.accuracy < 0.5));
    const rest = reasons.filter((r) => !good.includes(r) && !bad.includes(r));
    const rline = (r) => `<li><b>${esc(r.name)}</b> ${acc(r.with)}${r.needsReview ? ' <span class="tag w">Needs Review</span>' : ''}<span class="detail muted small">. When it pointed against the lean: ${r.against.n ? `${pct(r.against.accuracy)}, ${r.against.wins} of ${r.against.n}` : 'none'}</span></li>`;
    const reasonBlock = `<div class="panel tr-mini tr-reasons"><h3>By Reason</h3><p class="muted small">Accuracy when the reason backed the lean.</p>
      <div class="tr-cols"><div><div class="lbl">Working</div><ul>${good.map(rline).join('') || `<li class="muted small">None proven yet. It takes ${ENOUGH} graded leans at ${pct(BE, 1)} or better.</li>`}</ul></div>
      <div><div class="lbl">Not Working</div><ul>${bad.map(rline).join('') || '<li class="muted small">None flagged yet.</li>'}</ul></div></div>
      ${rest.length ? `<div class="detail"><div class="lbl">Still Collecting</div><ul>${rest.map(rline).join('')}</ul></div>` : ''}</div>`;
    const cal = (s.calibration || []).filter((c) => c.n);
    const calBlock = cal.length ? `<div class="panel tr-mini detail"><h3>Did the Chances Hold Up?</h3><table><thead><tr><th>We Said</th><th>Average</th><th>Actually Hit</th></tr></thead><tbody>${cal.map((c) => `<tr><td>${esc(c.bucket)}%</td><td>${pct(c.predicted)}</td><td>${acc(c)}</td></tr>`).join('')}</tbody></table></div>` : '';
    breakdowns = `<div class="tr-grid">${strength}${side}${kinds}${stats}${pop}${calBlock}</div>${reasonBlock}`;
  }

  wrap(`${headline}${tiles}${breakdowns}
    ${entriesBlock(entries, track.payoutNote, ctx)}
    ${pendingBlock(pending, ctx)}
    ${gradedBlock(graded, ctx)}
    <p class="note">Updated ${esc(when(track.generatedAt))}. Ties and voids (the player did not play) are left out of accuracy.</p>`);
}

const pickText = (p, { esc, T }) => `<span class="tag ${p.side === 'over' ? 'o' : 'u'}">${p.side === 'over' ? 'Over' : 'Under'}</span> <b>${esc(p.line)}</b> ${esc(T(p.market))}`;
const resultTag = (r) => { const [s, c, t] = RESULT[r] || RESULT.pending; return `<span class="tr-res ${c}" title="${t}">${s}</span>`; };
const kindTag = (p, { showStakes, KIND }) => (p.kind === 'staked' ? (showStakes ? `<span class="tag b">${p.units}u</span>` : `<span class="tag b" data-tip="The posted price paid more than the estimated chance needed.">${KIND.staked}</span>`) : p.kind === 'top' ? '<span class="tag b" data-tip="One of the strongest cases on the board that day.">Strongest</span>' : '<span class="tag ref" data-tip="A lean graded as a win or a loss.">Lean</span>');
/** A grading note (why a result stands, a stat correction, a did-not-play) is shown for any result. */
const noteLine = (p, esc) => (p.note ? `<div class="small muted tr-note">${esc(p.note)}</div>` : '');

function who(p, { league, esc, playerHref, faceFor }) {
  const name = `<b>${esc(p.player)}</b>`;
  const linked = p.league === league && playerHref && p.group ? `<a href="${playerHref({ id: p.playerId, group: p.group }, p.marketKey, p.line)}">${name}</a>` : name;
  return `<div class="tr-who">${faceFor && p.playerId ? faceFor(p.league || league, p.playerId, p.player) : ''}${linked}<span class="muted small">${esc(p.team || '')}${p.opp ? ` ${p.home == null || p.home === p.team ? 'vs' : '@'} ${esc(p.opp)}` : ''}</span></div>`;
}

function entriesBlock(entries, note, ctx) {
  if (!entries.length) return '';
  const { esc } = ctx;
  const statusTag = (e) => (e.status === 'graded'
    ? `<span class="tag ${e.flexMultiplier > 0 ? 'o' : 'u'}">${e.hits} of ${e.size} Hit</span>`
    : e.status === 'pending' ? `<span class="tag ref">${e.hits} of ${e.size} Hit · ${e.pending} to Play</span>`
    : `<span class="tag w" data-tip="A tie or a player who did not play shrinks a pick'em entry. Check the payout in the app.">${e.hits} of ${e.size} Hit · Check the App</span>`);
  const payout = (e) => (e.status === 'graded' ? `<div class="small">Flex <b class="${e.flexMultiplier > 0 ? 'over' : 'under'}">${e.flexMultiplier}x</b> · Power <b class="${e.powerMultiplier > 0 ? 'over' : 'under'}">${e.powerMultiplier}x</b> <span class="muted">on assumed payouts</span></div>` : '');
  return `<section class="tr-section">
    <h2>Pick'em Entries</h2>
    <p class="note above">Six-pick entries saved before the first game. Check the current payouts in your app. <span class="detail">${esc(note || '')}</span></p>
    <div class="tr-entries">${entries.map((e) => `<div class="panel tr-entry">
      <div class="tr-entry-head"><b>Entry ${esc(e.name)}</b> <span class="muted small">${esc(e.slate || LEAGUE_NAMES[e.league] || '')}</span> ${statusTag(e)}</div>
      ${e.theme ? `<div class="muted small tr-theme detail">${esc(e.theme)}</div>` : ''}
      ${payout(e)}
      <ul class="tr-legs">${e.legs.map((l) => `<li class="tr-leg ${l.result}">${resultTag(l.result)} ${who({ ...l, league: e.league, group: e.league === 'mlb' ? null : 'all', home: null }, ctx)} <span class="tr-leg-pick">${pickText(l, ctx)}${noteLine(l, esc)}</span> <span class="tr-actual">${l.actual == null ? (l.result === 'void' ? '<span class="muted small">Did not play</span>' : '') : `<span class="muted small">Actual</span> <b>${esc(l.actual)}</b>`}</span></li>`).join('')}${Number(e.lockedLegs) > 0 ? `<li class="tr-leg tr-leg-locked">${LOCK}<span>${plural(Number(e.lockedLegs), 'leg')} hidden until the ${Number(e.lockedLegs) === 1 ? 'game finishes' : 'games finish'}</span>${ctx.cta ? `<a class="link small" href="#/pricing">Premium</a>` : ''}</li>` : ''}</ul>
    </div>`).join('')}</div></section>`;
}

const KIND_ORDER = { staked: 0, top: 1, lean: 2 };

function pendingBlock(plays, ctx) {
  const { league, esc, cta, lockedPending } = ctx;
  // Open picks on locked games are held back from free visitors: say how many, once, with the way to see them.
  const locked = lockedPending > 0 ? `<div class="tr-locked">${LOCK}<b>${lockedPending === 1 ? '1 open pick is Premium' : `${lockedPending} open picks are Premium`}</b><span>Each one shows here for everyone once its game is graded.</span>${cta ? `<a class="btn primary" href="${esc(cta.href)}">${esc(cta.label)}</a>` : ''}</div>` : '';
  if (!plays.length && locked) return `<section class="tr-section"><h2>Waiting on Games</h2>${locked}</section>`;
  if (!plays.length) return `<section class="tr-section"><h2>Waiting on Games</h2><div class="empty"><h3>Nothing Waiting</h3><p>New ${LEAGUE_NAMES[league] || ''} leans are saved before each game, once lines are posted.</p></div></section>`;
  const sorted = [...plays].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || Date.parse(a.start) - Date.parse(b.start) || String(a.player).localeCompare(String(b.player)));
  const main = sorted.filter((p) => p.kind !== 'lean');
  const leans = sorted.filter((p) => p.kind === 'lean').slice(0, 300);
  const tr = (p, extra = '') => `<tr${extra}><td class="small">${esc(when(p.start))}</td><td>${who(p, ctx)}</td><td>${pickText(p, ctx)}</td><td class="n price">${odds(p.price)}</td><td>${kindTag(p, ctx)}</td><td class="small tr-why detail">${esc(p.reasons?.[0]?.text || '')}</td></tr>`;
  return `<section class="tr-section">
    <h2>Waiting on Games <span class="muted small">${main.length} strongest, ${plays.length - main.length} other leans</span></h2>
    ${locked}
    <div class="table-wrap tr-table"><table><thead><tr><th>Game</th><th>Player</th><th>Lean</th><th class="n">Price</th><th>Type</th><th class="detail">Main Reason</th></tr></thead><tbody>
    ${main.map((p) => tr(p)).join('') || '<tr><td colspan="6" class="muted small">None of the strongest cases are waiting.</td></tr>'}
    ${leans.map((p) => tr(p, ' class="detail"')).join('')}
    </tbody></table></div>
    ${plays.length - main.length ? '<p class="note simple-only">Detailed mode lists the other leans.</p>' : ''}</section>`;
}

function gradedBlock(plays, ctx) {
  const { esc, showStakes } = ctx;
  if (!plays.length) return '<section class="tr-section"><h2>Finished</h2><div class="empty"><h3>Nothing Graded Yet</h3><p>Each lean is graded once its game is final. Results show here, newest first.</p></div></section>';
  const sorted = [...plays].sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || String(a.player).localeCompare(String(b.player)));
  const shown = sorted.slice(0, 300);
  return `<section class="tr-section">
    <h2>Finished <span class="muted small">Newest first</span></h2>
    <div class="table-wrap tr-table"><table><thead><tr><th>Date</th><th>Player</th><th>Lean</th><th>Type</th><th class="n detail">Price</th><th>Actual</th><th class="c">Result</th>${showStakes ? '<th class="n">Units</th>' : ''}</tr></thead><tbody>
    ${shown.map((p, i) => `<tr class="tr-row ${p.result}${i >= 40 ? ' detail' : ''}"><td class="small">${esc(day(p.start))}</td><td>${who(p, ctx)}</td><td>${pickText(p, ctx)}</td><td>${kindTag(p, ctx)}</td><td class="n price detail">${odds(p.price)}</td><td class="tr-actualcell">${p.actual == null ? `<span class="muted small">${p.result === 'void' ? 'Did not play' : '–'}</span>` : `<b>${esc(p.actual)}</b>`}${noteLine(p, esc)}</td><td class="c">${resultTag(p.result)}</td>${showStakes ? `<td class="n ${tone(p.profit)}">${p.kind === 'staked' ? signedU(p.profit) : '<span class="muted small">–</span>'}</td>` : ''}</tr>`).join('')}
    </tbody></table></div>
    ${sorted.length > 40 ? `<p class="note simple-only">Showing the newest 40. Detailed mode shows up to ${shown.length}.</p>` : ''}</section>`;
}
