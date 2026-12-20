import { LEAGUES, LEAGUE_KEYS, bucketOf } from './lib/markets.js';
import * as D from './lib/data.js';
import { americanToImplied, americanToDecimal, probToAmerican, devigTwoWay, expectedValue, kellyFraction, mean, arbStakes } from './lib/edge.js';

const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (p, d = 0) => (p === null || p === undefined || Number.isNaN(p) ? '–' : `${(p * 100).toFixed(d)}%`);
const signed = (p, d = 1) => (p === null || Number.isNaN(p) ? '–' : `${p >= 0 ? '+' : ''}${(p * 100).toFixed(d)}%`);
const odds = (a) => (a === null || a === undefined ? '–' : a > 0 ? `+${a}` : `${a}`);
const f1 = (v) => (v === null || v === undefined ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1));
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const day = (iso) => new Date(iso).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };

const S = { meta: null, league: null, view: null, h: null, live: null, board: { source: 'book', market: 'all', game: 'all', side: 'all', q: '', sort: 'pop', dir: -1, limit: 250 }, pop: store.get('pop', 'stars'), breakEven: store.get('breakEven', 0.5425), unit: store.get('unit', 10), theirs: store.get('theirs', {}) };
const VIEWS = [['props', 'Props board'], ['pickem', "Pick'em edge"], ['arbs', 'Arbs & middles'], ['games', 'Games & odds'], ['defense', 'Defense vs position'], ['injuries', 'Injuries']];

// ---------- small render helpers ----------
const logo = (t) => (S.h.teams[t]?.logo ? `<img class="logo" src="${esc(S.h.teams[t].logo)}" alt="" loading="lazy" onerror="this.remove()">` : '');
function hrCell(st) {
  if (!st || st.rate === null) return '<span class="hr h-na">–</span>';
  const r = st.rate, c = r >= 0.75 ? 'g3' : r >= 0.62 ? 'g2' : r > 0.52 ? 'g1' : r >= 0.48 ? '' : r >= 0.38 ? 'r1' : r >= 0.25 ? 'r2' : 'r3';
  return `<span class="hr ${c ? `h-${c}` : ''}">${Math.round(r * 100)}%<small>${st.hits}/${st.hits + st.misses}</small></span>`;
}
function rankCell(d, n) {
  if (!d) return '<span class="faint">–</span>';
  const q = (d[1] - 1) / Math.max(1, n - 1); // 0 = stingiest, 1 = most generous
  const c = q >= 0.8 ? 'g3' : q >= 0.6 ? 'g1' : q <= 0.2 ? 'r3' : q <= 0.4 ? 'r1' : '';
  return `<span class="rank ${c ? `h-${c}` : ''}" data-tip="Allows ${d[0]} per game — ranked ${d[1]} of ${n} (1 = allows the least)">${d[1]}</span>`;
}
const leanTag = (r) => (r.why.verdict === 'none' ? '<span class="tag ref" data-tip="The factors do not agree strongly enough to lean either way">NO LEAN</span>' : `<span class="tag ${r.lean === 'over' ? 'o' : 'u'}">${r.lean === 'over' ? 'OVER' : 'UNDER'}</span>`);
function roleTag(p) {
  if (S.league !== 'nba') return '';
  const s = D.series(S.h, p, 'min');
  if (s.length < 8) return '';
  const a = mean(s.slice(0, 5).map((x) => x.v)), b = mean(s.map((x) => x.v));
  if (Math.abs(a - b) < 3 || Math.abs(a - b) / b < 0.15) return '';
  return ` <span class="tag w" data-tip="Minutes: last 5 avg ${a.toFixed(1)} vs season ${b.toFixed(1)}. His role has changed, so older games are less relevant.">MIN ${a > b ? '▲' : '▼'}</span>`;
}
/** Last-10 strip: one bar per game, oldest to newest, coloured against the line. Bars open the hover card. */
function spark(p, marketKey, line, n = 10, w = 86, h = 26) {
  const g = D.relevantGames(S.h, p, marketKey).slice(0, n).reverse();
  if (!g.length) return '';
  const max = Math.max(line || 0, ...g.map((x) => x.v), 1), bw = w / n, y = (v) => 2 + (h - 4) * (1 - v / max);
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" data-gp="${p.group}|${p.id}|${marketKey}|${line ?? ''}">${g.map((x, i) => `<rect data-gi="${g.length - 1 - i}" x="${(n - g.length + i) * bw + 1}" y="${Math.min(y(x.v), h - 3)}" width="${bw - 2}" height="${Math.max(2, h - 1 - y(x.v))}" rx="1.5" fill="${line === null || line === undefined ? 'var(--muted)' : x.v > line ? 'var(--over)' : x.v < line ? 'var(--under)' : 'var(--push)'}"/>`).join('')}${line !== null && line !== undefined ? `<line x1="0" x2="${w}" y1="${y(line)}" y2="${y(line)}" stroke="var(--text)" stroke-width="1" stroke-dasharray="2 2" opacity=".7"/>` : ''}</svg>`;
}
const injTag = (i) => (i ? ` <span class="tag w" data-tip="${esc(i.status)} — ${esc(i.note)}">${esc(i.status.toUpperCase().slice(0, 12))}</span>` : '');
const playerHref = (p, m, line) => `#/${S.league}/player/${p.group}/${p.id}/${m}${line !== undefined && line !== null ? `/${line}` : ''}`;

// ---------- routing ----------
async function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (!S.meta) S.meta = await D.loadMeta().catch(() => null);
  if (!S.meta) { app.innerHTML = '<div class="empty"><h3>No data yet</h3>Run <code>npm run update</code> (or wait for the first scheduled update) and reload.</div>'; return; }
  if (['tools', 'about'].includes(parts[0])) { S.league = null; S.view = parts[0]; chrome(); (parts[0] === 'tools' ? viewTools : viewAbout)(); return; }
  let league = LEAGUE_KEYS.includes(parts[0]) ? parts[0] : null;
  if (!league) {
    const saved = store.get('league', null);
    league = S.meta.leagues[saved]?.games ? saved : ['nfl', 'nba', 'mlb'].find((k) => S.meta.leagues[k]?.state === 'in-season' && S.meta.leagues[k]?.games) || LEAGUE_KEYS.find((k) => S.meta.leagues[k]?.games);
    location.replace(`#/${league}/props`); return;
  }
  store.set('league', league);
  const changed = league !== S.league;
  S.league = league; S.view = parts[1] || 'props';
  chrome();
  if (changed || !S.h) {
    app.innerHTML = '<div class="loading">Loading…</div>';
    try { [S.h, S.live] = await Promise.all([D.loadHistory(league), D.loadLive(league)]); }
    catch (e) { app.innerHTML = `<div class="empty"><h3>${esc(LEAGUES[league].name)} data is not available yet</h3>${esc(e.message)}</div>`; return; }
    S.board.market = 'all'; S.board.game = 'all'; S.board.q = ''; S.board.side = 'all';
    if (!D.bookRows(S.h, S.live).length) { S.board.source = 'ref'; } else S.board.source = 'book';
  }
  const fn = { props: viewBoard, pickem: viewPickem, arbs: viewArbs, games: viewGames, defense: viewDefense, injuries: viewInjuries, player: () => viewPlayer(parts[2], parts[3], parts[4], parts[5]) }[S.view] || viewBoard;
  window.scrollTo(0, 0);
  fn();
}

