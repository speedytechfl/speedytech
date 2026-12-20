// Track record + accuracy page. Every call the board made is saved before the game and graded
// after it. Pure render: renderTrack(el, { track, league, esc, playerHref }).
// `track` is the parsed site/data/track.json, or null/undefined when it is missing.

const LEAGUE_NAMES = { nba: 'NBA', nfl: 'NFL', mlb: 'MLB' };
const RESULT = { win: ['W', 'o', 'Win'], loss: ['L', 'u', 'Loss'], push: ['P', 'push', 'Push'], void: ['V', 'void', 'Void'], pending: ['–', 'pending', 'Pending'] };
const KIND = { staked: 'Staked', top: 'Top picks', lean: 'Other leans' };
const STRENGTH = { '1.5-2.5': 'Mild', '2.5-4': 'Solid', '4+': 'Strong' };
const ENOUGH_DEFAULT = 30, BREAK_EVEN_DEFAULT = 0.542;

const odds = (p) => (p === null || p === undefined ? '–' : p > 0 ? `+${p}` : String(p));
const pct = (x) => (x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`);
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

export function renderTrack(el, { track, league, esc, playerHref } = {}) {
  esc ||= (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ENOUGH = track?.enough || ENOUGH_DEFAULT, BE = track?.breakEven || BREAK_EVEN_DEFAULT;
  const name = LEAGUE_NAMES[league] || (league || '').toUpperCase();

  // Green: above break-even on enough picks. Red: under 50% on enough picks. Otherwise neutral.
  const cls = (s) => (!s || !s.enough || s.accuracy === null ? '' : s.accuracy >= BE ? 'over' : s.accuracy < 0.5 ? 'under' : '');
  const acc = (s) => (!s || !s.n ? '<span class="muted">no results yet</span>'
    : `<b class="${cls(s)}">${pct(s.accuracy)}</b> <span class="muted small">(${s.wins} of ${s.n})${s.enough ? '' : ' · too few to judge'}</span>`);
  const range = (s) => (s?.n ? `<span class="muted small detail"> range ${pct(s.low)}–${pct(s.high)}</span>` : '');
  const row = (label, s, extra = '') => `<tr><td>${label}</td><td>${acc(s)}${range(s)}</td>${extra}</tr>`;
  const mini = (title, rows, cls2 = '') => `<div class="panel tr-mini ${cls2}"><h4>${title}</h4><table><tbody>${rows}</tbody></table></div>`;

  const intro = `<div class="tr-intro panel"><b>Track record</b>
    <p class="small">Every call is saved <b>before</b> the game and graded after. Nothing is edited later.</p>
    <p class="small muted">50% = coin flip. A 6-pick flex needs about ${Math.round(BE * 1000) / 10}% per pick to break even.</p></div>`;
  if (!track || !Array.isArray(track.plays)) {
    el.innerHTML = `${intro}<div class="empty"><h3>No track record yet</h3>It appears after the next data update.</div>`;
    return;
  }
  const s = track.summary?.leagues?.[league] || null;
  const all = track.summary?.overall || null;
  const mine = track.plays.filter((p) => p.league === league);
  const pending = mine.filter((p) => p.result === 'pending');
  const graded = mine.filter((p) => p.result !== 'pending');
  const waiting = s?.pending ?? pending.length;

  // ---- headline ----
  let headline;
  if (s && s.all.n) {
    headline = `<div class="tr-headline"><span>${name} picks correct:</span> <b class="${cls(s.all)}">${pct(s.all.accuracy)}</b> <span class="muted">(${s.all.wins} of ${s.all.n})</span>${s.all.enough ? '' : ' <span class="tag ref">too few to judge</span>'}
      <span class="tr-sub">Last 7 days: ${s.last7?.n ? `<b class="${cls(s.last7)}">${pct(s.last7.accuracy)}</b> <span class="muted">(${s.last7.wins} of ${s.last7.n})</span>` : '<span class="muted">none</span>'}${all && all.all.n !== s.all.n ? ` · All leagues: ${acc(all.all)}` : ''}</span></div>`;
  } else {
    headline = `<div class="tr-headline"><span>${name} accuracy starts after the first games finish.</span>
      <span class="tr-sub"><b>${waiting}</b> pick${waiting === 1 ? '' : 's'} waiting on games.${all?.all?.n ? ` All leagues so far: ${acc(all.all)}` : ''}</span></div>`;
  }

  // ---- tiles: record + units (staked only) ----
  const u = s?.units;
  const tiles = s && s.all.n ? `<div class="tiles">
    <div class="tile"><label>Record</label><b>${s.all.wins}-${s.all.losses}-${s.all.pushes}</b><small>win-loss-push</small></div>
    <div class="tile"><label>Units (staked)</label><b class="${tone(u?.unitsWon)}">${u?.unitsStaked ? signedU(u.unitsWon) : '–'}</b><small>${u?.unitsStaked ? `${u.unitsStaked}u risked on ${u.n} picks` : 'no staked picks graded'}</small></div>
    <div class="tile"><label>ROI</label><b class="${tone(u?.roi)}">${u?.unitsStaked ? `${u.roi > 0 ? '+' : ''}${pct(u.roi)}` : '–'}</b><small>${u?.unitsStaked ? `${u.n} picks${u.enough ? '' : ' · too few'}` : 'staked picks only'}</small></div>
    <div class="tile"><label>Waiting</label><b>${waiting}</b><small>picks not played yet</small></div>
  </div>` : '';

  // ---- breakdowns ----
  let breakdowns = '';
  if (s && s.all.n) {
    const strength = mini('By pick strength', Object.entries(STRENGTH).map(([k, label]) => row(label, s.byStrength?.[k])).join(''));
    const side = mini('Over vs under', row('<span class="tag o">OVER</span>', s.bySide?.over) + row('<span class="tag u">UNDER</span>', s.bySide?.under));
    const kinds = mini('By pick type', Object.entries(KIND).filter(([k]) => s.byKind?.[k]).map(([k, label]) => row(label, s.byKind[k])).join(''));
    const pop = mini('Popular players', row('Top-25 names', s.byPopularity?.star) + row('Everyone else', s.byPopularity?.rest), 'detail');
    const mk = (s.byMarket || []).filter((m) => m.n);
    const stats = mini('By stat', mk.map((m, i) => row(esc(m.label), m).replace('<tr>', i < 5 ? '<tr>' : '<tr class="detail">')).join('') || '<tr><td class="muted">no results yet</td></tr>');
    // Reasons: what's working / what isn't (needs enough picks either way).
    const reasons = (s.byReason || []).filter((r) => r.with.n);
    const good = reasons.filter((r) => r.with.enough && r.with.accuracy >= BE);
    const bad = reasons.filter((r) => r.needsReview || (r.with.enough && r.with.accuracy < 0.5));
    const rest = reasons.filter((r) => !good.includes(r) && !bad.includes(r));
    const rline = (r) => `<li><b>${esc(r.name)}</b> ${acc(r.with)}${r.needsReview ? ' <span class="tag u">needs review</span>' : ''}<span class="detail muted small"> · when it pointed against the pick: ${r.against.n ? `${pct(r.against.accuracy)} (${r.against.wins} of ${r.against.n})` : 'none'}</span></li>`;
    const reasonBlock = `<div class="panel tr-mini tr-reasons"><h4>Reasons <span class="muted small">accuracy when the reason backed the pick</span></h4>
      <div class="tr-cols"><div><div class="over small"><b>What's working</b></div><ul>${good.map(rline).join('') || `<li class="muted small">None proven yet (needs ${ENOUGH}+ picks at ${pct(BE)}+).</li>`}</ul></div>
      <div><div class="under small"><b>What isn't</b></div><ul>${bad.map(rline).join('') || '<li class="muted small">None flagged yet.</li>'}</ul></div></div>
      ${rest.length ? `<div class="detail"><div class="muted small"><b>Still collecting</b></div><ul>${rest.map(rline).join('')}</ul></div>` : ''}</div>`;
    const cal = (s.calibration || []).filter((c) => c.n);
    const calBlock = cal.length ? `<div class="panel tr-mini detail"><h4>Did the odds we gave come true? <span class="muted small">calibration</span></h4><table><thead><tr><th>We said</th><th>Average</th><th>Actually hit</th></tr></thead><tbody>${cal.map((c) => `<tr><td>${esc(c.bucket)}%</td><td>${pct(c.predicted)}</td><td>${acc(c)}</td></tr>`).join('')}</tbody></table></div>` : '';
    breakdowns = `<div class="tr-grid">${strength}${side}${kinds}${stats}${pop}${calBlock}</div>${reasonBlock}`;
  }

  el.innerHTML = `${intro}${headline}${tiles}
    ${track.plays.length ? '' : '<div class="empty"><h3>Nothing recorded yet</h3>Picks are saved automatically before each game.</div>'}
    ${breakdowns}
    ${entriesBlock(track.entries, league, track.payoutNote, esc, playerHref)}
    ${pendingBlock(pending, league, esc, playerHref)}
    ${gradedBlock(graded, league, esc, playerHref)}
    <p class="muted small tr-foot">Updated ${esc(when(track.generatedAt))}. Pushes and voids (player did not play) are left out of accuracy. Units count staked picks only.</p>`;
}

const pickText = (p, esc) => `<span class="tag ${p.side === 'over' ? 'o' : 'u'}">${p.side === 'over' ? 'OVER' : 'UNDER'}</span> <b>${esc(p.line)}</b> ${esc(p.market)}`;
const resultTag = (r) => { const [s, c, t] = RESULT[r] || RESULT.pending; return `<span class="tr-res ${c}" title="${t}">${s}</span>`; };
const kindTag = (p) => (p.kind === 'staked' ? `<span class="tag b">${p.units}u</span>` : p.kind === 'top' ? '<span class="tag o" title="Top pick: in the Top plays strip or strong reasons. No stake.">TOP</span>' : '<span class="tag ref" title="A lean with no stake: graded win/loss only.">LEAN</span>');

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
    <p class="muted small">6-pick entries saved before kickoff. <span class="detail">${esc(note || '')}</span></p>
    <div class="tr-entries">${entries.map((e) => `<div class="panel tr-entry">
      <div class="tr-entry-head"><b>Entry ${esc(e.name)}</b> <span class="muted small">${esc(e.slate || LEAGUE_NAMES[e.league] || '')}</span> ${statusTag(e)}</div>
      ${e.theme ? `<div class="muted small tr-theme detail">${esc(e.theme)}</div>` : ''}
      ${payout(e)}
      <ul class="tr-legs">${e.legs.map((l) => `<li class="tr-leg ${l.result}">${resultTag(l.result)} ${who({ ...l, league: e.league, group: e.league === 'mlb' ? null : 'all', home: null }, league, esc, e.league === league ? playerHref : null)} <span class="tr-leg-pick">${pickText(l, esc)}</span> <span class="tr-actual">${l.actual == null ? (l.result === 'void' ? '<span class="muted small">did not play</span>' : '') : `<span class="muted small">actual</span> <b>${esc(l.actual)}</b>`}</span></li>`).join('')}</ul>
    </div>`).join('')}</div></section>`;
}

const KIND_ORDER = { staked: 0, top: 1, lean: 2 };

function pendingBlock(plays, league, esc, playerHref) {
  if (!plays.length) return `<section class="tr-section"><h3>Waiting on games</h3><div class="empty">No ${LEAGUE_NAMES[league] || ''} picks waiting. New ones are saved before each game.</div></section>`;
  const sorted = [...plays].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || Date.parse(a.start) - Date.parse(b.start) || (b.units || 0) - (a.units || 0));
  const main = sorted.filter((p) => p.kind !== 'lean');
  const leans = sorted.filter((p) => p.kind === 'lean').slice(0, 300);
  const tr = (p, extra = '') => `<tr${extra}><td class="small">${esc(when(p.start))}</td><td>${who(p, league, esc, playerHref)}</td><td>${pickText(p, esc)}</td><td>${odds(p.price)}</td><td>${kindTag(p)}</td><td class="small tr-why detail">${esc(p.reasons?.[0]?.text || '')}</td></tr>`;
  return `<section class="tr-section">
    <h3>Waiting on games <span class="muted small">${main.length} staked/top · ${plays.length - main.length} other leans</span></h3>
    <div class="table-wrap tr-table"><table><thead><tr><th>Game</th><th>Player</th><th>Pick</th><th>Price</th><th>Type</th><th class="detail">Main reason</th></tr></thead><tbody>
    ${main.map((p) => tr(p)).join('') || '<tr><td colspan="6" class="muted small">No staked or top picks waiting.</td></tr>'}
    ${leans.map((p) => tr(p, ' class="detail"')).join('')}
    </tbody></table></div>
    ${plays.length - main.length ? '<p class="muted small simple-only">Other leans are listed in Detailed mode.</p>' : ''}</section>`;
}