function chrome() {
  $('#leagueTabs').innerHTML = ['nfl', 'nba', 'mlb'].map((k) => {
    const m = S.meta.leagues[k];
    return `<a href="#/${k}/props" class="${k === S.league ? 'on' : ''}" data-tip="${m ? `${esc(m.season)} · ${esc(m.state)}` : 'no data'}">${LEAGUES[k].name}<span class="dot ${m?.state === 'in-season' ? 'live' : ''}"></span></a>`;
  }).join('');
  const lv = S.league ? VIEWS.map(([k, label]) => `<a href="#/${S.league}/${k}" class="${S.view === k ? 'on' : ''}">${label}</a>`).join('') : '';
  $('#viewTabs').innerHTML = `${lv}<a href="#/tools" class="${S.view === 'tools' ? 'on' : ''}">Calculators</a><a href="#/about" class="${S.view === 'about' ? 'on' : ''}">How it works</a>`;
  freshness();
}
function freshness() {
  if (!S.meta?.generatedAt) return;
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(S.meta.generatedAt)) / 60000));
  const el = $('#fresh');
  el.className = `fresh ${mins > 45 ? 'stale' : ''}`;
  el.innerHTML = `<span class="pulse"></span>Updated ${mins < 1 ? 'just now' : mins < 90 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`}`;
  el.title = `Data rebuilt ${new Date(S.meta.generatedAt).toLocaleString()}`;
}
function stateBanner() {
  const m = S.meta.leagues[S.league]; let out = '';
  if (m && !m.ok) out += `<div class="banner">The last update for ${LEAGUES[S.league].name} failed (${esc(m.error)}). Showing the previous data.</div>`;
  if (S.h.state !== 'in-season') out += `<div class="banner">${LEAGUES[S.league].name} is out of season. Showing the completed ${esc(S.h.season)} season${S.live.next ? ` — next game ${esc(new Date(S.live.next.date).toLocaleDateString([], { month: 'long', day: 'numeric' }))} (${esc(S.live.next.label)})` : ''}. Lines here are reference lines, not sportsbook lines.</div>`;
  return out;
}

// ---------- props board ----------
const SORTS = { pop: (r) => (r.star ? -r.star : null), player: (r) => r.player.n, line: (r) => r.line, l5: (r) => r.l5.rate, l10: (r) => r.l10.rate, l20: (r) => r.l20.rate, season: (r) => r.season.rate, vs: (r) => r.vsOpp?.rate ?? null, split: (r) => r.split?.rate ?? null, avg: (r) => r.l10.avg - r.line, streak: (r) => (r.streak.side === 'over' ? 1 : -1) * r.streak.length, why: (r) => Math.abs(r.why.score), play: (r) => (r.bet ? r.bet.units * 10 + Math.max(0, r.bet.ev) : null), dvp: (r) => r.dvp?.[1] ?? null, implied: (r) => r.mkt?.over ?? null, edge: (r) => Math.abs(r.edge) };
function viewBoard() {
  const b = S.board, cfg = S.h.cfg;
  if (b.source === 'ref' && b.market === 'all') b.market = cfg.markets[0].key;
  let rows = b.source === 'book' ? D.bookRows(S.h, S.live) : D.referenceRows(S.h, S.live, b.market);
  const games = [...new Map(rows.filter((r) => r.game).map((r) => [r.game.id, r.game])).values()].sort((x, y) => x.date.localeCompare(y.date));
  const have = new Set(rows.map((r) => r.marketKey));
  if (b.market !== 'all') rows = rows.filter((r) => r.marketKey === b.market);
  if (b.game !== 'all') rows = rows.filter((r) => r.game?.id === b.game);
  if (b.side !== 'all') rows = rows.filter((r) => r.why.verdict === b.side);
  const stars = S.pop === 'stars';
  if (stars && b.market !== 'all' && !D.isOffenseMarket(S.league, b.market)) b.market = b.source === 'book' ? 'all' : cfg.markets[0].key;
  if (stars && !b.q) rows = rows.filter((r) => D.isStarRow(S.h, r));
  if (b.q) { const q = b.q.toLowerCase(); rows = rows.filter((r) => r.player.n.toLowerCase().includes(q) || r.player.t.toLowerCase() === q); }
  if (b.market !== 'all') rows = rows.filter((r) => r.marketKey === b.market);
  const key = SORTS[b.sort] || SORTS.edge;
  rows.sort((x, y) => { const a = key(x), c = key(y); if (a === null || a === undefined) return 1; if (c === null || c === undefined) return -1; return typeof a === 'string' ? b.dir * a.localeCompare(c) : b.dir * (a - c); });
  // Overs at the top, no-lean in the middle, unders at the bottom; the chosen sort applies inside each group.
  const grp = (r) => (r.lean === 'over' && r.why.verdict === 'over' ? 0 : r.why.verdict === 'under' ? 2 : 1);
  rows = rows.map((r, i) => [r, i]).sort((x, y) => grp(x[0]) - grp(y[0]) || x[1] - y[1]).map((x) => x[0]);
  const priced = rows.some((r) => r.mkt);
  const top = b.q ? { rows: [] } : D.topPlays(rows);
  const th = (k, label, cls = 'n', tip = '') => `<th class="${cls} sort ${b.sort === k ? 'sorted' : ''}" data-sort="${k}" ${tip ? `data-tip="${esc(tip)}"` : ''}>${label}${b.sort === k ? (b.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`;
  const mk = (b.source === 'book' ? cfg.markets.filter((m) => have.has(m.key)) : cfg.markets).filter((m) => !stars || D.isOffenseMarket(S.league, m.key));
  app.innerHTML = `${stateBanner()}
  <h1>${LEAGUES[S.league].name} props board</h1>
  <p class="sub">Every hit rate is how often the player went <b>over</b> the line. Green = overs hitting, red = unders hitting. ${stars ? `Showing the <b>top ${D.STAR_COUNT[S.league]} offensive players</b> and offensive stats only, biggest names first. ` : ''}Over picks are listed at the top, under picks at the bottom. ${b.source === 'book' ? `Lines: ${esc((S.live.lines.sources || []).join(' + ') || 'none')}.` : 'These are <b>reference lines</b> (last-10 average), not sportsbook lines — open a player to set the real line.'}</p>
  ${top.rows.length ? `<div class="topplays"><div class="tp-head"><b>Top plays</b> <span class="muted small">${top.staked ? 'strongest suggested stakes right now — price, reasons and recent form all agree' : 'strongest leans by reasons (no prices posted, so no stakes)'}</span></div><div class="tp-row">${top.rows.map((r) => { const side = r.bet?.units ? r.bet.side : r.why.verdict; const reason = r.why.list.find((x) => x.dir === (side === 'over' ? 1 : -1)); return `<a class="tp" href="${playerHref(r.player, r.marketKey, r.line)}"><div class="tp-top"><b>${esc(r.player.n)}</b>${r.bet?.units ? `<span class="tag o">${r.bet.units}u</span>` : ''}</div><div class="small muted">${esc(r.player.t)}${r.opp ? ` ${r.isHome ? 'vs' : '@'} ${esc(r.opp)}` : ''}</div><div class="tp-pick"><span class="tag ${side === 'over' ? 'o' : 'u'}">${side.toUpperCase()}</span> <b>${r.line}</b> ${esc(r.market.label)}${r.bet?.units ? ` <span class="price muted">${odds(r.bet.price)}</span>` : ''}</div>${spark(r.player, r.marketKey, r.line, 10, 150, 30)}<div class="small muted tp-why">${reason ? esc(reason.text) : ''}</div></a>`; }).join('')}</div></div>` : ''}
  <div class="controls">
    ${popSeg()}
    <div class="seg" id="src"><button data-v="book" class="${b.source === 'book' ? 'on' : ''}">Sportsbook lines</button><button data-v="ref" class="${b.source === 'ref' ? 'on' : ''}">All players</button></div>
    <select id="mkt">${b.source === 'book' ? '<option value="all">All markets</option>' : ''}${mk.map((m) => `<option value="${m.key}" ${b.market === m.key ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
    <select id="gm"><option value="all">All games</option>${games.map((g) => `<option value="${g.id}" ${b.game === g.id ? 'selected' : ''}>${g.away} @ ${g.home} · ${esc(when(g.date))}</option>`).join('')}</select>
    <div class="seg" id="side">${[['all', 'Both'], ['over', 'Overs'], ['under', 'Unders']].map(([v, l]) => `<button data-v="${v}" class="${b.side === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <input type="text" id="bq" placeholder="Filter player / team" value="${esc(b.q)}" style="width:170px">
    <span class="count">${rows.length} props</span>
  </div>
  ${rows.length ? `<div class="table-wrap"><table><thead><tr>
    ${th('player', 'Player', 'sticky')}${th('pop', '#', 'c', 'Popularity rank among offensive players. No public source publishes betting volume, so this ranks players by recent offensive production.')}<th>Prop</th>${th('line', 'Line')}${priced ? `<th class="n" data-tip="Sportsbook price for over / under">O / U</th>${th('implied', 'Mkt', 'n', "The sportsbook's own probability of the over with its margin removed")}` : ''}
    <th class="c" data-tip="His last 10 games, oldest to newest, against this line. Hover a bar for that game.">Last 10</th>${th('l5', 'L5', 'c')}${th('l10', 'L10', 'c')}${th('l20', 'L20', 'c')}${th('season', 'Season', 'c')}${th('vs', 'vs Opp', 'c', 'Games against this opponent this season')}${th('split', 'H/A', 'c', 'Only home games if he is home next, only away games if away')}
    ${th('avg', 'L10 avg', 'n', 'Last-10 average and how far it is from the line')}${th('streak', 'Streak', 'c')}${th('dvp', 'Opp', 'c', 'How much the opponent allows to this position in this stat. Green = generous, red = stingy.')}
    ${th('why', 'Reasons', 'c', 'How many independent factors point to the over (green) and the under (red): form, role, teammates out, matchup, blowout risk, rest, weather, price. Hover a row for the top reasons; open the player for all of them.')}
    ${priced ? th('play', 'Play', 'c', 'Suggested stake in units (1 unit = 1% of bankroll) from quarter-Kelly on the conservative estimate, at the posted price. Pass = the price does not pay enough for the estimated chance.') : ''}
    ${th('edge', 'Edge', 'n', priced ? 'Season hit rate shrunk toward the market probability, minus the market probability. Positive leans over.' : 'Season hit rate shrunk toward 50%, minus 50%. No price is published, so this is a lean, not an expected value.')}
  </tr></thead><tbody>${rows.slice(0, b.limit).map(boardRow(priced)).join('')}</tbody></table></div>${rows.length > b.limit ? `<p class="small muted" style="text-align:center"><a href="#" id="more" class="over">Show all ${rows.length}</a></p>` : ''}`
    : `<div class="empty"><h3>Nothing to show</h3>${b.source === 'book' ? 'No sportsbook lines are posted for upcoming games right now. Switch to “All players”.' : 'No players match.'}</div>`}`;
  $('#src').onclick = (e) => { const v = e.target.dataset.v; if (v) { b.source = v; b.market = v === 'book' ? 'all' : cfg.markets[0].key; b.limit = 250; viewBoard(); } };
  bindPop(viewBoard);
  $('#side').onclick = (e) => { if (e.target.dataset.v) { b.side = e.target.dataset.v; viewBoard(); } };
  $('#mkt').onchange = (e) => { b.market = e.target.value; viewBoard(); };
  $('#gm').onchange = (e) => { b.game = e.target.value; viewBoard(); };
  $('#bq').oninput = (e) => { b.q = e.target.value; clearTimeout(viewBoard.t); viewBoard.t = setTimeout(() => { viewBoard(); const i = $('#bq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 250); };
  if ($('#more')) $('#more').onclick = (e) => { e.preventDefault(); b.limit = 5000; viewBoard(); };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { const k = el.dataset.sort; if (b.sort === k) b.dir *= -1; else { b.sort = k; b.dir = k === 'player' ? 1 : -1; } viewBoard(); }; });
  app.querySelectorAll('tr.click').forEach((tr) => { tr.onclick = () => { location.hash = tr.dataset.href; }; });
}
const boardRow = (priced) => (r) => {
  const p = r.player, b = r.lineRec?.books[0], open = r.lineRec?.open;
  const moved = open && open.line !== null && open.line !== r.line ? `<div class="move" data-tip="Opened at ${open.line}">${r.line > open.line ? '▲' : '▼'} from ${open.line}</div>` : '';
  const diff = r.l10.avg - r.line;
  return `<tr class="click" data-href="${playerHref(p, r.marketKey, r.line)}">
  <td class="sticky"><div class="who"><b>${esc(p.n)}${injTag(r.injury)}${roleTag(p)}</b><span>${logo(p.t)}${esc(p.t)}${p.p ? ` · ${esc(p.p)}` : ''}${r.opp ? ` · ${r.isHome ? 'vs' : '@'} ${esc(r.opp)}` : ''}${r.game ? ` · ${esc(when(r.game.date))}` : ''}</span></div></td>
  <td class="c">${r.star ? `<span class="${r.star <= 25 ? 'star' : 'faint'}">${r.star}</span>` : '<span class="faint">–</span>'}</td>
  <td>${esc(r.market.label)} ${leanTag(r)}</td>
  <td class="n"><b>${r.line}</b>${r.reference ? ' <span class="tag ref">REF</span>' : ''}${moved}</td>
  ${priced ? `<td class="n price">${b ? `${odds(b.o)} / ${odds(b.u)}` : '–'}</td><td class="n">${r.mkt ? pct(r.mkt.over) : '–'}</td>` : ''}
  <td class="c">${spark(r.player, r.marketKey, r.line)}</td><td class="c">${hrCell(r.l5)}</td><td class="c">${hrCell(r.l10)}</td><td class="c">${hrCell(r.l20)}</td><td class="c">${hrCell(r.season)}</td><td class="c">${hrCell(r.vsOpp)}</td><td class="c">${hrCell(r.split)}</td>
  <td class="n">${f1(r.l10.avg)} <span class="${diff >= 0 ? 'over' : 'under'} small">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}</span></td>
  <td class="c">${r.streak.length >= 2 ? `<span class="${r.streak.side}">${r.streak.side === 'over' ? 'O' : 'U'}${r.streak.length}</span>` : '<span class="faint">–</span>'}</td>
  <td class="c">${rankCell(r.dvp, r.dvpTeams)}</td>
  <td class="c" data-tip="${esc(r.why.list.filter((x) => x.dir).slice(0, 3).map((x) => `${x.dir > 0 ? '▲' : '▼'} ${x.label}: ${x.text}`).join('  •  ') || 'No factor points clearly either way.')}"><span class="over">▲${r.why.pro}</span> <span class="under">▼${r.why.con}</span></td>
  ${priced ? `<td class="c">${playCell(r.bet)}</td>` : ''}
  <td class="n"><b class="${r.edge >= 0 ? 'over' : 'under'}">${signed(r.edge)}</b></td></tr>`;
};
const money = (v) => `$${Math.abs(v).toFixed(v >= 100 ? 0 : 2)}`;
function playCell(b) {
  if (!b) return '<span class="faint">–</span>';
  if (!b.units) return `<span class="faint" data-tip="Estimated chance ${pct(b.prob, 1)} vs ${pct(b.breakEven, 1)} needed at ${odds(b.price)}. Best side: ${b.side} at ${odds(b.price)}, expected value ${signed(b.ev)} per dollar. Pass because ${esc(b.stop || 'the edge is too small')}.">Pass</span>`;
  return `<span class="tag o" data-tip="${b.side.toUpperCase()} at ${odds(b.price)} (${esc(b.book)}). Estimated chance ${pct(b.prob, 1)} vs ${pct(b.breakEven, 1)} needed. Risk ${money(b.units * S.unit)} to win ${money(b.units * S.unit * b.winPerUnit)}. Expected value ${signed(b.ev)} per dollar.">${b.units}u ${b.side === 'over' ? 'O' : 'U'}</span>`;
}

const popSeg = () => `<div class="seg" id="pop" data-tip="Popular = the league's top offensive players and offensive stats only. Ranked by offensive production, because no public source publishes betting volume."><button data-v="stars" class="${S.pop === 'stars' ? 'on' : ''}">★ Popular</button><button data-v="all" class="${S.pop === 'all' ? 'on' : ''}">Everyone</button></div>`;
function bindPop(view) { $('#pop').onclick = (e) => { const v = e.target.dataset.v; if (v) { S.pop = v; store.set('pop', v); view(); } }; }

// ---------- pick'em edge ----------
/** Sportsbook-implied fair probability of the over at any line the book prices. */
function fairAt(player, marketKey, line) {
  const lines = D.playerLines(S.live, player, marketKey);
  const main = lines.find((l) => l.main);
  const m = D.marketProb(main);
  if (!m) return null;
  if (line === main.line) return { over: m.over, exact: true, main };
  const alt = lines.find((l) => l.line === line && l.books[0]?.o !== null);
  if (!alt) return { over: null, main, mainProb: m };
  // Alt prices are one-sided: strip the same margin the main market carries.
  return { over: Math.min(0.99, americanToImplied(alt.books[0].o) / (1 + m.hold)), exact: false, main };
}
function viewPickem() {
  const be = S.breakEven;
  const rows = D.bookRows(S.h, S.live).filter((r) => r.mkt && (S.pop !== 'stars' || D.isStarRow(S.h, r))).map((r) => {
    const k = `${S.league}|${r.player.id}|${r.marketKey}`;
    const theirs = S.theirs[k]?.gid === r.game?.id ? S.theirs[k].line : null;
    const line = theirs ?? r.line;
    const fair = fairAt(r.player, r.marketKey, line);
    const pOver = fair?.over ?? null;
    const side = pOver === null ? null : pOver >= 0.5 ? 'over' : 'under';
    const p = pOver === null ? null : Math.max(pOver, 1 - pOver);
    return { r, k, theirs, line, pOver, side, p, edge: p === null ? null : p - be, exact: fair?.exact };
  }).sort((a, b) => ({ over: 0, under: 2 }[a.side] ?? 1) - ({ over: 0, under: 2 }[b.side] ?? 1) || (a.side === 'under' ? (a.p ?? -1) - (b.p ?? -1) : (b.p ?? -1) - (a.p ?? -1)));
  app.innerHTML = `${stateBanner()}<h1>Pick'em edge finder</h1>
  <p class="sub">PrizePicks, Betr and Underdog pay fixed multipliers, so a leg is only worth taking when its true chance beats the break-even for your entry type. This page uses the sportsbook's own price with the margin removed as the "true chance". Type the line your app shows in <b>Their line</b> — if it differs from the sportsbook line, the row is re-priced from the sportsbook's alternate ladder.</p>
  <div class="controls">
    ${popSeg()}
    <label>Break-even per leg <select id="be">${[[0.5425, '54.3% — 5 or 6-pick flex'], [0.5774, '57.7% — 2-pick power (3x)'], [0.5848, '58.5% — 3-pick power (5x)'], [0.5623, '56.2% — 4-pick power (10x)'], [0.5238, '52.4% — a -110 sportsbook bet']].map(([v, l]) => `<option value="${v}" ${Math.abs(v - be) < 1e-4 ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <span class="small muted">Payout tables change — check your app and pick the closest.</span><span class="count">${rows.filter((x) => x.edge > 0).length} legs beat break-even</span>
  </div>
  ${rows.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th class="n">Book line</th><th class="n">O / U</th><th class="c">Their line</th><th class="c">Side</th><th class="n" data-tip="Sportsbook probability for that side with the margin removed">Fair</th><th class="n">vs break-even</th><th class="c">Last 10</th><th class="c" data-tip="How often he went OVER this line in his last 10">L10 over</th><th class="c" data-tip="How often he went OVER this line this season">Season over</th></tr></thead><tbody>
  ${rows.slice(0, 400).map(({ r, k, theirs, pOver, side, p, edge, exact }) => `<tr>
    <td class="sticky"><a href="${playerHref(r.player, r.marketKey, theirs ?? r.line)}"><div class="who"><b>${esc(r.player.n)}${injTag(r.injury)}${roleTag(r.player)}</b><span>${logo(r.player.t)}${esc(r.player.t)} ${r.opp ? `${r.isHome ? 'vs' : '@'} ${esc(r.opp)}` : ''} · ${esc(when(r.game?.date || r.lineRec.start))}</span></div></a></td>
    <td>${esc(r.market.label)}</td><td class="n"><b>${r.line}</b></td><td class="n price">${odds(r.mkt.o)} / ${odds(r.mkt.u)}</td>
    <td class="c"><input type="number" step="0.5" class="theirs" data-k="${esc(k)}" data-gid="${esc(r.game?.id || '')}" value="${theirs ?? ''}" placeholder="${r.line}" style="width:74px;text-align:center;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:4px"></td>
    <td class="c">${side ? `<span class="tag ${side === 'over' ? 'o' : 'u'}">${side.toUpperCase()}</span>` : '<span class="faint" data-tip="The sportsbook does not price this exact line">no price</span>'}</td>
    <td class="n">${p === null ? '–' : `${pct(p, 1)}${exact ? '' : '<span class="faint" data-tip="Estimated from the alternate ladder"> ≈</span>'}`}</td>
    <td class="n"><b class="${edge > 0 ? 'over' : edge === null ? 'faint' : 'under'}">${edge === null ? '–' : signed(edge)}</b></td>
    <td class="c">${spark(r.player, r.marketKey, theirs ?? r.line)}</td><td class="c">${hrCell(D.summarize(D.relevantGames(S.h, r.player, r.marketKey).slice(0, 10), theirs ?? r.line))}</td><td class="c">${hrCell(D.summarize(D.relevantGames(S.h, r.player, r.marketKey), theirs ?? r.line))}</td></tr>`).join('')}
  </tbody></table></div>` : `<div class="empty"><h3>No priced sportsbook lines right now</h3>${S.league === 'nfl' ? 'The free DraftKings feed publishes NFL lines without prices, so NFL legs cannot be priced here. Use the props board for hit rates, or add an Odds API key (see How it works).' : 'Priced lines appear when the sportsbook posts them for upcoming games.'}</div>`}`;
  bindPop(viewPickem);
  $('#be').onchange = (e) => { S.breakEven = Number(e.target.value); store.set('breakEven', S.breakEven); viewPickem(); };
  app.querySelectorAll('input.theirs').forEach((el) => { el.onchange = () => { const v = el.value === '' ? null : Number(el.value); if (v === null || !Number.isFinite(v)) delete S.theirs[el.dataset.k]; else S.theirs[el.dataset.k] = { line: v, gid: el.dataset.gid }; store.set('theirs', S.theirs); viewPickem(); }; });
}

// ---------- arbitrage & middles ----------
function viewArbs() {
  const { arbs, middles, books } = D.arbRows(S.h, S.live);
  const who = (x) => `<a href="${playerHref(x.player, x.market.key, x.over.line)}"><div class="who"><b>${esc(x.player.n)}</b><span>${logo(x.player.t)}${esc(x.player.t)}${x.game ? ` · ${esc(when(x.game.date))}` : ''}</span></div></a>`;
  const leg = (l, side) => `${side} ${l.line} <span class="price">${odds(l.price)}</span> <span class="muted small">${esc(l.book)}</span>`;
  app.innerHTML = `${stateBanner()}<h1>Arbitrage &amp; middles</h1>
  <p class="sub"><b>Arbitrage</b>: the over at one book and the under at another on the same line, priced so that together they cost less than they pay — a profit either way. <b>Middle</b>: the over on a lower line and the under on a higher line at different books; you win both if he lands in between, and give up a small, known amount if he does not. Both need prices from two different books.</p>
  ${books.length < 2 ? `<div class="banner">Only one priced book is loaded right now${books.length ? ` (${esc(books.join(', '))})` : ''}, so there is nothing to compare. One book never pays a profit on both of its own sides. To scan automatically, add an Odds API key (see How it works). Until then, type any two prices you see in your apps into the <a class="over" href="#/tools">arbitrage calculator</a>.</div>` : ''}
  <h2>Arbitrage (${arbs.length})</h2>
  ${arbs.length ? `<div class="table-wrap" style="max-height:none"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th>Over</th><th>Under</th><th class="n">Stake split per $100</th><th class="n">Guaranteed</th></tr></thead><tbody>${arbs.map((x) => `<tr><td class="sticky">${who(x)}</td><td>${esc(x.market.label)}</td><td>${leg(x.over, 'Over')}</td><td>${leg(x.under, 'Under')}</td><td class="n">${money(x.stakeOver)} / ${money(x.stakeUnder)}</td><td class="n"><b class="over">+${money(x.profit)} (${signed(x.roi)})</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">None right now.</p>'}
  <h2 style="margin-top:18px">Middles (${middles.length})</h2>
  ${middles.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th>Over</th><th>Under</th><th class="n" data-tip="What you give up per $100 staked when he does not land in the window">If it misses</th><th class="n">If it lands</th><th class="c" data-tip="How often his games this season landed inside the window">Landed</th><th class="n" data-tip="Expected profit per $100 using that frequency. Small samples overstate this.">Expected</th></tr></thead><tbody>${middles.map((x) => `<tr><td class="sticky">${who(x)}</td><td>${esc(x.market.label)}</td><td>${leg(x.over, 'Over')}</td><td>${leg(x.under, 'Under')}</td><td class="n"><b class="${x.profit >= 0 ? 'over' : 'under'}">${x.profit >= 0 ? '+' : '−'}${money(x.profit)}</b></td><td class="n over">+${money(x.middlePayout)}</td><td class="c">${x.hits}/${x.n}</td><td class="n"><b class="${x.ev >= 0 ? 'over' : 'under'}">${x.ev >= 0 ? '+' : '−'}${money(x.ev)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">None right now.</p>'}
  <p class="small muted" style="margin-top:14px">Before placing either: check both prices are still live, both books grade the stat the same way, and your limits allow both stakes. Books limit accounts that only bet arbitrage. Pick'em apps cannot be one side of an arbitrage because a single leg cannot be entered alone.</p>`;
}

// ---------- games ----------
function viewGames() {
  const games = S.live.slate;
  const side = (g, t, rec, score, ml) => `<div class="team">${S.h.teams[t]?.logo ? `<img src="${esc(S.h.teams[t].logo)}" alt="" onerror="this.remove()">` : ''}${esc(S.h.teams[t]?.name || t)} <span class="rec">${esc(rec || '')}</span>${g.state !== 'pre' && score !== null ? `<span class="score">${score}</span>` : ml !== null && ml !== undefined ? `<span class="score price" style="font-size:13px">${odds(ml)}</span>` : ''}</div>`;
  const mv = (cur, open, fmt = (x) => x) => (open !== null && open !== undefined && cur !== null && open !== cur ? `<div class="move">open ${fmt(open)}</div>` : '');
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} games &amp; odds</h1><p class="sub">Spread, total and moneyline from ${esc(games.find((g) => g.odds)?.odds.provider || 'the sportsbook')}, with where each line opened. Win % is the moneyline with the book's margin removed.</p>
  ${games.length ? `<div class="grid g2">${games.map((g) => {
    const o = g.odds, dv = o ? devigTwoWay(o.homeML, o.awayML) : null;
    const sp = (x) => (x > 0 ? `+${x}` : `${x}`);
    return `<div class="panel game" data-gid="${g.id}"><div class="when"><span>${g.state === 'in' ? `<span class="live">● LIVE</span> ${esc(g.status)}` : g.state === 'post' ? esc(g.status || 'Final') : esc(when(g.date))}${g.typeLabel && g.type !== 2 ? ` · ${esc(g.typeLabel)}` : ''}</span><span>${esc(g.tv || '')}</span></div>
    ${side(g, g.away, g.awayRecord, g.as, o?.awayML)}${side(g, g.home, g.homeRecord, g.hs, o?.homeML)}
    ${o ? `<div class="odds"><div><label>Spread</label><b>${esc(g.home)} ${o.spread === null ? '–' : sp(o.spread)}</b>${mv(o.spread, o.open?.spread, sp)}</div><div><label>Total</label><b>${o.total ?? '–'}</b> <span class="small muted price">${odds(o.overOdds)}/${odds(o.underOdds)}</span>${mv(o.total, o.open?.total)}</div><div><label>Win %</label><b>${dv ? `${esc(g.home)} ${pct(dv.a)}` : '–'}</b>${mv(o.homeML, o.open?.homeML, odds)}</div></div>` : ''}
    <div class="small muted">${[g.venue, g.indoor === true ? 'indoors' : null, g.weather?.text ? `${g.weather.text}${g.weather.temp !== null ? `, ${g.weather.temp}°F` : ''}` : null, g.note].filter(Boolean).map(esc).join(' · ')}</div>
    ${g.probables ? `<div class="small">Probables: ${['away', 'home'].map((k) => (g.probables[k] ? `<a class="over" href="#/${S.league}/player/pit/${g.probables[k].id}/pk">${esc(g.probables[k].name)}</a>` : 'TBD')).join(' vs ')}</div>` : ''}
    ${g.state === 'pre' ? `<a class="more" href="#" data-game="${g.id}">Props for this game →</a>` : ''}</div>`;
  }).join('')}</div>` : `<div class="empty"><h3>No games on the schedule</h3>${S.live.next ? `Next: ${esc(S.live.next.matchup)}, ${esc(new Date(S.live.next.date).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }))} (${esc(S.live.next.label)}).` : ''}</div>`}`;
  app.querySelectorAll('a.more').forEach((a) => { a.onclick = (e) => { e.preventDefault(); S.board.game = a.dataset.game; S.board.source = 'book'; S.board.market = 'all'; location.hash = `#/${S.league}/props`; }; });
}

// ---------- defense vs position ----------
function viewDefense(bucketArg) {
  const cfg = S.h.cfg, bucket = bucketArg || viewDefense.bucket?.[S.league] || cfg.dvp.buckets[0];
  (viewDefense.bucket ||= {})[S.league] = bucket;
  const teams = Object.keys(S.h.dvp).filter((t) => S.h.dvp[t].b[bucket]);
  const group = S.league === 'mlb' ? (bucket === 'BAT' ? 'bat' : 'pit') : 'all';
  const markets = cfg.markets.filter((m) => m.group === group && m.key !== 'min').filter((m) => { const a = mean(teams.map((t) => S.h.dvp[t].b[bucket][m.key]?.[0]).filter((v) => v !== undefined)); return a !== null && a >= m.min * 0.5; });
  const sortKey = viewDefense.sort || 'team';
  const playing = new Set(S.live.slate.filter((g) => g.state === 'pre').flatMap((g) => [g.home, g.away]));
  teams.sort((a, b) => (sortKey === 'team' ? a.localeCompare(b) : (S.h.dvp[b].b[bucket][sortKey]?.[0] ?? -1) - (S.h.dvp[a].b[bucket][sortKey]?.[0] ?? -1)));
  app.innerHTML = `${stateBanner()}<h1>Defense vs position</h1><p class="sub">Per-game totals each team has allowed to <b>${esc(cfg.dvp.bucketLabels[bucket].toLowerCase())}</b> this season, with league rank (1 = allows the least). Green cells are the softest matchups, red the toughest. Click a column to sort. ● = plays in an upcoming game.</p>
  <div class="controls"><div class="seg" id="bk">${cfg.dvp.buckets.map((k) => `<button data-v="${k}" class="${k === bucket ? 'on' : ''}">${esc(cfg.dvp.bucketLabels[k])}</button>`).join('')}</div></div>
  <div class="table-wrap"><table><thead><tr><th class="sticky sort" data-s="team">Team</th><th class="n">GP</th>${markets.map((m) => `<th class="n sort ${sortKey === m.key ? 'sorted' : ''}" data-s="${m.key}">${esc(m.label)}</th>`).join('')}</tr></thead><tbody>
  ${teams.map((t) => `<tr><td class="sticky">${logo(t)}<b>${esc(t)}</b>${playing.has(t) ? ' <span class="over">●</span>' : ''}</td><td class="n">${S.h.dvp[t].gp}</td>${markets.map((m) => { const d = S.h.dvp[t].b[bucket][m.key]; return `<td class="n">${d ? `${d[0].toFixed(1)} ${rankCell(d, S.h.dvpTeams)}` : '–'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>`;
  $('#bk').onclick = (e) => { if (e.target.dataset.v) { viewDefense.sort = 'team'; viewDefense(e.target.dataset.v); } };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { viewDefense.sort = el.dataset.s; viewDefense(bucket); }; });
}

// ---------- injuries ----------
function viewInjuries() {
  const playing = new Set(S.live.slate.filter((g) => g.state !== 'post').flatMap((g) => [g.home, g.away]));
  const only = viewInjuries.only ?? playing.size > 0;
  const list = S.live.injuries.filter((i) => !only || playing.has(i.team)).sort((a, b) => (a.team || '').localeCompare(b.team || '') || String(b.date).localeCompare(String(a.date)));
  const cls = (s) => (/out|reserve|suspen|60|15|10-day/i.test(s) ? 'u' : /doubt|question|day/i.test(s) ? 'w' : 'ref');
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} injuries</h1><p class="sub">Official statuses with the latest note. A star sitting out changes everyone else's usage — check this before trusting a hit rate.</p>
  <div class="controls"><div class="seg" id="io"><button data-v="1" class="${only ? 'on' : ''}">Teams playing next</button><button data-v="0" class="${only ? '' : 'on'}">All teams</button></div><span class="count">${list.length} players</span></div>
  ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Team</th><th>Player</th><th>Status</th><th>Updated</th><th>Note</th></tr></thead><tbody>${list.map((i) => { const p = i.id && Object.values(S.h.players).map((m) => m.get(i.id)).find(Boolean); return `<tr><td>${i.team ? logo(i.team) : ''}${esc(i.team || i.teamName)}</td><td>${p ? `<a class="over" href="${playerHref(p, S.h.cfg.markets.find((m) => m.group === p.group).key)}"><b>${esc(i.name)}</b></a>` : `<b>${esc(i.name)}</b>`} <span class="muted">${esc(i.pos || '')}</span></td><td><span class="tag ${cls(i.status)}">${esc(i.status)}</span></td><td class="muted">${i.date ? esc(day(i.date)) : ''}</td><td style="white-space:normal;min-width:320px" class="small">${esc(i.note)}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">No injuries listed.</div>'}`;
  $('#io').onclick = (e) => { if (e.target.dataset.v) { viewInjuries.only = e.target.dataset.v === '1'; viewInjuries(); } };
}

// ---------- player ----------
function viewPlayer(group, id, marketKey, lineArg) {
  const p = S.h.players[group]?.get(id);
  if (!p) { app.innerHTML = '<div class="empty"><h3>Player not found</h3>No games this season.</div>'; return; }
  const markets = S.h.cfg.markets.filter((m) => m.group === group);
  const market = S.h.marketByKey[marketKey]?.group === group ? S.h.marketByKey[marketKey] : markets[0];
  const all = D.relevantGames(S.h, p, market.key);
  const lines = D.playerLines(S.live, p, market.key), main = lines.find((l) => l.main);
  const st = (viewPlayer.st ||= { range: 10, split: 'all', vs: false, without: null, script: 'all' });
  const mates = D.keyTeammatesOut(S.h, S.live, p);
  if (st.pid !== p.id) { st.without = null; st.script = 'all'; st.pid = p.id; }
  const mateOff = mates.find((t) => t.mate.id === st.without) || null;
  let line = lineArg !== undefined && Number.isFinite(Number(lineArg)) ? Number(lineArg) : main?.line ?? D.referenceLine(all) ?? 0.5;
  const game = D.nextGameFor(S.live, p.t), opp = game ? (game.home === p.t ? game.away : game.home) : null;
  const filt = (g) => g.filter((x) => (st.split === 'all' || (st.split === 'home') === x.home) && (!st.vs || x.opp === opp) && (!mateOff || (x.team === p.t && !mateOff.played.has(x.gi))) && (st.script === 'all' || (st.script === 'blow') === D.isBlowout(S.league, x)));
  const shown = filt(all).slice(0, st.range === 'all' ? 999 : st.range);
  const sum = D.summarize(shown, line), season = D.summarize(all, line);
  const mkt = main && line === main.line ? D.marketProb(main) : null;
  const rowNow = D.buildRow(S.h, S.live, p, market.key, line, lines.find((l) => l.line === line) || null, game);
  const why = rowNow?.why;
  const e = D.estimate(season, mkt);
  const bucket = bucketOf(S.league, group, p.p, p.p === 'SP'), dvp = opp && bucket ? S.h.dvp[opp]?.b?.[bucket]?.[market.key] : null;
  const inj = S.live.injuryById.get(p.id);
  const shot = S.league === 'mlb' ? `https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_auto:best/v1/people/${p.id}/headshot/67/current` : `https://a.espncdn.com/i/headshots/${S.league}/players/full/${p.id}.png`;
  const go = (m, l) => { location.hash = playerHref(p, m, l); };
  const windows = [['Last 5', all.slice(0, 5)], ['Last 10', all.slice(0, 10)], ['Last 20', all.slice(0, 20)], ['Season', all], ['Home', all.filter((x) => x.home)], ['Away', all.filter((x) => !x.home)]];
  if (opp) windows.push([`vs ${opp}`, all.filter((x) => x.opp === opp)]);
  const grp = S.h.groups[group];
  app.innerHTML = `<div class="phead"><img class="shot" src="${shot}" alt="" onerror="this.remove()"><div><h1>${esc(p.n)}${injTag(inj)}${roleTag(p)}</h1>
    <div class="meta">${logo(p.t)}${esc(S.h.teams[p.t]?.name || p.t)}${p.p ? ` · ${esc(p.p)}` : ''} · ${all.length} games${game ? ` · next: ${game.home === p.t ? 'vs' : '@'} ${esc(opp)} ${esc(when(game.date))}` : ''}</div>${inj ? `<div class="small warn">${esc(inj.note)}</div>` : ''}</div></div>
  <div class="chips" style="margin-bottom:12px">${markets.map((m) => `<span class="chip ${m.key === market.key ? 'on' : ''}" data-m="${m.key}">${esc(m.label)}</span>`).join('')}</div>
  <div class="controls">
    <label>Line <span class="stepper"><button id="dn" aria-label="Lower line">−</button><input id="ln" type="number" step="0.5" value="${line}"><button id="up" aria-label="Raise line">+</button></span></label>
    ${main ? `<span class="chip ${line === main.line ? 'on' : ''}" data-l="${main.line}" data-tip="Sportsbook line">${esc(main.books[0].b)} ${main.line}${main.books[0].o !== null ? ` · ${odds(main.books[0].o)}/${odds(main.books[0].u)}` : ''}</span>${main.open?.line !== null && main.open?.line !== undefined && main.open.line !== main.line ? `<span class="small muted">opened ${main.open.line}</span>` : ''}` : '<span class="tag ref" data-tip="No sportsbook line is posted. This starting line is his last-10 average.">REFERENCE LINE</span>'}
    <div class="seg" id="rg">${[5, 10, 20, 'all'].map((v) => `<button data-v="${v}" class="${String(st.range) === String(v) ? 'on' : ''}">${v === 'all' ? 'Season' : `L${v}`}</button>`).join('')}</div>
    <div class="seg" id="sp">${['all', 'home', 'away'].map((v) => `<button data-v="${v}" class="${st.split === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div>
    ${opp ? `<span class="chip ${st.vs ? 'on' : ''}" id="vs">vs ${esc(opp)} only</span>` : ''}
  </div>
  <div class="controls"><span class="small muted">What if:</span>
    ${mates.map((t) => `<span class="chip ${st.without === t.mate.id ? 'on' : ''}" data-wo="${t.mate.id}" data-tip="Only games ${esc(t.mate.n)} did not play (${esc(t.inj.status)})">Without ${esc(t.mate.n)}</span>`).join('')}
    ${S.league !== 'mlb' ? `<div class="seg" id="sc">${[['all', 'All games'], ['blow', 'Blowouts only'], ['close', 'Close games only']].map(([v, l]) => `<button data-v="${v}" class="${st.script === v ? 'on' : ''}">${l}</button>`).join('')}</div>` : ''}
    ${mates.length ? '' : '<span class="small faint">no key teammates listed out</span>'}
  </div>
  <div class="tiles">
    <div class="tile"><label>Over ${line}</label><b class="${sum.rate === null ? '' : sum.rate >= 0.5 ? 'over' : 'under'}">${pct(sum.rate)}</b><small>${sum.hits} of ${sum.hits + sum.misses}${sum.pushes ? ` · ${sum.pushes} push` : ''}</small></div>
    <div class="tile"><label>Average</label><b>${f1(sum.avg)}</b><small>median ${f1(sum.med)}</small></div>
    <div class="tile" data-tip="95% range for his true over rate given this sample size. Wide range = small sample."><label>Honest range</label><b>${sum.ci ? `${Math.round(sum.ci.low * 100)}–${Math.round(sum.ci.high * 100)}%` : '–'}</b><small>${sum.n} games</small></div>
    ${mkt ? `<div class="tile"><label>Market says</label><b>${pct(mkt.over)}</b><small>no-vig over · fair ${odds(probToAmerican(mkt.over))}</small></div>` : ''}
    <div class="tile" data-tip="Season over rate pulled toward ${mkt ? 'the market probability' : '50%'} by ${D.PRIOR} phantom games, so small samples cannot produce big edges."><label>Estimate</label><b class="${e.edge >= 0 ? 'over' : 'under'}">${pct(e.est)}</b><small>${signed(e.edge)} ${e.edge >= 0 ? 'over' : 'under'} lean</small></div>
    ${rowNow?.bet ? `<div class="tile" data-tip="Quarter-Kelly on the conservative estimate. 1 unit = 1% of bankroll; your unit is set to $${S.unit} on the Calculators page."><label>Bet sizing</label><b class="${rowNow.bet.units ? 'over' : ''}">${rowNow.bet.units ? `${rowNow.bet.units}u ${rowNow.bet.side}` : 'Pass'}</b><small>${rowNow.bet.units ? `risk ${money(rowNow.bet.units * S.unit)} to win ${money(rowNow.bet.units * S.unit * rowNow.bet.winPerUnit)} · EV ${signed(rowNow.bet.ev)}` : esc(rowNow.bet.stop || 'edge too small')}</small></div>` : ''}
    ${dvp ? `<div class="tile"><label>${esc(opp)} allows</label><b>${dvp[0].toFixed(1)}</b><small>rank ${dvp[1]} of ${S.h.dvpTeams} to ${esc(bucket)}</small></div>` : ''}
  </div>
  <div class="cols"><div class="panel pad" data-gp="${group}|${id}|${market.key}|${line}">${chart(shown, line, sum.avg)}</div>
  <div class="grid">
    <div class="panel pad"><h2>Over ${line} by sample</h2><table class="plain"><tbody>${windows.map(([l, g]) => { const s = D.summarize(g, line); return `<tr><td>${esc(l)}</td><td class="c">${hrCell(s)}</td><td class="n muted">avg ${f1(s.avg)}</td></tr>`; }).join('')}</tbody></table></div>
    ${lines.some((l) => !l.main) ? `<div class="panel pad"><h2>Alternate lines</h2><p class="small muted" style="margin-top:-6px">Break-even is what the price needs; compare it with how often he actually cleared it.</p><table class="plain"><thead><tr><th>Over</th><th class="n">Price</th><th class="n">Break-even</th><th class="c">L10</th><th class="c">Season</th></tr></thead><tbody>${lines.filter((l) => l.books[0].o !== null).map((l) => `<tr class="click" data-l="${l.line}"><td><b>${l.line}</b>${l.main ? ' <span class="tag b">MAIN</span>' : ''}</td><td class="n price">${odds(l.books[0].o)}</td><td class="n">${pct(americanToImplied(l.books[0].o))}</td><td class="c">${hrCell(D.summarize(all.slice(0, 10), l.line))}</td><td class="c">${hrCell(D.summarize(all, l.line))}</td></tr>`).join('')}</tbody></table></div>` : ''}
  </div></div>
  ${why ? `<div class="panel pad why" style="margin-top:12px"><h2>Why ${why.verdict === 'none' ? 'there is no clear lean' : `the ${why.verdict} is the lean`} <span class="tag ${why.verdict === 'over' ? 'o' : why.verdict === 'under' ? 'u' : 'ref'}">${why.pro} for the over · ${why.con} for the under</span></h2>
    ${why.list.map((x) => `<div class="reason"><span class="dot ${x.dir > 0 ? 'up' : x.dir < 0 ? 'down' : ''}">${x.dir > 0 ? '▲' : x.dir < 0 ? '▼' : '•'}</span><div><b>${esc(x.label)}</b> <span class="small ${x.dir > 0 ? 'over' : x.dir < 0 ? 'under' : 'faint'}">${x.dir > 0 ? 'favors the over' : x.dir < 0 ? 'favors the under' : 'context'}</span><div class="muted">${esc(x.text)}</div></div></div>`).join('')}
    <p class="small faint" style="margin:8px 0 0">Each reason is weighed separately; small samples are marked and count for less. Use the "What if" buttons above to see only the games that match a situation.</p></div>` : ''}
  <h2 style="margin-top:16px">Every stat, last 10 games</h2>
  <div class="minis">${markets.map((m) => { const ml = D.playerLines(S.live, p, m.key).find((l) => l.main)?.line ?? D.referenceLine(D.relevantGames(S.h, p, m.key)); const sm = D.summarize(D.relevantGames(S.h, p, m.key).slice(0, 10), ml); return `<div class="mini ${m.key === market.key ? 'on' : ''}" data-m="${m.key}"><div class="mini-h"><b>${esc(m.label)}</b><span class="muted small">line ${ml ?? '–'}</span></div>${spark(p, m.key, ml, 10, 190, 44)}<div class="small muted">avg ${f1(sm.avg)} · over ${sm.hits}/${sm.hits + sm.misses}</div></div>`; }).join('')}</div>
  <h2 style="margin-top:16px">Game log <span class="muted small" style="font-weight:400">— hover a date or a bar for the full story of that game</span></h2>
  <div class="table-wrap" style="max-height:420px"><table><thead><tr><th>Date</th><th>Opp</th><th class="n">${esc(market.label)}</th>${grp.stats.map((s) => `<th class="n">${esc(s)}</th>`).join('')}</tr></thead><tbody>${filt(all).map((x) => `<tr data-gp="${group}|${id}|${market.key}|${line}"><td class="hov" data-gx="${x.gi}">${esc(day(x.game.d))}</td><td>${x.home ? 'vs' : '@'} ${esc(x.opp)}</td><td class="n"><b class="${x.v > line ? 'over' : x.v < line ? 'under' : 'muted'}">${f1(x.v)}</b></td>${x.stats.map((v) => `<td class="n">${f1(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  ${S.league === 'nfl' ? '<p class="small muted">Only games where he recorded a stat are listed; a game with no targets or carries does not appear in the box score.</p>' : ''}`;
  const snap = (v) => Math.max(0, Math.round(v * 2) / 2);
  $('#dn').onclick = () => go(market.key, snap(line - (Number.isInteger(line) ? 0.5 : 1)));
  $('#up').onclick = () => go(market.key, snap(line + (Number.isInteger(line) ? 0.5 : 1)));
  $('#ln').onchange = (ev) => { const v = Number(ev.target.value); if (Number.isFinite(v)) go(market.key, v); };
  app.querySelectorAll('[data-m]').forEach((el) => { el.onclick = () => go(el.dataset.m); });
  app.querySelectorAll('[data-l]').forEach((el) => { el.onclick = () => go(market.key, el.dataset.l); });
  $('#rg').onclick = (ev) => { const v = ev.target.dataset.v; if (v) { st.range = v === 'all' ? 'all' : Number(v); viewPlayer(group, id, market.key, line); } };
  $('#sp').onclick = (ev) => { if (ev.target.dataset.v) { st.split = ev.target.dataset.v; viewPlayer(group, id, market.key, line); } };
  if ($('#vs')) $('#vs').onclick = () => { st.vs = !st.vs; viewPlayer(group, id, market.key, line); };
  app.querySelectorAll('[data-wo]').forEach((el) => { el.onclick = () => { st.without = st.without === el.dataset.wo ? null : el.dataset.wo; if (st.without) st.range = 'all'; viewPlayer(group, id, market.key, line); }; });
  if ($('#sc')) $('#sc').onclick = (ev) => { if (ev.target.dataset.v) { st.script = ev.target.dataset.v; if (st.script !== 'all') st.range = 'all'; viewPlayer(group, id, market.key, line); } };
}
function chart(gamesNewestFirst, line, avg) {
  const g = [...gamesNewestFirst].reverse();
  if (!g.length) return '<div class="empty">No games match these filters.</div>';
  const W = 900, H = 320, L = 34, R = 46, T = 18, B = 44, n = g.length;
  const max = Math.max(line, ...g.map((x) => x.v), 1) * 1.14, y = (v) => T + (H - T - B) * (1 - v / max);
  const step = (W - L - R) / n, bw = Math.min(46, step * 0.72), labels = n <= 25;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => max * f / 1.14);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Game by game results against a line of ${line}">
  ${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)" stroke-width="1"/><text x="${L - 6}" y="${y(t) + 3}" text-anchor="end">${Math.round(t)}</text>`).join('')}
  ${g.map((x, i) => { const cx = L + step * i + step / 2, top = y(x.v), c = x.v > line ? 'var(--over)' : x.v < line ? 'var(--under)' : 'var(--push)';
    return `<rect class="bar" x="${cx - bw / 2}" y="${Math.min(top, y(0) - 2)}" width="${bw}" height="${Math.max(2, y(0) - top)}" rx="3" fill="${c}" data-gx="${x.gi}"/>${labels ? `<text class="val" x="${cx}" y="${Math.min(top, y(0) - 2) - 4}" text-anchor="middle">${f1(x.v)}</text><text x="${cx}" y="${H - B + 14}" text-anchor="middle">${x.home ? '' : '@'}${esc(x.opp)}</text><text class="hov" data-gx="${x.gi}" x="${cx}" y="${H - B + 26}" text-anchor="middle">${esc(day(x.game.d))}</text>` : ''}`; }).join('')}
  ${avg !== null ? `<line class="avg" x1="${L}" x2="${W - R}" y1="${y(avg)}" y2="${y(avg)}"/>` : ''}
  <line class="ln" x1="${L}" x2="${W - R}" y1="${y(line)}" y2="${y(line)}"/><text class="lnlabel" x="${W - R + 5}" y="${y(line) + 4}">${line}</text>
  <text x="${L}" y="${H - 6}">oldest → most recent · dashed = line · dotted blue = average</text></svg>`;
}

// ---------- calculators + about ----------
function viewTools() {
  app.innerHTML = `<h1>Calculators</h1><p class="sub">The same math the board uses. American odds throughout.</p><div class="grid g2">
  <div class="panel pad tool"><h2>Remove the vig (two-way market)</h2><div class="row"><label>Over / side A<input id="va" value="-120"></label><label>Under / side B<input id="vb" value="+100"></label></div><div class="out" id="vout"></div></div>
  <div class="panel pad tool"><h2>Expected value &amp; Kelly stake</h2><div class="row"><label>Your price<input id="ep" value="+105"></label><label>True win chance %<input id="ew" value="52"></label><label>Bankroll $<input id="eb" value="1000"></label></div><div class="out" id="eout"></div></div>
  <div class="panel pad tool"><h2>Arbitrage / middle (two books)</h2><div class="row"><label>Over price (book A)<input id="ao" value="+110"></label><label>Under price (book B)<input id="au" value="+105"></label><label>Total to stake $<input id="at" value="100"></label></div><div class="out" id="aout"></div></div>
  <div class="panel pad tool"><h2>Your unit size</h2><div class="row"><label>1 unit in $ (about 1% of bankroll)<input id="us" value="${S.unit}"></label></div><div class="out">The board's "Play" column and each player's bet sizing use this to show risk and profit in dollars.</div></div>
  <div class="panel pad tool"><h2>Odds converter</h2><div class="row"><label>American<input id="ca" value="-110"></label></div><div class="out" id="cout"></div></div>
  <div class="panel pad tool"><h2>Parlay / pick'em entry</h2><div class="row"><label>Legs: true win % each, comma separated<input id="pl" value="58, 57, 60" style="width:230px"></label><label>Payout multiplier (x)<input id="pm" value="5"></label></div><div class="out" id="pout"></div></div></div>`;
  const A = (id) => Number(String($(id).value).replace('+', ''));
  const run = () => {
    const d = devigTwoWay(A('#va'), A('#vb'));
    $('#vout').innerHTML = d ? `Fair chance: <b>${pct(d.a, 1)}</b> / <b>${pct(d.b, 1)}</b> · fair odds ${odds(probToAmerican(d.a))} / ${odds(probToAmerican(d.b))} · book margin ${pct(d.hold, 1)}` : 'Enter two American prices, e.g. -120 and +100.';
    const p = Number($('#ew').value) / 100, ev = expectedValue(p, A('#ep')), k = kellyFraction(p, A('#ep'));
    $('#eout').innerHTML = Number.isNaN(ev) ? 'Enter a price and a win chance.' : `EV: <b class="${ev >= 0 ? 'over' : 'under'}">${signed(ev)}</b> per dollar · break-even ${pct(americanToImplied(A('#ep')), 1)} · full Kelly ${pct(k, 1)} of bankroll = $${(k * Number($('#eb').value)).toFixed(0)} <span class="muted">(most bettors stake a quarter of that: $${(k * Number($('#eb').value) / 4).toFixed(0)})</span>`;
    const ar = arbStakes(A('#ao'), A('#au'), Number($('#at').value));
    $('#aout').innerHTML = ar ? `Bet <b>${money(ar.stakeOver)}</b> on the over and <b>${money(ar.stakeUnder)}</b> on the under. ${ar.isArb ? `<b class="over">Arbitrage: +${money(ar.profit)} (${signed(ar.roi)}) whichever side wins.</b>` : `<b class="under">Not an arbitrage: −${money(ar.profit)} (${signed(ar.roi)}) when one side wins.</b>`} If the two bets are on different lines and he lands between them, both win: <b>+${money(ar.middlePayout)}</b>.` : 'Enter two American prices and a total stake.';
    const u = Number($('#us').value); if (u > 0 && u !== S.unit) { S.unit = u; store.set('unit', u); }
    const dec = americanToDecimal(A('#ca'));
    $('#cout').innerHTML = Number.isNaN(dec) ? 'Enter American odds.' : `Decimal <b>${dec.toFixed(3)}</b> · implied chance <b>${pct(1 / dec, 1)}</b> · profit on $100: $${((dec - 1) * 100).toFixed(2)}`;
    const legs = $('#pl').value.split(',').map((s) => Number(s) / 100).filter((x) => x > 0 && x < 1), mult = Number($('#pm').value);
    const hit = legs.reduce((a, b) => a * b, 1);
    $('#pout').innerHTML = legs.length && mult > 0 ? `All ${legs.length} legs hit: <b>${pct(hit, 1)}</b> · EV <b class="${hit * mult - 1 >= 0 ? 'over' : 'under'}">${signed(hit * mult - 1)}</b> per dollar · each leg needs ${pct(Math.pow(1 / mult, 1 / legs.length), 1)} to break even <span class="muted">(assumes legs are independent)</span>` : 'Enter leg chances and a payout multiplier.';
  };
  app.querySelectorAll('input').forEach((i) => { i.oninput = run; }); run();
}
function viewAbout() {
  const m = S.meta;
  app.innerHTML = `<div class="prose"><h1>How it works</h1>
  <p>EdgeBoard rebuilds itself from public data on a schedule. Nothing here is proprietary: it is the same box scores and posted lines the paid tools repackage.</p>
  <h2>Where the numbers come from</h2><ul>
  <li><b>NBA &amp; NFL</b> game logs, schedules, injuries, weather and game odds: ESPN's public API.</li><li><b>MLB</b> game logs, schedule and probable pitchers: the official MLB Stats API.</li>
  <li><b>Prop lines</b>: DraftKings lines as republished by ESPN. NBA lines include prices and the alternate ladder; NFL lines come without prices.</li>
  <li><b>More sportsbooks</b> (optional): add a key from the-odds-api.com as the <code>ODDS_API_KEY</code> repository secret and their books are merged in.</li>
  <li><b>PrizePicks, Betr, Underdog</b>: these apps block automated access, so their lines are not pulled. Type their line on the Pick'em page and it is priced against the sportsbook.</li></ul>
  <h2>How to read it</h2><ul>
  <li><b>Hit rate</b> = how often the player went over the line in that sample. Pushes are left out.</li>
  <li><b>Mkt</b> = the sportsbook's own probability once its margin is removed. This is the number to beat, and it is usually sharper than any hit rate.</li>
  <li><b>Edge</b> = season hit rate pulled toward the market probability, minus the market probability. It shrinks small samples on purpose.</li>
  <li><b>Reasons</b> = separate factors weighed for and against the over: season record, recent form, playing time, key teammates out (with his numbers without them), matchup, earlier meetings, home/road, blowout risk from the spread, game total, back-to-backs, weather, the sportsbook's price and line movement. The OVER / UNDER tag appears only when they agree strongly enough.</li>
  <li><b>Play</b> = a stake in units (1 unit = 1% of bankroll) from quarter-Kelly on a deliberately cautious estimate at the posted price, capped at 1 unit. A stake only appears when the price pays enough, the reasons and the last 10 games agree with the side, the sample is big enough, and there is no role change or injury flag. Most rows say Pass, and hovering shows why. These stakes come from a model that has not been tracked against results yet. That is how disciplined bettors operate: few bets, sized small, only when the price pays more than the chance requires.</li>
  <li><b>Opp</b> = how much the opponent allows to that position. <b>MIN ▲▼</b> = his minutes have changed, so old games mislead.</li></ul>
  <h2>What it cannot do</h2><ul>
  <li>No tool makes betting profitable by itself. Books price injuries and role changes faster than a hit rate reflects them; a "90% over" with a heavily juiced price is usually the market knowing something.</li>
  <li>The most reliable edges are structural: a pick'em line that is softer than the sportsbook's no-vig price, or a better price at one book than the market consensus.</li>
  <li>NFL box scores only list players who recorded a stat, so zero-touch games are missing from NFL logs.</li></ul>
  <h2>Data status</h2><table class="plain"><thead><tr><th>League</th><th>Season</th><th class="n">Games</th><th class="n">Players</th><th class="n">Prop lines</th><th>Last update</th></tr></thead><tbody>${Object.entries(m.leagues).map(([k, v]) => `<tr><td>${LEAGUES[k]?.name || k}</td><td>${esc(v.season)} · ${esc(v.state)}</td><td class="n">${v.games}</td><td class="n">${v.players}</td><td class="n">${v.propLines}</td><td>${v.ok ? esc(new Date(v.updatedAt).toLocaleString()) : `<span class="under">failed: ${esc(v.error)}</span>`}</td></tr>`).join('')}</tbody></table></div>`;
}

// ---------- search, tooltips, refresh ----------
const search = $('#search'), results = $('#searchResults');
search.oninput = () => {
  if (!S.h) return;
  const found = D.searchPlayers(S.h, search.value);
  results.hidden = !found.length;
  results.innerHTML = found.map((p) => `<a href="${playerHref(p, S.h.cfg.markets.find((m) => m.group === p.group).key)}"><b>${esc(p.n)}</b><span class="muted">${esc(p.t)} · ${esc(p.p || S.h.groups[p.group].label || '')}</span></a>`).join('');
};
search.onkeydown = (e) => { if (e.key === 'Enter' && results.firstChild) { location.hash = results.firstChild.getAttribute('href'); search.blur(); } if (e.key === 'Escape') search.blur(); };
search.onblur = () => setTimeout(() => { results.hidden = true; search.value = ''; }, 180);
const tip = $('#tip');
document.addEventListener('mousemove', (e) => {
  const gEl = e.target.closest?.('[data-gi],[data-gx]');
  const el = gEl || e.target.closest?.('[data-tip]');
  if (!el) { tip.hidden = true; return; }
  if (gEl && S.h) {
    const [group, pid, mk, ln] = (gEl.closest('[data-gp]')?.dataset.gp || '').split('|');
    const p = S.h.players[group]?.get(pid);
    const list = p ? D.relevantGames(S.h, p, mk) : [];
    const x = gEl.dataset.gx !== undefined ? list.find((y) => String(y.gi) === gEl.dataset.gx) : list[Number(gEl.dataset.gi)];
    if (!x) { tip.hidden = true; return; }
    const c = D.gameContext(S.h, p, mk, x, ln === '' ? null : Number(ln));
    tip.innerHTML = `<div class="gc-h"><b>${esc(new Date(c.date).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))} ${c.home ? 'vs' : '@'} ${esc(c.opp)}</b><span>${esc(c.result)}</span></div><div class="gc-v"><b class="${c.outcome || ''}">${f1(c.value)}</b> ${esc(c.label)}${c.outcome ? ` <span class="tag ${c.outcome === 'over' ? 'o' : c.outcome === 'under' ? 'u' : 'ref'}">${c.outcome.toUpperCase()} ${c.line}</span>` : ''}</div><div class="gc-s">${c.statLine.map(esc).join(' · ')}</div>${c.notes.length ? `<ul class="gc-n">${c.notes.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}`;
    tip.classList.add('wide');
  } else { tip.textContent = el.dataset.tip; tip.classList.remove('wide'); }
  tip.hidden = false;
  const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8), y = e.clientY + 18 + tip.offsetHeight > innerHeight ? e.clientY - tip.offsetHeight - 10 : e.clientY + 18;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
});

async function refresh() {
  try {
    const meta = await D.loadMeta();
    const changed = meta.generatedAt !== S.meta?.generatedAt;
    S.meta = meta;
    if (changed && S.league) {
      const gamesChanged = meta.leagues[S.league]?.lastGame !== S.h?.games.at(-1)?.d;
      S.live = await D.loadLive(S.league, true);
      if (gamesChanged) S.h = await D.loadHistory(S.league, true);
      // Do not yank the page out from under someone typing.
      if (!['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) route();
    }
  } catch { /* offline: keep what we have */ }
  freshness();
}
setInterval(refresh, 60000);
setInterval(freshness, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
window.addEventListener('hashchange', route);
route();