function gradedBlock(plays, league, esc, playerHref) {
  if (!plays.length) return `<section class="tr-section"><h3>Finished picks</h3><div class="empty">Nothing graded yet. Picks are graded once their game is final.</div></section>`;
  const sorted = [...plays].sort((a, b) => Date.parse(b.start) - Date.parse(a.start) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || String(a.player).localeCompare(String(b.player)));
  const shown = sorted.slice(0, 300);
  return `<section class="tr-section">
    <h3>Finished picks <span class="muted small">newest first</span></h3>
    <div class="table-wrap tr-table"><table><thead><tr><th>Date</th><th>Player</th><th>Pick</th><th>Type</th><th class="detail">Price</th><th>Actual</th><th>Result</th><th>Units</th></tr></thead><tbody>
    ${shown.map((p, i) => `<tr class="tr-row ${p.result}${i >= 40 ? ' detail' : ''}"><td class="small">${esc(day(p.start))}</td><td>${who(p, league, esc, playerHref)}</td><td>${pickText(p, esc)}</td><td>${kindTag(p)}</td><td class="detail">${odds(p.price)}</td><td>${p.actual == null ? `<span class="muted small" title="${esc(p.note || '')}">${p.result === 'void' ? 'did not play' : '–'}</span>` : `<b>${esc(p.actual)}</b>`}</td><td>${resultTag(p.result)}</td><td class="${tone(p.profit)}">${p.kind === 'staked' ? signedU(p.profit) : '<span class="muted small">–</span>'}</td></tr>`).join('')}
    </tbody></table></div>
    ${sorted.length > 40 ? `<p class="muted small simple-only">Showing the newest 40. Detailed mode shows up to ${shown.length}.</p>` : ''}</section>`;
}
