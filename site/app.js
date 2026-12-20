import { LEAGUES, LEAGUE_KEYS, bucketOf, marketsFor, statsFor } from './lib/markets.js';
import { rateGame } from './lib/gamerate.js';
import { renderTrack } from './views/track.js';
import * as D from './lib/data.js';
import { addLeg, entryProblems, correlationNotes, exportEntries, entriesMarkdown, ENTRY_SIZE } from './lib/entry.js';
import { americanToImplied, americanToDecimal, probToAmerican, devigTwoWay, expectedValue, kellyFraction, mean, arbStakes } from './lib/edge.js';

const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (p, d = 0) => (p === null || p === undefined || Number.isNaN(p) ? '–' : `${(p * 100).toFixed(d)}%`);
const signed = (p, d = 1) => (p === null || Number.isNaN(p) ? '–' : `${p >= 0 ? '+' : ''}${(p * 100).toFixed(d)}%`);
const odds = (a) => (a === null || a === undefined ? '–' : a > 0 ? `+${a}` : `${a}`);
const f1 = (v) => (v === null || v === undefined ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1));
// Times are shown in the viewer's own timezone, and say which one.
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
// Each pick'em app gets its own colour and a two-letter badge, so its lines are easy to spot.
const APP_STYLE = { PrizePicks: ['#a855f7', 'PP'], ParlayPlay: ['#fde047', 'PL'], Underdog: ['#fb923c', 'UD'], 'DraftKings Pick6': ['#a3e635', 'P6'] };
const appStyle = (name) => APP_STYLE[name] || ['#e5e5e5', String(name).slice(0, 2).toUpperCase()];
const appBadge = (name) => { const [c, t] = appStyle(name); return `<i class="appb" style="--ac:${c}">${t}</i>`; };
// ---------- game-time filter (Eastern time, the way slates are named) ----------
const etHour = (iso) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
const slotOf = (iso) => { const h = etHour(iso); return h < 15 ? 'early' : h < 19 ? 'late' : 'night'; };
const SLOTS = [['early', '1 PM games', 'Early games', 'Starts before 3 PM Eastern'], ['late', '4 PM games', 'Afternoon games', 'Starts 3 PM to 7 PM Eastern'], ['night', 'Night games', 'Night games', 'Starts 7 PM Eastern or later']];
const slotCounts = () => (S.live?.slate || []).filter((g) => g.state !== 'post').reduce((m, g) => { m[slotOf(g.date)]++; return m; }, { early: 0, late: 0, night: 0 });
const slotNow = () => (S.slot !== 'all' && slotCounts()[S.slot] ? S.slot : 'all');
const inSlot = (g) => { const s = slotNow(); return s === 'all' || (!!g && slotOf(g.date) === s); };
function slotBar() {
  const c = slotCounts(), total = c.early + c.late + c.night, now = slotNow();
  if (!total) return '';
  return `<div class="slotbar"><span class="lbl">Game time</span><span class="seg">${[['all', 'All games', 'All games', 'Every game', total], ...SLOTS.map((x) => [...x, c[x[0]]])].map(([k, nfl, other, tip, n]) => `<button data-slot="${k}" class="${now === k ? 'on' : ''}" ${n ? '' : 'disabled'} data-tip="${tip}">${S.league === 'nfl' ? nfl : other} <span class="n">${n}</span></button>`).join('')}</span></div>`;
}
document.addEventListener('click', (e) => { const b = e.target.closest?.('button[data-slot]'); if (!b || b.disabled) return; S.slot = b.dataset.slot; store.set('slot', S.slot); route(); });
const day = (iso) => new Date(iso).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };

const S = { meta: null, league: null, view: null, h: null, live: null, board: { source: 'book', market: 'all', game: 'all', side: 'all', q: '', sort: 'pop', dir: -1, limit: 250, win: store.get('win', 'l10'), minG: 0, strong: false, healthy: false }, entries: store.get('entries', {}), pop: store.get('pop', 'stars'), simple: store.get('simple', true), slot: store.get('slot', 'all'), app: store.get('app', 'PrizePicks'), breakEven: store.get('breakEven', 0.5425), unit: store.get('unit', 10), theirs: store.get('theirs', {}) };
const VIEWS = [['props', 'Props board'], ['pickem', "Pick'em edge"], ['arbs', 'Arbs & middles'], ['games', 'Games & odds'], ['defense', 'Defense vs position'], ['injuries', 'Injuries'], ['track', 'Track record']];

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
/** The one lean shown everywhere: the verdict of all reasons weighed together (row.lean). */
function leanTag(r) {
  const n = r.rec.hits + r.rec.misses, record = `${r.rec.hits} of ${n} over${r.lowN ? ' in full games' : ''}`;
  if (r.lean === 'none') {
    const sd = r.why.list.find((x) => x.key === 'season')?.dir;
    return `<span class="tag ref" data-tip="${esc(sd ? `Mixed: the season record points to the ${sd > 0 ? 'over' : 'under'} (${record}), but other reasons offset it — ▲${r.why.pro} for the over, ▼${r.why.con} for the under. Hover the Reasons column to see them.` : `The reasons do not agree strongly enough to lean either way (▲${r.why.pro} for the over, ▼${r.why.con} for the under).`)}">NO LEAN</span>`;
  }
  const against = n >= 8 && (r.lean === 'over') !== (r.edge >= 0);
  return `<span class="tag ${r.lean === 'over' ? 'o' : 'u'}" data-tip="${esc(`Lean from every reason weighed together: ▲${r.why.pro} for the over, ▼${r.why.con} for the under.${against ? ` The season record alone points the other way (${record}) — hover the Reasons column to see what outweighs it.` : ''}`)}">${r.lean === 'over' ? 'OVER' : 'UNDER'}</span>`;
}
const lowTag = (r) => (r.lowN ? ` <span class="tag ref" data-tip="${esc(`${r.lowGames.map((x) => `${x.date} vs ${x.opp}: ${x.note.replace('Low-usage game: ', '')}`).join(' ')} The hit-rate columns count every game; the lean leaves ${r.lowN > 1 ? 'these' : 'this one'} out: over in ${r.rec.hits} of ${r.rec.hits + r.rec.misses} full games.`)}">${r.lowN} LOW-USE</span>` : '');
/** A window that covers his whole season repeats the Season column, so it is not shown twice. */
const winCell = (st, r, size) => (r.games <= size ? `<span class="hr h-na" data-tip="Only ${r.games} games this season, so this is the same as the Season column">–</span>` : hrCell(st));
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
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" data-gp="${p.group}|${p.id}|${marketKey}|${line ?? ''}">${g.map((x, i) => `<rect data-gi="${g.length - 1 - i}" x="${(n - g.length + i) * bw + 1}" y="${Math.min(y(x.v), h - 3)}" width="${bw - 2}" height="${Math.max(2, h - 1 - y(x.v))}" rx="1.5"${x.low ? ' opacity=".4"' : ''} fill="${line === null || line === undefined ? 'var(--muted)' : x.v > line ? 'var(--over)' : x.v < line ? 'var(--under)' : 'var(--push)'}"/>`).join('')}${line !== null && line !== undefined ? `<line x1="0" x2="${w}" y1="${y(line)}" y2="${y(line)}" stroke="var(--text)" stroke-width="1" stroke-dasharray="2 2" opacity=".7"/>` : ''}</svg>`;
}
const injTag = (i) => (i ? ` <span class="tag w" data-tip="${esc(i.status)} — ${esc(i.note)}">${esc(i.status.toUpperCase().slice(0, 12))}</span>` : '');
/** Tile colour: green when the number is good for the over, red when it is bad, plain when it is in between. */
const tone = (v) => (v > 0 ? ' good' : v < 0 ? ' bad' : '');
/** Home / away marker: blue for home, purple for away, everywhere on the site. */
const ha = (home, opp) => `<span class="ha ${home ? 'h' : 'a'}"><i>${home ? 'HOME' : 'AWAY'}</i> ${home ? 'vs' : '@'} ${esc(opp)}</span>`;
const playerHref = (p, m, line) => `#/${S.league}/player/${p.group}/${p.id}/${m}${line !== undefined && line !== null ? `/${line}` : ''}`;

// ---------- routing ----------
async function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (!S.meta) S.meta = await D.loadMeta().catch(() => null);
  if (!S.meta) { app.innerHTML = '<div class="empty"><h3>No data yet</h3>Run <code>npm run update</code> (or wait for the first scheduled update) and reload.</div>'; return; }
  if (['tools', 'about'].includes(parts[0])) { S.league = null; S.view = parts[0]; chrome(); (parts[0] === 'tools' ? viewTools : viewAbout)(); renderTray(); return; }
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
    S.board.market = 'all'; S.board.game = 'all'; S.board.q = ''; S.board.side = 'all'; S.board.minG = 0; S.board.strong = false; S.board.healthy = false;
    if (!D.bookRows(S.h, S.live).length) { S.board.source = 'ref'; } else S.board.source = 'book';
  }
  const fn = { props: viewBoard, pickem: viewPickem, arbs: viewArbs, games: viewGames, defense: viewDefense, injuries: viewInjuries, track: viewTrack, player: () => viewPlayer(parts[2], parts[3], parts[4], parts[5]) }[S.view] || viewBoard;
  window.scrollTo(0, 0);
  fn();
  renderTray();
}

function chrome() {
  $('#leagueTabs').innerHTML = ['nfl', 'nba', 'mlb'].map((k) => {
    const m = S.meta.leagues[k];
    return `<a href="#/${k}/props" class="${k === S.league ? 'on' : ''}" data-tip="${m ? `${esc(m.season)} · ${esc(m.state)}` : 'no data'}">${LEAGUES[k].name}<span class="dot ${m?.state === 'in-season' ? 'live' : ''}"></span></a>`;
  }).join('');
  const lv = S.league ? VIEWS.map(([k, label]) => `<a href="#/${S.league}/${k}" class="${S.view === k ? 'on' : ''}">${label}</a>`).join('') : '';
  document.body.classList.toggle('simple', S.simple);
  $('#viewTabs').innerHTML = `${lv}<a href="#/tools" class="${S.view === 'tools' ? 'on' : ''}">Calculators</a><a href="#/about" class="${S.view === 'about' ? 'on' : ''}">How it works</a><span class="seg mode" id="mode" data-tip="Simple shows only what you need to decide. Detailed shows every number."><button data-v="1" class="${S.simple ? 'on' : ''}">Simple</button><button data-v="0" class="${S.simple ? '' : 'on'}">Detailed</button></span>`;
  $('#mode').onclick = (e) => { const v = e.target.dataset.v; if (v) { S.simple = v === '1'; store.set('simple', S.simple); chrome(); } };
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
  const appsNow = D.dfsApps(S.live), appName = appsNow.includes(S.app) ? S.app : appsNow[0];
  if (b.source === 'app' && !appName) b.source = 'book';
  let rows = b.source === 'app' ? D.appRows(S.h, S.live, appName) : b.source === 'book' ? D.bookRows(S.h, S.live) : D.referenceRows(S.h, S.live, b.market);
  rows = rows.filter((r) => inSlot(r.game));
  const games = [...new Map(rows.filter((r) => r.game).map((r) => [r.game.id, r.game])).values()].sort((x, y) => x.date.localeCompare(y.date));
  const have = new Set(rows.map((r) => r.marketKey));
  if (b.market !== 'all') rows = rows.filter((r) => r.marketKey === b.market);
  // Kickoff windows: games that start at the same time, e.g. the Sunday 1:00 slate.
  const slates = [...games.reduce((m, g) => m.set(g.date, (m.get(g.date) || 0) + 1), new Map())].filter(([, n]) => n >= 2);
  if (b.game.startsWith('slate:') && !slates.some(([d]) => `slate:${d}` === b.game)) b.game = 'all';
  if (b.game.startsWith('slate:')) rows = rows.filter((r) => `slate:${r.game?.date}` === b.game);
  else if (b.game !== 'all') rows = rows.filter((r) => r.game?.id === b.game);
  if (b.side !== 'all') rows = rows.filter((r) => r.lean === b.side);
  if (b.minG) rows = rows.filter((r) => r.games >= b.minG);
  if (b.strong) rows = rows.filter((r) => r.rec.rate !== null && r.rec.hits + r.rec.misses >= 5 && (r.rec.rate >= 0.65 || r.rec.rate <= 0.35));
  if (b.healthy) rows = rows.filter((r) => !r.injury);
  const stars = S.pop === 'stars';
  const everyone = rows; // Top plays look at every player, not only the popular ones
  if (stars && b.market !== 'all' && !D.isOffenseMarket(S.league, b.market)) b.market = b.source !== 'ref' ? 'all' : cfg.markets[0].key;
  if (stars && !b.q) rows = rows.filter((r) => D.isStarRow(S.h, r));
  if (b.q) { const q = b.q.toLowerCase(); rows = rows.filter((r) => r.player.n.toLowerCase().includes(q) || r.player.t.toLowerCase() === q); }
  if (b.market !== 'all') rows = rows.filter((r) => r.marketKey === b.market);
  const key = SORTS[b.sort] || SORTS.edge;
  rows.sort((x, y) => { const a = key(x), c = key(y); if (a === null || a === undefined) return 1; if (c === null || c === undefined) return -1; return typeof a === 'string' ? b.dir * a.localeCompare(c) : b.dir * (a - c); });
  // Overs at the top, no-lean in the middle, unders at the bottom; the chosen sort applies inside each group.
  const grp = (r) => (r.lean === 'over' ? 0 : r.lean === 'under' ? 2 : 1);
  rows = rows.map((r, i) => [r, i]).sort((x, y) => grp(x[0]) - grp(y[0]) || x[1] - y[1]).map((x) => x[0]);
  const priced = rows.some((r) => r.mkt);
  const showL20 = rows.some((r) => r.games > 20); // an NFL season never reaches 20 games
  // The chosen time frame; "Last 20" only exists where a season is longer than 20 games.
  const win = WINS.some(([k]) => k === b.win) && (b.win !== 'l20' || showL20) ? b.win : 'l10';
  const sparkN = S.simple && win === 'l5' ? 5 : S.simple && win === 'l20' ? 20 : 10;
  viewBoard.rows = rows;
  const nOver = rows.filter((r) => r.lean === 'over').length, nUnder = rows.filter((r) => r.lean === 'under').length;
  let top = b.q ? { rows: [] } : D.topPlays(everyone);
  // With no priced bets the widest pool is mostly fringe players on thin records, so stay with what is on the board.
  const topAll = !!top.staked; if (!b.q && !topAll) top = D.topPlays(rows);
  const phone = PHONE.matches;
  const th = (k, label, cls = 'n', tip = '') => `<th class="${cls} sort ${b.sort === k ? 'sorted' : ''}" data-sort="${k}" ${tip ? `data-tip="${esc(tip)}"` : ''}>${label}${b.sort === k ? (b.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`;
  const mk = (b.source !== 'ref' ? cfg.markets.filter((m) => have.has(m.key)) : cfg.markets).filter((m) => !stars || D.isOffenseMarket(S.league, m.key));
  app.innerHTML = `${stateBanner()}
  <h1>${LEAGUES[S.league].name} props board</h1>
  ${slotBar()}<p class="sub"><b class="over">Green</b> = over is hitting. <b class="under">Red</b> = under is hitting. Tap a player to see why.${b.source === 'book' ? '' : ' Lines marked REF are estimates, not sportsbook lines.'}<span class="detail"> ${stars ? `Showing the top ${D.STAR_COUNT[S.league]} offensive players, biggest names first. ` : ''}Overs are listed first, unders last. ${b.source === 'book' ? `Lines: ${esc((S.live.lines.sources || []).join(' + ') || 'none')}.` : ''}</span></p>
  ${top.rows.length ? `<div class="topplays"><div class="tp-head"><b>Top plays</b> <span class="muted small">${top.staked ? 'best bets right now' : 'strongest leans right now'}${stars && topAll ? ' · from all players' : ''}</span></div><div class="tp-row">${top.rows.map((r) => { const side = r.bet?.units ? r.bet.side : r.why.verdict; const reason = r.why.list.find((x) => x.dir === (side === 'over' ? 1 : -1) && x.weight > 0); return `<a class="tp" href="${playerHref(r.player, r.marketKey, r.line)}"><div class="tp-top"><b>${esc(r.player.n)}</b>${r.bet?.units ? `<span class="tag o">${r.bet.units}u</span>` : ''}</div><div class="small muted">${esc(r.player.t)}${r.opp ? ` ${ha(r.isHome, r.opp)}` : ''}</div><div class="tp-pick"><span class="tag ${side === 'over' ? 'o' : 'u'}">${side.toUpperCase()}</span> <b>${r.line}</b> ${esc(r.market.label)}${r.bet?.units ? ` <span class="price muted">${odds(r.bet.price)}</span>` : ''}</div>${spark(r.player, r.marketKey, r.line, 10, 150, 30)}<div class="small muted tp-why">${reason ? esc(reason.text) : ''}</div></a>`; }).join('')}</div></div>` : ''}
  <div class="controls">
    ${popSeg()}
    <div class="seg" id="src"><button data-v="book" class="${b.source === 'book' ? 'on' : ''}">Sportsbook lines</button>${appName ? `<button data-v="app" class="${b.source === 'app' ? 'on' : ''}" data-tip="Hit rates, charts and picks measured against ${esc(appName)}'s own lines. Change the app on the Pick'em edge page.">${appBadge(appName)}${esc(appName)} lines</button>` : ''}<button data-v="ref" class="${b.source === 'ref' ? 'on' : ''}">All players</button></div>
    <select id="mkt">${b.source !== 'ref' ? '<option value="all">All markets</option>' : ''}${mk.map((m) => `<option value="${m.key}" ${b.market === m.key ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
    <select id="gm"><option value="all">All games</option>${slates.length ? `<optgroup label="Kickoff windows">${slates.map(([d, n]) => `<option value="slate:${d}" ${b.game === `slate:${d}` ? 'selected' : ''}>${esc(when(d))} slate · ${n} games</option>`).join('')}</optgroup><optgroup label="Single games">` : ''}${games.map((g) => `<option value="${g.id}" ${b.game === g.id ? 'selected' : ''}>${g.away} @ ${g.home} · ${esc(when(g.date))}</option>`).join('')}${slates.length ? '</optgroup>' : ''}</select>
    <div class="seg" id="side">${[['all', 'Both'], ['over', 'Overs'], ['under', 'Unders']].map(([v, l]) => `<button data-v="${v}" class="${b.side === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <input type="text" id="bq" placeholder="Filter player / team" value="${esc(b.q)}" style="width:170px">
    <span class="count">${rows.length} props${b.side === 'all' && nOver && nUnder ? ` · <b class="over">${nOver} overs</b> on top · <a href="#" id="jumpu" class="under">${nUnder} unders ↓</a>` : ''}</span>
  </div>
  <div class="controls"><span class="small muted">Only show:</span>
    <select id="ming" data-tip="Hide players with too few games this season for the record to mean much">${[[0, 'Any number of games'], [5, '5+ games played'], [8, '8+ games played'], [10, '10+ games played'], [12, '12+ games played']].map(([v, l]) => `<option value="${v}" ${b.minG === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <span class="chip ${b.strong ? 'on' : ''}" id="strong" data-tip="Only props he has gone over at least 65% of the time, or at most 35% of the time, this season">Strong records only</span>
    <span class="chip ${b.healthy ? 'on' : ''}" id="healthy" data-tip="Hide players on the injury report (questionable, doubtful, out)">Hide injury-listed</span>
    <span class="small faint">＋ = add to your entry</span>
  </div>
  ${rows.length && phone ? `<div class="controls"><label class="small muted">Sort <select id="msort">${[['pop', 'Most popular'], ['why', 'Strongest reasons'], ['play', 'Biggest suggested stake'], ['l10', 'Last 10 hit rate'], ['season', 'Season hit rate'], ['edge', 'Record edge']].map(([k, l]) => `<option value="${k}" ${b.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div><div class="pcards">${rows.slice(0, Math.min(b.limit, 120)).map(boardCard(priced)).join('')}</div>${rows.length > 120 && b.limit <= 250 ? `<p class="small muted" style="text-align:center">Showing the first 120 of ${rows.length}. Pick a game or a stat above to narrow it down.</p>` : ''}` : rows.length ? `<div class="table-wrap"><table><thead><tr>
    ${th('player', 'Player', 'sticky')}<th class="c" data-tip="Add this pick to your pick'em entry">Entry</th>${th('pop', '#', 'c', 'Popularity rank among offensive players. No public source publishes betting volume, so this ranks players by recent offensive production.')}<th>Prop</th>${th('line', 'Line')}${priced ? `<th class="n detail" data-tip="Sportsbook price for over / under">O / U</th>${th('implied', 'Mkt', 'n detail', "The sportsbook's own probability of the over with its margin removed")}` : ''}
    <th class="c" data-tip="His last ${sparkN} games, oldest to newest, against this line. Hover a bar for that game.">Last ${sparkN}</th>${th('l5', 'L5', 'c detail')}<th class="c simple-only" data-tip="Pick the stretch of games this column counts"><select id="winsel" class="thsel">${WINS.filter(([k]) => k !== 'l20' || showL20).map(([k, l]) => `<option value="${k}" ${win === k ? 'selected' : ''}>${l}</option>`).join('')}</select></th>${th('l10', 'L10', 'c detail')}${showL20 ? th('l20', 'L20', 'c detail') : ''}${th('season', 'Season', 'c')}${th('vs', 'vs Opp', 'c detail', 'Games against this opponent this season')}${th('split', 'H/A', 'c detail', 'Only home games if he is home next, only away games if away')}
    ${th('avg', 'L10 avg', 'n detail', 'Last-10 average and how far it is from the line')}${th('streak', 'Streak', 'c detail')}${th('dvp', 'Opp', 'c detail', 'How much the opponent allows to this position in this stat. Green = generous, red = stingy.')}
    ${th('why', 'Reasons', 'c', 'How many independent factors point to the over (green) and the under (red): form, role, teammates out, matchup, blowout risk, rest, weather, price. Hover a row for the top reasons; open the player for all of them.')}
    <th class="simple-only">Main reason</th>
    ${priced ? th('play', 'Play', 'c', 'Suggested stake in units (1 unit = 1% of bankroll) from quarter-Kelly on the conservative estimate, at the posted price. Pass = the price does not pay enough for the estimated chance.') : ''}
    ${th('edge', 'Record edge', 'n detail', priced ? 'From his season record alone: the season hit rate pulled toward the market probability, minus the market probability. The OVER / UNDER tag weighs every reason, so the two can differ.' : 'From his season record alone: the season hit rate pulled toward 50%, minus 50%. No price is published, so this is not an expected value. The OVER / UNDER tag weighs every reason, so the two can differ.')}
  </tr></thead><tbody>${rows.slice(0, b.limit).map(boardRow(priced, showL20, win, sparkN)).join('')}</tbody></table></div>${rows.length > b.limit ? `<p class="small muted" style="text-align:center"><a href="#" id="more" class="over">Show all ${rows.length}</a></p>` : ''}`
    : `<div class="empty"><h3>Nothing to show</h3>${b.source === 'book' ? 'No sportsbook lines are posted for upcoming games right now. Switch to “All players”.' : 'No players match.'}</div>`}`;
  $('#src').onclick = (e) => { const v = e.target.dataset.v; if (v) { b.source = v; b.market = v !== 'ref' ? 'all' : cfg.markets[0].key; b.limit = 250; viewBoard(); } };
  bindPop(viewBoard);
  $('#side').onclick = (e) => { if (e.target.dataset.v) { b.side = e.target.dataset.v; viewBoard(); } };
  $('#mkt').onchange = (e) => { b.market = e.target.value; viewBoard(); };
  $('#gm').onchange = (e) => { b.game = e.target.value; viewBoard(); };
  $('#ming').onchange = (e) => { b.minG = Number(e.target.value); viewBoard(); };
  $('#strong').onclick = () => { b.strong = !b.strong; viewBoard(); };
  $('#healthy').onclick = () => { b.healthy = !b.healthy; viewBoard(); };
  app.querySelectorAll('button.add').forEach((el) => { el.onclick = (e) => { e.stopPropagation(); toggleLeg(viewBoard.rows[Number(el.dataset.add)]); syncAddButtons(); }; });
  $('#bq').oninput = (e) => { b.q = e.target.value; clearTimeout(viewBoard.t); viewBoard.t = setTimeout(() => { viewBoard(); const i = $('#bq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 250); };
  if ($('#jumpu')) $('#jumpu').onclick = (e) => { e.preventDefault(); const i = rows.findIndex((r) => r.lean === 'under'), el = document.querySelectorAll('#app tbody tr')[i]; if (el && !PHONE.matches) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); else { b.side = 'under'; viewBoard(); } };
  if ($('#more')) $('#more').onclick = (e) => { e.preventDefault(); b.limit = 5000; viewBoard(); };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { const k = el.dataset.sort; if (b.sort === k) b.dir *= -1; else { b.sort = k; b.dir = k === 'player' ? 1 : -1; } viewBoard(); }; });
  app.querySelectorAll('tr.click, .pcard').forEach((tr) => { tr.onclick = () => { location.hash = tr.dataset.href; }; });
  if ($('#winsel')) { $('#winsel').onclick = (e) => e.stopPropagation(); $('#winsel').onchange = (e) => { b.win = e.target.value; store.set('win', b.win); b.sort = b.win; b.dir = -1; viewBoard(); }; }
  if ($('#msort')) $('#msort').onchange = (e) => { b.sort = e.target.value; b.dir = -1; viewBoard(); };
}
// Phones get one card per prop instead of a wide table.
const PHONE = window.matchMedia('(max-width: 700px)');
PHONE.addEventListener('change', () => { if (S.view === 'props' && S.league) viewBoard(); });
const boardCard = (priced) => (r, i) => {
  const p = r.player, a = addState(r), bk = r.lineRec?.books[0];
  const top = r.why.list.find((x) => x.weight > 0 && x.dir === (r.lean === 'under' ? -1 : 1)) || r.why.list.find((x) => x.dir && x.weight > 0);
  const cell = (label, st) => `<div><label>${label}</label>${hrCell(st)}</div>`;
  return `<div class="pcard ${r.lean === 'over' ? 'o' : r.lean === 'under' ? 'u' : ''}" data-href="${playerHref(p, r.marketKey, r.line)}">
  <div class="pc-top"><div class="who"><b>${esc(p.n)}${injTag(r.injury)}${lowTag(r)}</b><span>${esc(p.t)}${p.p ? ` · ${esc(p.p)}` : ''}${r.opp ? ` · ${ha(r.isHome, r.opp)}` : ''}${r.game ? ` · ${esc(when(r.game.date))}` : ''}</span></div><button class="add ${a.on ? 'on' : ''}" data-add="${i}" aria-label="${a.on ? 'Remove from entry' : 'Add to entry'}">${a.text}</button></div>
  <div class="pc-pick">${leanTag(r)} <b>${r.line}</b> ${esc(r.market.label)}${priced && bk ? ` <span class="price muted">${odds(bk.o)} / ${odds(bk.u)}</span>` : ''}${priced && r.bet?.units ? ` ${playCell(r.bet)}` : ''}</div>
  ${spark(p, r.marketKey, r.line, 10, 300, 34)}
  <div class="pc-rates">${cell('L5', r.l5)}${cell('L10', r.l10)}${cell('Season', r.season)}${cell(r.isHome === null ? 'vs Opp' : r.isHome ? 'Home' : 'Away', r.isHome === null ? r.vsOpp : r.split)}</div>
  <div class="small muted"><span class="over">▲${r.why.pro}</span> <span class="under">▼${r.why.con}</span>${top ? ` · ${esc(top.text)}` : ''}</div></div>`;
};
/** First sentence of a text, for people who want the short version. */
const first = (t) => {
  const s = String(t || ''), re = /[.!?](?=\s|$)/g;
  // "Jr.", "St." and initials such as "T.J." do not end a sentence.
  for (let m; (m = re.exec(s));) { if (m[0] === '.' && /(?:^|[\s.(])(?:[A-Z]|Jr|Sr|St|vs)$/.test(s.slice(0, m.index))) continue; return s.slice(0, m.index + 1); }
  return s;
};
/** The single strongest reason behind a row's lean, in one sentence. */
function shortWhy(r) {
  const dir = r.lean === 'over' ? 1 : r.lean === 'under' ? -1 : 0;
  const x = r.why.list.filter((y) => y.weight > 0 && (dir ? y.dir === dir : y.dir)).sort((a, b) => b.weight - a.weight)[0];
  return x ? gist(x) : 'Nothing points clearly either way.';
}
/** One-sentence version of a reason. Two reasons open with a set-up sentence, so the point is in the next one. */
function gist(x) {
  const a = first(x.text), b = first(String(x.text).slice(a.length).trim());
  return x.key === 'qb' && b ? b : x.key === 'blowout' && b ? `${a} ${b}` : a;
}
const WINS = [['l5', 'Last 5'], ['l10', 'Last 10'], ['l20', 'Last 20'], ['season', 'Season'], ['vs', 'vs this opponent'], ['split', 'Home / away']];
const boardRow = (priced, showL20, win, sparkN) => (r, i) => {
  const p = r.player, b = r.lineRec?.books[0], mv = r.move;
  const moved = mv ? `<div class="move" data-tip="${esc(`Opened at ${mv.open}, now ${r.line}. ${mv.sharp ? 'A move of 10% or more usually follows news about his role or a teammate — his earlier games may not describe today.' : 'The hit rates are already measured against the new number.'}`)}">${mv.up ? '▲' : '▼'} from ${mv.open}${mv.sharp ? ' <span class="tag w">SHARP</span>' : ''}</div>` : '';
  const a = addState(r);
  const diff = r.l10.avg - r.line;
  return `<tr class="click" data-href="${playerHref(p, r.marketKey, r.line)}">
  <td class="sticky"><div class="who"><b>${esc(p.n)}${injTag(r.injury)}${roleTag(p)}${lowTag(r)}${r.newQB ? ` <span class="tag w" data-tip="${esc(`${r.newQB} is the likely quarterback (inferred from posted passing lines) and has not been ${p.t}'s main passer in any of this player's games — none of these hit rates were with him.`)}">NEW QB</span>` : ''}</b><span>${logo(p.t)}${esc(p.t)}${p.p ? ` · ${esc(p.p)}` : ''}${r.opp ? ` · ${ha(r.isHome, r.opp)}` : ''}${r.game ? ` · ${esc(when(r.game.date))}` : ''}</span></div></td>
  <td class="c"><button class="add ${a.on ? 'on' : ''}" data-add="${i}" data-tip="${esc(a.tip)}" aria-label="${a.on ? 'Remove from entry' : 'Add to entry'}">${a.text}</button></td>
  <td class="c">${r.star ? `<span class="${r.star <= 25 ? 'star' : 'faint'}">${r.star}</span>` : '<span class="faint">–</span>'}</td>
  <td>${esc(r.market.label)} ${leanTag(r)}</td>
  <td class="n"><b>${r.line}</b>${r.reference ? ' <span class="tag ref">REF</span>' : ''}${r.app ? `<div class="move" data-tip="${esc(r.app)} line. Sportsbook line: ${r.bookLine ?? 'none posted'}.">${r.bookLine === null ? 'no book line' : r.bookLine === r.line ? 'same as book' : `book ${r.bookLine}`}</div>` : moved}</td>
  ${priced ? `<td class="n price detail">${b ? `${odds(b.o)} / ${odds(b.u)}` : '–'}</td><td class="n detail">${r.mkt ? pct(r.mkt.over) : '–'}</td>` : ''}
  <td class="c">${spark(r.player, r.marketKey, r.line, sparkN)}</td><td class="c detail">${winCell(r.l5, r, 5)}</td><td class="c simple-only">${{ l5: () => winCell(r.l5, r, 5), l10: () => winCell(r.l10, r, 10), l20: () => winCell(r.l20, r, 20), season: () => hrCell(r.season), vs: () => hrCell(r.vsOpp), split: () => hrCell(r.split) }[win]()}</td><td class="c detail">${winCell(r.l10, r, 10)}</td>${showL20 ? `<td class="c detail">${winCell(r.l20, r, 20)}</td>` : ''}<td class="c">${hrCell(r.season)}</td><td class="c detail">${hrCell(r.vsOpp)}</td><td class="c detail">${hrCell(r.split)}</td>
  <td class="n detail">${f1(r.l10.avg)} <span class="${diff >= 0 ? 'over' : 'under'} small">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}</span></td>
  <td class="c detail">${r.streak.length >= 2 ? `<span class="${r.streak.side}">${r.streak.side === 'over' ? 'O' : 'U'}${r.streak.length}</span>` : '<span class="faint">–</span>'}</td>
  <td class="c detail">${rankCell(r.dvp, r.dvpTeams)}</td>
  <td class="c" data-tip="${esc(r.why.list.filter((x) => x.dir && x.weight > 0).slice(0, 3).map((x) => `${x.dir > 0 ? '▲' : '▼'} ${x.label}: ${x.text}`).join('  •  ') || 'No factor points clearly either way.')}"><span class="over">▲${r.why.pro}</span> <span class="under">▼${r.why.con}</span></td>
  <td class="simple-only small muted why-short">${esc(shortWhy(r))}</td>
  ${priced ? `<td class="c">${playCell(r.bet)}</td>` : ''}
  <td class="n detail"><b class="${r.edge >= 0 ? 'over' : 'under'}">${signed(r.edge)}</b></td></tr>`;
};
/** What the ＋ button of a board row shows, given the current entry. */
function addState(r) {
  const leg = currentEntry().legs.find((l) => l.playerId === r.player.id), on = Boolean(leg && leg.marketKey === r.marketKey && leg.line === r.line);
  return { on, text: on ? `✓ ${leg.side === 'over' ? 'O' : 'U'}` : '＋', tip: on ? `In your entry as ${leg.side.toUpperCase()} — click to remove` : `Add to your entry as ${defaultSide(r).toUpperCase()} ${r.line} (you can flip the side in the entry tray)${leg ? `. Replaces his ${leg.market} pick.` : ''}` };
}
function syncAddButtons() {
  app.querySelectorAll('button.add').forEach((el) => { const r = viewBoard.rows?.[Number(el.dataset.add)]; if (!r) return; const a = addState(r); el.className = `add ${a.on ? 'on' : ''}`; el.textContent = a.text; el.dataset.tip = a.tip; });
}
const money = (v) => `$${Math.abs(v).toFixed(v >= 100 ? 0 : 2)}`;
function playCell(b) {
  if (!b) return '<span class="faint">–</span>';
  if (!b.units) return `<span class="faint" data-tip="Estimated chance ${pct(b.prob, 1)} vs ${pct(b.breakEven, 1)} needed at ${odds(b.price)}. Best side: ${b.side} at ${odds(b.price)}, expected value ${signed(b.ev)} per dollar. Pass because ${esc(b.stop || 'the edge is too small')}.">Pass</span>`;
  return `<span class="tag o" data-tip="${b.side.toUpperCase()} at ${odds(b.price)} (${esc(b.book)}). Estimated chance ${pct(b.prob, 1)} vs ${pct(b.breakEven, 1)} needed. Risk ${money(b.units * S.unit)} to win ${money(b.units * S.unit * b.winPerUnit)}. Expected value ${signed(b.ev)} per dollar.">${b.units}u ${b.side === 'over' ? 'O' : 'U'}</span>`;
}

const popSeg = () => `<div class="seg" id="pop" data-tip="Popular = the league's top offensive players and offensive stats only. Ranked by offensive production, because no public source publishes betting volume."><button data-v="stars" class="${S.pop === 'stars' ? 'on' : ''}">★ Popular</button><button data-v="all" class="${S.pop === 'all' ? 'on' : ''}">Everyone</button></div>`;
function bindPop(view) { $('#pop').onclick = (e) => { const v = e.target.dataset.v; if (v) { S.pop = v; store.set('pop', v); view(); } }; }

// ---------- entry builder (pick'em tray) ----------
// Saved per league in localStorage: { nfl: { cur: 0, list: [{ name: 'A', legs: [...] }, ...] } }
const ENTRY_NAMES = ['A', 'B', 'C'];
function entryState(league = S.league) {
  const e = (S.entries[league] ||= { cur: 0, open: false, list: [] });
  for (const n of ENTRY_NAMES) if (!e.list.some((x) => x.name === n)) e.list.push({ name: n, legs: [] });
  e.list.sort((a, b) => a.name.localeCompare(b.name));
  if (!e.list[e.cur]) e.cur = 0;
  return e;
}
const currentEntry = () => entryState().list[entryState().cur];
const saveEntries = () => store.set('entries', S.entries);
/** The side a pick is added with: the lean, or the side of the record when there is no lean. */
const defaultSide = (r) => (r.lean !== 'none' ? r.lean : r.edge >= 0 ? 'over' : 'under');
function legOf(r, side) {
  const want = side === 'over' ? 1 : -1, n = r.season.hits + r.season.misses, n5 = r.l5.hits + r.l5.misses;
  return { player: r.player.n, playerId: r.player.id, group: r.player.group, pos: r.player.p || '', team: r.player.t, opp: r.opp, home: r.isHome, gameId: r.game?.id ?? null, start: r.game?.date ?? r.lineRec?.start ?? null, marketKey: r.marketKey, market: r.market.label, line: r.line, side,
    seasonHit: `${r.season.hits}/${n} over`, l5Hit: `${r.l5.hits}/${n5} over`, lean: r.lean, reference: Boolean(r.reference),
    reasons: r.why.list.filter((x) => x.dir === want && x.weight > 0).slice(0, 4).map((x) => `${x.label}: ${x.text}`) };
}
let trayMsg = '';
/** Add the row to the current entry, or remove it when that exact pick is already in. */
function toggleLeg(r, side) {
  const e = currentEntry(), had = e.legs.find((l) => l.playerId === r.player.id);
  if (had && had.marketKey === r.marketKey && had.line === r.line && (!side || side === had.side)) { e.legs = e.legs.filter((l) => l !== had); trayMsg = ''; }
  else { const res = addLeg(e.legs, legOf(r, side || defaultSide(r))); e.legs = res.legs; trayMsg = res.error || (res.replaced ? `Replaced the earlier ${r.player.n} pick — one pick per player.` : ''); if (res.error) entryState().open = true; }
  saveEntries(); renderTray();
}
function entryDoc() {
  const e = entryState(), legs = e.list.flatMap((x) => x.legs), first = legs.map((l) => l.start).filter(Boolean).sort()[0];
  return exportEntries(e.list, { slate: `${LEAGUES[S.league].name}${first ? ` ${new Date(first).toLocaleDateString('en-CA')} · first game ${when(first)}` : ''}`, source: `${(S.live?.lines?.sources || []).join(' + ') || 'Reference'} lines via Speedy Sports Props`, note: "Built in the Speedy Sports Props entry tray. Nothing was placed. Hit rates are games over the line / games played. Real pick'em lines may differ." });
}
function renderTray() {
  let el = $('#tray');
  if (!el) { el = document.createElement('div'); el.id = 'tray'; el.className = 'tray'; document.body.appendChild(el); el.addEventListener('click', trayClick); }
  if (!S.league || !S.h) { el.hidden = true; document.body.classList.remove('has-tray'); return; }
  const st = entryState(), e = currentEntry(), total = st.list.reduce((n, x) => n + x.legs.length, 0);
  el.hidden = false; document.body.classList.add('has-tray');
  const problems = entryProblems(e.legs), notes = correlationNotes(e.legs), now = Date.now();
  const tabs = st.list.map((x, i) => `<button data-entry="${i}" class="${i === st.cur ? 'on' : ''}"><span class="wide">Entry </span>${esc(x.name)} · ${x.legs.length}/${ENTRY_SIZE}</button>`).join('');
  if (!st.open) { el.innerHTML = `<div class="tray-bar" data-act="toggle"><b>My entries</b><div class="seg">${tabs}</div><span class="small muted">${e.legs.length ? (problems.length ? esc(problems[0]) : `Entry ${esc(e.name)} is complete`) : 'Press ＋ on any prop to start an entry'}</span><span class="tray-open">Open ▲</span></div>`; return; }
  el.innerHTML = `<div class="tray-bar" data-act="toggle"><b>My entries</b><div class="seg">${tabs}</div><span class="tray-open">Close ▼</span></div>
  <div class="tray-body">
    ${trayMsg ? `<div class="tray-msg">${esc(trayMsg)}</div>` : ''}
    ${e.legs.length ? `<table class="plain"><tbody>${e.legs.map((l, i) => `<tr><td class="faint">${i + 1}</td><td><a href="#/${S.league}/player/${esc(l.group)}/${esc(l.playerId)}/${esc(l.marketKey)}/${l.line}"><b>${esc(l.player)}</b></a> <span class="muted small">${esc(l.team)}${l.opp ? ` ${l.home === false ? '@' : 'vs'} ${esc(l.opp)}` : ''}${l.start ? ` · ${esc(when(l.start))}` : ''}${l.start && Date.parse(l.start) <= now ? ' · <b>already started</b>' : ''}</span></td><td><b>${l.line}</b> ${esc(l.market)}${l.reference ? ' <span class="tag ref">REF</span>' : ''}</td><td class="small muted">${esc(l.seasonHit)} · L5 ${esc(l.l5Hit.replace(' over', ''))}</td><td class="c"><div class="seg"><button data-side="over" data-i="${i}" class="${l.side === 'over' ? 'on o' : ''}">Over</button><button data-side="under" data-i="${i}" class="${l.side === 'under' ? 'on u' : ''}">Under</button></div>${l.lean && l.lean !== 'none' && l.lean !== l.side ? ' <span class="small faint" data-tip="The board leans the other way on this prop">against the lean</span>' : ''}</td><td class="c"><button class="x" data-rm="${i}" aria-label="Remove ${esc(l.player)}">✕</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="margin:6px 0">No picks yet. Press ＋ next to a prop on the board, or “Add to entry” on a player page.</p>'}
    <div class="tray-notes">${e.legs.length ? (problems.length ? problems.map((x) => `<div class="tray-msg">${esc(x)}</div>`).join('') : `<div class="tray-ok">Ready: ${ENTRY_SIZE} different players from ${new Set(e.legs.map((l) => l.team)).size} teams.</div>`) : ''}
    ${notes.length ? `<div class="small muted" style="margin-top:6px"><b>Linked picks</b> — pick'em payouts assume every pick is independent:</div>${notes.map((x) => `<div class="small tray-note">${x.kind === 'against' ? '⚠' : '•'} ${esc(x.text)}</div>`).join('')}` : ''}</div>
    <div class="controls" style="margin:10px 0 0"><button class="btn" data-act="json" ${total ? '' : 'disabled'}>Copy as JSON</button><button class="btn" data-act="md" ${total ? '' : 'disabled'}>Copy as text (Markdown)</button><button class="btn" data-act="dl" ${total ? '' : 'disabled'}>Download JSON</button><button class="btn" data-act="clear" ${e.legs.length ? '' : 'disabled'}>Clear entry ${esc(e.name)}</button><span class="small faint" id="trayDone"></span><span class="small faint" style="margin-left:auto">Exports include every non-empty entry. Saved in this browser.</span></div>
  </div>`;
}
function trayClick(ev) {
  const t = ev.target.closest('button,[data-act]'); if (!t) return;
  const st = entryState(), e = currentEntry();
  const done = (msg) => { const d = $('#trayDone'); if (d) d.textContent = msg; };
  if (t.dataset.entry !== undefined) { st.cur = Number(t.dataset.entry); trayMsg = ''; ev.stopPropagation(); }
  else if (t.dataset.side) { e.legs[Number(t.dataset.i)].side = t.dataset.side; }
  else if (t.dataset.rm !== undefined) { e.legs.splice(Number(t.dataset.rm), 1); trayMsg = ''; }
  else if (t.dataset.act === 'toggle') { st.open = !st.open; }
  else if (t.dataset.act === 'clear') { e.legs = []; trayMsg = ''; }
  else if (t.dataset.act === 'json' || t.dataset.act === 'md') {
    const doc = entryDoc(), text = t.dataset.act === 'json' ? JSON.stringify(doc, null, 2) : entriesMarkdown(doc);
    (navigator.clipboard?.writeText(text) || Promise.reject()).then(() => done('Copied.'), () => { const w = window.open('', '_blank'); if (w) { w.document.title = 'Speedy Sports Props entries'; w.document.body.innerHTML = `<pre>${esc(text)}</pre>`; done('Opened in a new tab.'); } else done('Copy was blocked by the browser — use Download.'); });
    return;
  } else if (t.dataset.act === 'dl') {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(entryDoc(), null, 2)], { type: 'application/json' })); a.download = `speedy-sports-props-${S.league}-entries.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); done('Downloaded.');
    return;
  } else return;
  saveEntries(); renderTray();
  // Keep the ＋ / ✓ buttons on the page in step with the tray.
  if (S.view === 'props') syncAddButtons(); else if (S.view === 'player') viewPlayer.again?.();
}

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
  // Lines the pick'em apps are showing (from The Odds API, when a key is set).
  const dfs = new Map((S.live.lines?.dfs || []).map((d) => [`${d.g}:${d.pid}:${d.m}`, d.apps]));
  const apps = [...new Set((S.live.lines?.dfs || []).flatMap((d) => d.apps.map((a) => a.app)))].sort((a, b) => (b === 'PrizePicks') - (a === 'PrizePicks') || a.localeCompare(b));
  const app0 = apps.includes(S.app) ? S.app : S.app === 'manual' || !apps.length ? 'manual' : apps[0];
  const closest = (list, to) => list.reduce((best, v) => (Math.abs(v - to) < Math.abs(best - to) ? v : best), list[0]);
  const rows = D.bookRows(S.h, S.live).filter((r) => (S.pop !== 'stars' || D.isStarRow(S.h, r))).filter((r) => inSlot(r.game)).map((r) => {
    const k = `${S.league}|${r.player.id}|${r.marketKey}`;
    const typed = S.theirs[k]?.gid === r.game?.id ? S.theirs[k].line : null;
    const mine = dfs.get(`${r.player.group}:${r.player.id}:${r.marketKey}`) || [];
    const fromApp = app0 === 'manual' ? null : mine.find((a) => a.app === app0);
    const appLine = fromApp ? closest(fromApp.lines, r.line) : null;
    const theirs = typed ?? appLine;
    const line = theirs ?? r.line;
    const gap = theirs === null ? null : theirs - r.line;
    let pOver = null, exact = false;
    if (r.mkt) { const fair = fairAt(r.player, r.marketKey, line); pOver = fair?.over ?? null; exact = Boolean(fair?.exact); }
    // With a price: the side the sportsbook makes more likely at their line.
    // Without one (NFL): the side the sportsbook's line disagrees toward.
    const side = pOver !== null ? (pOver >= 0.5 ? 'over' : 'under') : gap ? (gap < 0 ? 'over' : 'under') : null;
    const p = pOver === null ? null : Math.max(pOver, 1 - pOver);
    const rel = gap && r.line ? Math.abs(gap) / r.line : 0;
    // Does his own record back the pick? A gap the record contradicts is a weaker play.
    const season = D.summarize(D.relevantGames(S.h, r.player, r.marketKey), line);
    const against = side && season.rate !== null && season.hits + season.misses >= 8 && (side === 'over' ? season.rate < 0.45 : season.rate > 0.55);
    return { r, k, typed, appLine, theirs, line, gap, rel, side, p, edge: p === null ? null : p - be, exact, against, others: mine.filter((a) => a.app !== app0), rank: (p ?? (gap ? 0.5 + Math.min(0.45, rel) : 0)) - (against ? 0.5 : 0) };
  }).filter((x) => app0 === 'manual' || x.theirs !== null)
    .sort((a, b) => ({ over: 0, under: 2 }[a.side] ?? 1) - ({ over: 0, under: 2 }[b.side] ?? 1) || (a.side === 'under' ? a.rank - b.rank : b.rank - a.rank));
  const differ = rows.filter((x) => x.gap).length, beat = rows.filter((x) => x.edge > 0).length;
  const short = { PrizePicks: 'PP', Underdog: 'UD', 'DraftKings Pick6': 'P6', ParlayPlay: 'Parlay' };
  const priced = rows.some((x) => x.r.mkt);
  app.innerHTML = `${stateBanner()}<h1>Pick'em edge finder</h1>
  ${slotBar()}<p class="sub">${apps.length ? `Your app's line next to the sportsbook's line. A <b>gap</b> is the edge: app line <b class="over">lower</b> than the book = take the <b class="over">over</b>, <b class="under">higher</b> = take the <b class="under">under</b>.` : 'Type the line your app shows in <b>App line</b>. <b class="over">Green</b> = worth taking at your payout.'} <span class="detail">"Fair" is the sportsbook's own price with its margin removed, re-priced at the app's line when the sportsbook prices it. Without a sportsbook price (NFL on the free feed) only the gap is shown. Always confirm the line in your app before entering.</span></p>
  <div class="controls">
    ${popSeg()}
    <label>${app0 !== 'manual' ? appBadge(app0) : ''}App <select id="papp">${apps.map((a) => `<option value="${esc(a)}" ${app0 === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}<option value="manual" ${app0 === 'manual' ? 'selected' : ''}>Type my own lines</option></select></label>
    <label>Break-even per leg <select id="be">${[[0.5425, '54.3% — 5 or 6-pick flex'], [0.5774, '57.7% — 2-pick power (3x)'], [0.5848, '58.5% — 3-pick power (5x)'], [0.5623, '56.2% — 4-pick power (10x)'], [0.5238, '52.4% — a -110 sportsbook bet']].map(([v, l]) => `<option value="${v}" ${Math.abs(v - be) < 1e-4 ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <span class="count">${apps.length ? `${differ} lines differ from the book` : ''}${priced ? `${apps.length ? ' · ' : ''}${beat} beat break-even` : ''}</span>
  </div>
  ${apps.length && S.live.lines?.oddsApi?.updatedAt ? `<p class="small muted" style="margin:-4px 0 10px">App lines pulled ${esc(new Date(S.live.lines.oddsApi.updatedAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }))}. They move during the day — check your app before you enter.</p>` : ''}
  ${rows.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th class="n" data-tip="DraftKings main line">Book line</th>${priced ? '<th class="n detail">O / U</th>' : ''}<th class="c" data-tip="The line your app shows. Filled in automatically when the app's lines are loaded; type over it if your app shows something else.">App line</th><th class="n" data-tip="App line minus sportsbook line. Negative = the app is asking for less than the sportsbook expects.">Gap</th><th class="c">Pick</th>${priced ? '<th class="n" data-tip="Sportsbook probability for that side with the margin removed">Fair</th><th class="n">vs break-even</th>' : ''}${apps.length > 1 ? '<th class="detail" data-tip="The same prop on the other apps">Other apps</th>' : ''}<th class="c">Last 10</th><th class="c" data-tip="How often he went OVER the app line in his last 10">L10 over</th><th class="c" data-tip="How often he went OVER the app line this season">Season over</th></tr></thead><tbody>
  ${rows.slice(0, 400).map(({ r, k, typed, appLine, theirs, line, gap, side, p, edge, exact, others, against }) => `<tr>
    <td class="sticky"><a href="${playerHref(r.player, r.marketKey, line)}"><div class="who"><b>${esc(r.player.n)}${injTag(r.injury)}${roleTag(r.player)}</b><span>${logo(r.player.t)}${esc(r.player.t)} ${r.opp ? ha(r.isHome, r.opp) : ''} · ${esc(when(r.game?.date || r.lineRec.start))}</span></div></a></td>
    <td>${esc(r.market.label)}</td><td class="n"><b>${r.line}</b></td>${priced ? `<td class="n price detail">${r.mkt ? `${odds(r.mkt.o)} / ${odds(r.mkt.u)}` : '–'}</td>` : ''}
    <td class="c"><input type="number" step="0.5" class="theirs ${typed !== null ? 'typed' : ''}" data-k="${esc(k)}" data-gid="${esc(r.game?.id || '')}" value="${theirs ?? ''}" placeholder="${appLine ?? r.line}"></td>
    <td class="n">${gap === null ? '<span class="faint">–</span>' : gap === 0 ? '<span class="faint">same</span>' : `<b class="${gap < 0 ? 'over' : 'under'}">${gap > 0 ? '+' : ''}${Number(gap.toFixed(1))}</b>`}</td>
    <td class="c">${side ? `<span class="tag ${side === 'over' ? 'o' : 'u'}">${side.toUpperCase()}</span>${against ? ' <span class="tag w" data-tip="The sportsbook line points this way, but his own season record at this line points the other way. Treat it as a weaker pick.">RECORD DISAGREES</span>' : ''}` : '<span class="faint" data-tip="Same line as the sportsbook and no price to judge it by">no edge</span>'}</td>
    ${priced ? `<td class="n">${p === null ? '–' : `${pct(p, 1)}${exact ? '' : '<span class="faint" data-tip="Estimated from the alternate ladder"> ≈</span>'}`}</td><td class="n"><b class="${edge > 0 ? 'over' : edge === null ? 'faint' : 'under'}">${edge === null ? '–' : signed(edge)}</b></td>` : ''}
    ${apps.length > 1 ? `<td class="detail small muted">${others.map((a) => `<span class="nowrap">${appBadge(a.app)}${closest(a.lines, r.line)}</span>`).join(' ') || '–'}</td>` : ''}
    <td class="c">${spark(r.player, r.marketKey, line)}</td><td class="c">${hrCell(D.summarize(D.relevantGames(S.h, r.player, r.marketKey).slice(0, 10), line))}</td><td class="c">${hrCell(D.summarize(D.relevantGames(S.h, r.player, r.marketKey), line))}</td></tr>`).join('')}
  </tbody></table></div>` : `<div class="empty"><h3>Nothing to compare right now</h3>${app0 === 'manual' ? (S.league === 'nfl' ? 'The free feed has NFL lines without prices. Pick an app above, or type a line on any prop.' : 'Priced lines appear when the sportsbook posts them for upcoming games.') : `No ${esc(app0)} lines are loaded for upcoming games.`}</div>`}`;
  bindPop(viewPickem);
  $('#papp').onchange = (e) => { S.app = e.target.value; store.set('app', S.app); viewPickem(); };
  $('#be').onchange = (e) => { S.breakEven = Number(e.target.value); store.set('breakEven', S.breakEven); viewPickem(); };
  app.querySelectorAll('input.theirs').forEach((el) => { el.onchange = () => { const v = el.value === '' ? null : Number(el.value); if (v === null || !Number.isFinite(v)) delete S.theirs[el.dataset.k]; else S.theirs[el.dataset.k] = { line: v, gid: el.dataset.gid }; store.set('theirs', S.theirs); viewPickem(); }; });
}

// ---------- arbitrage & middles ----------
function viewArbs() {
  const all = D.arbRows(S.h, S.live), books = all.books, arbs = all.arbs.filter((x) => inSlot(x.game)), middles = all.middles.filter((x) => inSlot(x.game));
  const who = (x) => `<a href="${playerHref(x.player, x.market.key, x.over.line)}"><div class="who"><b>${esc(x.player.n)}</b><span>${logo(x.player.t)}${esc(x.player.t)}${x.game ? ` · ${esc(when(x.game.date))}` : ''}</span></div></a>`;
  const leg = (l, side) => `${side} ${l.line} <span class="price">${odds(l.price)}</span> <span class="muted small">${esc(l.book)}</span>`;
  app.innerHTML = `${stateBanner()}<h1>Arbitrage &amp; middles</h1>
  ${slotBar()}<p class="sub"><b>Arbitrage</b> = profit either way, using two books. <b>Middle</b> = win both bets if he lands in between. <span class="detail">Both need prices from two different sportsbooks.</span></p>
  ${books.length < 2 ? `<div class="banner">Only one priced book is loaded right now${books.length ? ` (${esc(books.join(', '))})` : ''}, so there is nothing to compare. One book never pays a profit on both of its own sides. To scan automatically, add an Odds API key (see How it works). Until then, type any two prices you see in your apps into the <a class="over" href="#/tools">arbitrage calculator</a>.</div>` : ''}
  <h2>Arbitrage (${arbs.length})</h2>
  ${arbs.length ? `<div class="table-wrap" style="max-height:none"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th>Over</th><th>Under</th><th class="n">Stake split per $100</th><th class="n">Guaranteed</th></tr></thead><tbody>${arbs.map((x) => `<tr><td class="sticky">${who(x)}</td><td>${esc(x.market.label)}</td><td>${leg(x.over, 'Over')}</td><td>${leg(x.under, 'Under')}</td><td class="n">${money(x.stakeOver)} / ${money(x.stakeUnder)}</td><td class="n"><b class="over">+${money(x.profit)} (${signed(x.roi)})</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">None right now.</p>'}
  <h2 style="margin-top:18px">Middles (${middles.length})</h2>
  ${middles.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Player</th><th>Prop</th><th>Over</th><th>Under</th><th class="n" data-tip="What you give up per $100 staked when he does not land in the window">If it misses</th><th class="n">If it lands</th><th class="c" data-tip="How often his games this season landed inside the window">Landed</th><th class="n" data-tip="Expected profit per $100 using that frequency. Small samples overstate this.">Expected</th></tr></thead><tbody>${middles.map((x) => `<tr><td class="sticky">${who(x)}</td><td>${esc(x.market.label)}</td><td>${leg(x.over, 'Over')}</td><td>${leg(x.under, 'Under')}</td><td class="n"><b class="${x.profit >= 0 ? 'over' : 'under'}">${x.profit >= 0 ? '+' : '−'}${money(x.profit)}</b></td><td class="n over">+${money(x.middlePayout)}</td><td class="c">${x.hits}/${x.n}</td><td class="n"><b class="${x.ev >= 0 ? 'over' : 'under'}">${x.ev >= 0 ? '+' : '−'}${money(x.ev)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">None right now.</p>'}
  <p class="small muted" style="margin-top:14px">Before placing either: check both prices are still live, both books grade the stat the same way, and your limits allow both stakes. Books limit accounts that only bet arbitrage. Pick'em apps cannot be one side of an arbitrage because a single leg cannot be entered alone.</p>`;
}

// ---------- games ----------
function viewGames() {
  // Upcoming and live games first, finished games last.
  const games = S.live.slate.filter(inSlot).sort((x, y) => (x.state === 'post') - (y.state === 'post') || x.date.localeCompare(y.date));
  const side = (g, t, rec, score, ml) => `<div class="team">${S.h.teams[t]?.logo ? `<img src="${esc(S.h.teams[t].logo)}" alt="" onerror="this.remove()">` : ''}${esc(S.h.teams[t]?.name || t)} <span class="rec">${esc(rec || '')}</span>${g.state !== 'pre' && score !== null ? `<span class="score">${score}</span>` : ml !== null && ml !== undefined ? `<span class="score price" style="font-size:13px">${odds(ml)}</span>` : ''}</div>`;
  const mv = (cur, open, fmt = (x) => x) => (open !== null && open !== undefined && cur !== null && open !== cur ? `<div class="move">open ${fmt(open)}</div>` : '');
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} games &amp; odds</h1>${slotBar()}<p class="sub"><b class="over">Green box</b> = nothing unusual found. <b class="under">Red box</b> = check before betting. The reasons are inside each box. These are warning checks, not proven predictions. <span class="detail">▲ helps, ▼ hurts, • context. Win % is the moneyline with the book's margin removed.</span></p>
  ${games.length ? `<div class="grid g2">${games.map((g) => {
    const o = g.odds, dv = o ? devigTwoWay(o.homeML, o.awayML) : null;
    const sp = (x) => (x > 0 ? `+${x}` : `${x}`);
    const rt = g.state === 'pre' ? rateGame(S.h, S.live, g) : null;
    const rate = rt && rt.verdict !== 'none' ? `<div class="rate ${rt.verdict}"><div class="rate-h"><b>${rt.verdict === 'good' ? 'Nothing unusual' : rt.verdict === 'bad' ? 'Check before betting' : 'Mixed'}</b></div>${rt.reasons.map((r) => `<div class="rate-r"><span class="dot ${r.pts > 0 ? 'up' : r.pts < 0 ? 'down' : ''}">${r.pts > 0 ? '▲' : r.pts < 0 ? '▼' : '•'}</span><span>${esc(r.text)}</span></div>`).join('')}</div>` : '';
    return `<div class="panel game ${rt ? `rate-${rt.verdict}` : ''}" data-gid="${g.id}"><div class="when"><span>${g.state === 'in' ? `<span class="live">● LIVE</span> ${esc(g.status)}` : g.state === 'post' ? esc(g.status || 'Final') : esc(when(g.date))}${g.typeLabel && g.type !== 2 ? ` · ${esc(g.typeLabel)}` : ''}</span><span>${esc(g.tv || '')}</span></div>
    ${side(g, g.away, g.awayRecord, g.as, o?.awayML)}${side(g, g.home, g.homeRecord, g.hs, o?.homeML)}
    ${o ? `<div class="odds"><div><label>Spread</label><b>${esc(g.home)} ${o.spread === null ? '–' : sp(o.spread)}</b>${mv(o.spread, o.open?.spread, sp)}</div><div><label>Total</label><b>${o.total ?? '–'}</b> <span class="small muted price">${odds(o.overOdds)}/${odds(o.underOdds)}</span>${mv(o.total, o.open?.total)}</div><div><label>Win %</label><b>${dv ? `${esc(g.home)} ${pct(dv.a)}` : '–'}</b>${mv(o.homeML, o.open?.homeML, odds)}</div></div>` : ''}
    <div class="small muted">${[g.venue, g.indoor === true ? 'indoors' : null, g.weather?.text ? `${g.weather.text}${g.weather.temp !== null ? `, ${g.weather.temp}°F` : ''}` : null, g.note].filter(Boolean).map(esc).join(' · ')}</div>
    ${g.probables ? `<div class="small">Probables: ${['away', 'home'].map((k) => (g.probables[k] ? `<a class="over" href="#/${S.league}/player/pit/${g.probables[k].id}/pk">${esc(g.probables[k].name)}</a>` : 'TBD')).join(' vs ')}</div>` : ''}
    ${rate}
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
  app.innerHTML = `${stateBanner()}<h1>Defense vs position</h1><p class="sub">What each defense gives up per game to <b>${esc(cfg.dvp.bucketLabels[bucket].toLowerCase())}</b>. <b class="over">Green</b> = easy matchup. <b class="under">Red</b> = tough. <span class="detail">Rank 1 allows the least. Click a column to sort. ● = plays in an upcoming game.</span></p>
  <div class="controls"><div class="seg" id="bk">${cfg.dvp.buckets.map((k) => `<button data-v="${k}" class="${k === bucket ? 'on' : ''}">${esc(cfg.dvp.bucketLabels[k])}</button>`).join('')}</div></div>
  <div class="table-wrap"><table><thead><tr><th class="sticky sort" data-s="team">Team</th><th class="n">GP</th>${markets.map((m) => `<th class="n sort ${sortKey === m.key ? 'sorted' : ''}" data-s="${m.key}">${esc(m.label)}</th>`).join('')}</tr></thead><tbody>
  ${teams.map((t) => `<tr><td class="sticky">${logo(t)}<b>${esc(t)}</b>${playing.has(t) ? ' <span class="over">●</span>' : ''}</td><td class="n">${S.h.dvp[t].gp}</td>${markets.map((m) => { const d = S.h.dvp[t].b[bucket][m.key]; return `<td class="n">${d ? `${d[0].toFixed(1)} ${rankCell(d, S.h.dvpTeams)}` : '–'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>`;
  $('#bk').onclick = (e) => { if (e.target.dataset.v) { viewDefense.sort = 'team'; viewDefense(e.target.dataset.v); } };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { viewDefense.sort = el.dataset.s; viewDefense(bucket); }; });
}

// ---------- track record ----------
async function viewTrack() {
  let track = null;
  try { const res = await fetch(`data/track.json?t=${Date.now()}`, { cache: 'no-store' }); if (res.ok) track = await res.json(); } catch { /* shown as empty */ }
  if (S.view !== 'track') return;
  renderTrack(app, { track, league: S.league, esc, playerHref });
}

// ---------- injuries ----------
function viewInjuries() {
  const st = D.starRanks(S.h), OFF = { nfl: /^(QB|RB|WR|TE|FB)$/ }[S.league];
  const up = S.live.slate.filter((g) => g.state !== 'post').filter(inSlot).sort((a, b) => a.date.localeCompare(b.date));
  const games = up.filter((g) => Date.parse(g.date) - Date.parse(up[0].date) < 20 * 3600000);
  const mode = viewInjuries.mode ?? (games.length ? 'games' : 'teams');
  const offOnly = OFF ? (viewInjuries.off ?? true) : false;
  // 0 out, 1 doubtful, 2 questionable / day-to-day, 3 long-term (injured reserve / injured list)
  const sev = (s) => (/reserve|injured list|\d+-day|\bIL\b/i.test(s) ? 3 : /out|suspen/i.test(s) ? 0 : /doubt/i.test(s) ? 1 : 2);
  const find = (i) => (i.id && Object.values(S.h.players).map((m) => m.get(i.id)).find(Boolean)) || null;
  const byTeam = new Map();
  for (const i of S.live.injuries) {
    if (!i.team || (offOnly && !OFF.test(i.pos || ''))) continue;
    const p = find(i), rank = (p && st.get(p.id)) || null;
    if (!byTeam.has(i.team)) byTeam.set(i.team, []);
    byTeam.get(i.team).push({ ...i, p, rank, sev: sev(i.status) });
  }
  for (const l of byTeam.values()) l.sort((a, b) => a.sev - b.sev || (a.rank ?? 1e9) - (b.rank ?? 1e9) || String(b.date).localeCompare(String(a.date)));
  const one = (i) => {
    const part = (String(i.note).match(/\(([^)\d]{2,30})\)/) || [])[1];
    const name = i.p ? `<a href="${playerHref(i.p, S.h.cfg.markets.find((m) => m.group === i.p.group).key)}"><b>${esc(i.name)}</b></a>` : `<b>${esc(i.name)}</b>`;
    return `<div class="inj s${i.sev}"><div class="inj-top"><span>${name} <span class="muted small">${esc(i.pos || '')}</span>${i.rank && i.rank <= D.STAR_COUNT[S.league] ? ` <span class="star" data-tip="Popularity rank among offensive players">${i.rank}</span>` : ''}</span><span class="tag ${i.sev === 0 || i.sev === 3 ? 'u' : 'w'}">${esc(i.status)}</span></div>
    <div class="small muted">${part ? `<b class="inj-part">${esc(part)}</b> · ` : ''}${i.date ? `updated ${esc(day(i.date))}` : ''}</div>${String(i.note).length > 24 ? `<div class="small inj-note detail">${esc(i.note)}</div>` : ''}</div>`;
  };
  const team = (t) => {
    const l = byTeam.get(t) || [], now = l.filter((i) => i.sev < 3), long = l.filter((i) => i.sev === 3);
    const n = (k) => l.filter((i) => i.sev === k).length;
    const sum = [[n(0), 'out'], [n(1), 'doubtful'], [n(2), 'questionable'], [long.length, 'long-term']].filter((x) => x[0]).map((x) => `${x[0]} ${x[1]}`).join(' · ');
    return `<div class="inj-team" style="border-top:3px solid #${esc(S.h.teams[t]?.color || '2b2b2b')}"><div class="inj-th">${logo(t)}<b>${esc(S.h.teams[t]?.name || t)}</b><span class="muted small">${sum || 'no one listed'}</span></div>
    ${now.map(one).join('') || '<div class="small muted inj-none">No one out or questionable.</div>'}
    ${long.length ? `<details class="inj-long"><summary>Long-term / injured reserve (${long.length})</summary>${long.map(one).join('')}</details>` : ''}</div>`;
  };
  const shown = mode === 'games' ? games.length * 2 : byTeam.size;
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} injuries</h1>
  ${slotBar()}<p class="sub"><span class="tag u">Out</span> will not play. <span class="tag w">Questionable</span> might. A gold number marks a popular player — when he sits, teammates get more.</p>
  <div class="controls"><div class="seg" id="im"><button data-v="games" class="${mode === 'games' ? 'on' : ''}">By game</button><button data-v="teams" class="${mode === 'teams' ? 'on' : ''}">All teams</button></div>
  ${OFF ? `<div class="seg" id="ioff"><button data-v="1" class="${offOnly ? 'on' : ''}">Offense only</button><button data-v="0" class="${offOnly ? '' : 'on'}">All positions</button></div>` : ''}<span class="count">${shown} teams</span></div>
  ${mode === 'games' ? (games.length ? games.map((g) => `<div class="panel inj-game"><div class="inj-head"><span class="inj-match">${logo(g.away)}<b>${esc(g.away)}</b><span class="muted">@</span>${logo(g.home)}<b>${esc(g.home)}</b></span><span class="muted small">${esc(when(g.date))}${g.odds?.details ? ` · ${esc(g.odds.details)}` : ''}${g.odds?.total ? ` · total ${g.odds.total}` : ''}</span></div><div class="inj-cols">${team(g.away)}${team(g.home)}</div></div>`).join('') : '<div class="empty">No upcoming games. Switch to “All teams”.</div>')
    : (byTeam.size ? `<div class="inj-grid">${[...byTeam.keys()].sort().map((t) => `<div class="panel inj-game">${team(t)}</div>`).join('')}</div>` : '<div class="empty">No injuries listed.</div>')}`;
  $('#im').onclick = (e) => { if (e.target.dataset.v) { viewInjuries.mode = e.target.dataset.v; viewInjuries(); } };
  if ($('#ioff')) $('#ioff').onclick = (e) => { if (e.target.dataset.v) { viewInjuries.off = e.target.dataset.v === '1'; viewInjuries(); } };
}

// ---------- player ----------
function viewPlayer(group, id, marketKey, lineArg) {
  const p = S.h.players[group]?.get(id);
  if (!p) { app.innerHTML = '<div class="empty"><h3>Player not found</h3>No games this season.</div>'; return; }
  // Only stats that belong to his position, and only ones he has actually recorded (or has a line for).
  const groupMarkets = S.h.cfg.markets.filter((m) => m.group === group);
  // A stat outside his position still shows when a sportsbook posts a line for it (a two-way player's
  // tackles) or when the link asks for it and he has recorded it, so a board row never opens a different stat.
  const hasLine = (m) => D.playerLines(S.live, p, m.key).length > 0, recorded = (m) => D.relevantGames(S.h, p, m.key).some((x) => x.v);
  const byPos = new Set(marketsFor(S.league, p, groupMarkets).map((m) => m.key));
  const fit = groupMarkets.filter((m) => hasLine(m) || (recorded(m) && (byPos.has(m.key) || m.key === marketKey)));
  const anyRecorded = groupMarkets.filter(recorded);
  const markets = fit.length ? fit : anyRecorded.length ? anyRecorded : groupMarkets;
  const market = markets.find((m) => m.key === marketKey) || markets[0];
  const posStats = statsFor(S.league, p), okStats = posStats && posStats.size ? new Set([...posStats, ...markets.flatMap((m) => m.sum)]) : null;
  const cols = S.h.groups[group].stats.map((k, i) => [k, i]).filter(([k]) => !okStats || okStats.has(k));
  const all = D.relevantGames(S.h, p, market.key);
  const lines = D.playerLines(S.live, p, market.key), main = lines.find((l) => l.main);
  const st = (viewPlayer.st ||= { range: 10, split: 'all', vs: false, without: null, script: 'all', full: false, qb: false });
  const mates = D.keyTeammatesOut(S.h, S.live, p);
  if (st.pid !== p.id) { st.without = null; st.script = 'all'; st.full = false; st.qb = false; st.pid = p.id; }
  const lowN = all.filter((x) => x.low).length;
  // Likely quarterback today (inferred from posted passing lines) — only offered when some of his games had someone else throwing.
  const qbGuess = S.league === 'nfl' && p.p !== 'QB' && ['RB', 'WR', 'TE', 'FB'].includes(p.p) ? D.likelyQB(S.h, S.live, p.t) : null;
  const mineNow = all.filter((x) => x.team === p.t), qbGames = qbGuess ? mineNow.filter((x) => qbGuess.started.has(x.gi)).length : 0;
  const qb = qbGuess && qbGames && qbGames < mineNow.length ? qbGuess : null;
  if (!lowN) st.full = false; if (!qb) st.qb = false;
  viewPlayer.again = () => viewPlayer(group, id, marketKey, lineArg);
  const mateOff = mates.find((t) => t.mate.id === st.without) || null;
  let line = lineArg !== undefined && Number.isFinite(Number(lineArg)) ? Number(lineArg) : main?.line ?? D.referenceLine(all) ?? 0.5;
  const game = D.nextGameFor(S.live, p.t), opp = game ? (game.home === p.t ? game.away : game.home) : null;
  const filt = (g) => g.filter((x) => (st.split === 'all' || (st.split === 'home') === x.home) && (!st.vs || x.opp === opp) && (!mateOff || (x.team === p.t && !mateOff.played.has(x.gi))) && (st.script === 'all' || (st.script === 'blow') === D.isBlowout(S.league, x)) && (!st.full || !x.low) && (!st.qb || (x.team === p.t && qb.started.has(x.gi))));
  const shown = filt(all).slice(0, st.range === 'all' ? 999 : st.range);
  const sum = D.summarize(shown, line), season = D.summarize(all, line);
  const mkt = main && line === main.line ? D.marketProb(main) : null;
  const rowNow = D.buildRow(S.h, S.live, p, market.key, line, lines.find((l) => l.line === line) || null, game);
  const why = rowNow?.why;
  const e = D.estimate(rowNow?.rec ?? season, mkt);
  const leg = currentEntry().legs.find((l) => l.playerId === p.id), legHere = leg && leg.marketKey === market.key && leg.line === line ? leg : null;
  const bucket = bucketOf(S.league, group, p.p, p.p === 'SP'), dvp = opp && bucket ? S.h.dvp[opp]?.b?.[bucket]?.[market.key] : null;
  const inj = S.live.injuryById.get(p.id);
  const shot = S.league === 'mlb' ? `https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_auto:best/v1/people/${p.id}/headshot/67/current` : `https://a.espncdn.com/i/headshots/${S.league}/players/full/${p.id}.png`;
  const go = (m, l) => { location.hash = playerHref(p, m, l); };
  // A "last N" window that already covers the whole season would just repeat the Season row.
  const windows = [...[5, 10, 20].filter((n) => all.length > n).map((n) => [`Last ${n}`, all.slice(0, n)]), ['Season', all], ...(lowN ? [[`Full games only (${all.length - lowN})`, D.fullGames(all)]] : []), ['Home', all.filter((x) => x.home)], ['Away', all.filter((x) => !x.home)]];
  if (opp) windows.push([`vs ${opp}`, all.filter((x) => x.opp === opp)]);
  if (qb) windows.push([`With ${qb.p.n} at QB`, mineNow.filter((x) => qb.started.has(x.gi))], ['With other QBs', mineNow.filter((x) => !qb.started.has(x.gi))]);
  const grp = S.h.groups[group];
  app.innerHTML = `<div class="phead"><img class="shot" src="${shot}" alt="" onerror="this.remove()"><div><h1>${esc(p.n)}${injTag(inj)}${roleTag(p)}</h1>
    <div class="meta">${logo(p.t)}${esc(S.h.teams[p.t]?.name || p.t)}${p.p ? ` · ${esc(p.p)}` : ''} · ${all.length} games${game ? ` · next: ${ha(game.home === p.t, opp)} ${esc(when(game.date))}` : ''}${qbGuess ? ` · <span data-tip="Inferred: no feed publishes starters, but he is the only ${esc(p.t)} quarterback the sportsbook has posted passing lines for.">likely QB: ${esc(qbGuess.p.n)} (inferred)</span>` : ''}</div>${inj ? `<div class="small warn">${esc(inj.note)}</div>` : ''}</div></div>
  <div class="chips" style="margin-bottom:12px">${markets.map((m) => `<span class="chip ${m.key === market.key ? 'on' : ''}" data-m="${m.key}">${esc(m.label)}</span>`).join('')}</div>
  <div class="controls">
    <label>Line <span class="stepper"><button id="dn" aria-label="Lower line">−</button><input id="ln" type="number" step="0.5" value="${line}"><button id="up" aria-label="Raise line">+</button></span></label>
    ${main ? `<span class="chip ${line === main.line ? 'on' : ''}" data-l="${main.line}" data-tip="Sportsbook line">${esc(main.books[0].b)} ${main.line}${main.books[0].o !== null ? ` · ${odds(main.books[0].o)}/${odds(main.books[0].u)}` : ''}</span>${main.open?.line !== null && main.open?.line !== undefined && main.open.line !== main.line ? `<span class="small muted">opened ${main.open.line}</span>` : ''}` : ''}${D.appLinesFor(S.live, p, market.key, main ? main.line : null).map((a) => `<span class="chip app ${line === a.line ? 'on' : ''}" style="--ac:${appStyle(a.app)[0]}" data-l="${a.line}" data-tip="${esc(a.app)}'s line. Tap to measure the chart and every hit rate against it.">${appBadge(a.app)}${esc(a.app.replace('DraftKings ', ''))} ${a.line}</span>`).join('')}${main ? '' : '<span class="tag ref" data-tip="No sportsbook line is posted. This starting line is his last-10 average.">REFERENCE LINE</span>'}
    <div class="seg" id="rg">${[5, 10, 20, 'all'].map((v) => `<button data-v="${v}" class="${String(st.range) === String(v) ? 'on' : ''}">${v === 'all' ? 'Season' : `L${v}`}</button>`).join('')}</div>
    <div class="seg" id="sp">${['all', 'home', 'away'].map((v) => `<button data-v="${v}" class="${st.split === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div>
    ${opp ? `<span class="chip ${st.vs ? 'on' : ''}" id="vs">vs ${esc(opp)} only</span>` : ''}
    ${rowNow ? `<span class="entry-add"><span class="small muted">Add to entry:</span><div class="seg" id="addleg">${['over', 'under'].map((v) => `<button data-v="${v}" class="${legHere?.side === v ? `on ${v[0]}` : ''}" data-tip="${legHere?.side === v ? 'In your entry — click to remove' : `Add ${esc(p.n)} ${v.toUpperCase()} ${line} ${esc(market.label)} to your entry`}">${legHere?.side === v ? '✓ ' : ''}${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div></span>` : ''}
  </div>
  <div class="controls"><span class="small muted">What if:</span>
    ${lowN ? `<span class="chip ${st.full ? 'on' : ''}" id="fullonly" data-tip="Leave out ${lowN} low-usage game${lowN > 1 ? 's' : ''} (left early, mop-up duty or no real role that day). ${esc(all.filter((x) => x.low).map((x) => `${day(x.game.d)}: ${x.low.replace('Low-usage game: ', '')}`).join(' '))}">Full games only (−${lowN})</span>` : ''}
    ${qb ? `<span class="chip ${st.qb ? 'on' : ''}" id="qbonly" data-tip="Only the ${qbGames} games in which ${esc(qb.p.n)} threw the most passes for ${esc(p.t)}. He is the likely starter — inferred from the sportsbook posting passing lines for him, not confirmed.">With ${esc(qb.p.n)} at QB (${qbGames})</span>` : ''}
    ${mates.map((t) => `<span class="chip ${st.without === t.mate.id ? 'on' : ''}" data-wo="${t.mate.id}" data-tip="Only games ${esc(t.mate.n)} did not play (${esc(t.inj.status)})">Without ${esc(t.mate.n)}</span>`).join('')}
    ${S.league !== 'mlb' ? `<div class="seg" id="sc">${[['all', 'All games'], ['blow', 'Blowouts only'], ['close', 'Close games only']].map(([v, l]) => `<button data-v="${v}" class="${st.script === v ? 'on' : ''}">${l}</button>`).join('')}</div>` : ''}
    ${mates.length ? '' : '<span class="small faint">no key teammates listed out</span>'}
  </div>
  ${why ? `<div class="bottomline bl-${why.verdict}"><b>${why.verdict === 'none' ? 'No clear pick' : `${why.verdict.toUpperCase()} ${line} ${esc(market.label)}`}</b><span>${why.verdict === 'none' ? `${why.pro} reason${why.pro === 1 ? '' : 's'} for the over, ${why.con} for the under. Skip it or wait for news.` : `${why.verdict === 'over' ? why.pro : why.con} reason${(why.verdict === 'over' ? why.pro : why.con) === 1 ? '' : 's'} for, ${why.verdict === 'over' ? why.con : why.pro} against. ${esc(((x) => (x ? gist(x) : ''))(why.list.filter((x) => x.weight > 0 && x.dir === (why.verdict === 'over' ? 1 : -1)).sort((a, b) => b.weight - a.weight)[0]))}`}${why.verdict !== 'none' && rowNow.rec.hits + rowNow.rec.misses < 8 ? ` <b style="color:var(--caution)">Small sample: only ${rowNow.rec.hits + rowNow.rec.misses} game${rowNow.rec.hits + rowNow.rec.misses === 1 ? '' : 's'} to go on.</b>` : ''}${rowNow?.bet ? (rowNow.bet.units ? ` <b class="over">Suggested: ${rowNow.bet.units}u ${rowNow.bet.side}.</b>` : ` <b>No bet suggested:</b> ${esc(rowNow.bet.stop || 'the edge is too small')}.`) : ''}</span></div>` : ''}
  <div class="tiles">
    ${why ? `<div class="tile${tone(why.verdict === 'over' ? 1 : why.verdict === 'under' ? -1 : 0)}" data-tip="The one lean for this prop: every reason below weighed together. It is the same lean the board shows."><label>Lean</label><b class="${why.verdict === 'none' ? '' : why.verdict}">${why.verdict === 'none' ? 'No lean' : why.verdict.toUpperCase()}</b><small>▲${why.pro} for the over · ▼${why.con} for the under</small></div>` : ''}
    <div class="tile${tone(sum.rate === null ? 0 : sum.rate >= 0.55 ? 1 : sum.rate <= 0.45 ? -1 : 0)}"><label>Over ${line}</label><b class="${sum.rate === null ? '' : sum.rate >= 0.5 ? 'over' : 'under'}">${pct(sum.rate)}</b><small>${sum.hits} of ${sum.hits + sum.misses}${sum.pushes ? ` · ${sum.pushes} push` : ''}</small></div>
    <div class="tile detail${tone(sum.avg === null ? 0 : sum.avg > line ? 1 : sum.avg < line ? -1 : 0)}"><label>Average</label><b>${f1(sum.avg)}</b><small>median ${f1(sum.med)}</small></div>
    <div class="tile detail${tone(!sum.ci ? 0 : sum.ci.low >= 0.5 ? 1 : sum.ci.high <= 0.5 ? -1 : 0)}" data-tip="95% range for his true over rate given this sample size. Wide range = small sample."><label>Honest range</label><b>${sum.ci ? `${Math.round(sum.ci.low * 100)}–${Math.round(sum.ci.high * 100)}%` : '–'}</b><small>${sum.n} games</small></div>
    ${mkt ? `<div class="tile detail${tone(mkt.over >= 0.52 ? 1 : mkt.over <= 0.48 ? -1 : 0)}"><label>Market says</label><b>${pct(mkt.over)}</b><small>no-vig over · fair ${odds(probToAmerican(mkt.over))}</small></div>` : ''}
    <div class="tile detail${tone(e.edge > 0.02 ? 1 : e.edge < -0.02 ? -1 : 0)}" data-tip="From his season record alone${lowN ? ' (full games only)' : ''}: the over rate pulled toward ${mkt ? 'the market probability' : '50%'} by ${D.PRIOR} phantom games, so small samples cannot produce big edges. The Lean tile weighs every reason, not just the record, so the two can differ."><label>Record estimate</label><b class="${e.edge >= 0 ? 'over' : 'under'}">${pct(e.est)}</b><small>${signed(e.edge)} vs ${mkt ? 'the market' : '50%'} · record only</small></div>
    ${rowNow?.bet ? `<div class="tile${tone(rowNow.bet.units ? 1 : -1)}" data-tip="Quarter-Kelly on the conservative estimate. 1 unit = 1% of bankroll; your unit is set to $${S.unit} on the Calculators page."><label>Bet sizing</label><b class="${rowNow.bet.units ? 'over' : ''}">${rowNow.bet.units ? `${rowNow.bet.units}u ${rowNow.bet.side}` : 'Pass'}</b><small>${rowNow.bet.units ? `risk ${money(rowNow.bet.units * S.unit)} to win ${money(rowNow.bet.units * S.unit * rowNow.bet.winPerUnit)} · EV ${signed(rowNow.bet.ev)}` : esc(rowNow.bet.stop || 'edge too small')}</small></div>` : ''}
    ${dvp ? `<div class="tile${tone(dvp[1] > S.h.dvpTeams * 2 / 3 ? 1 : dvp[1] <= S.h.dvpTeams / 3 ? -1 : 0)}" data-tip="Green = this defense gives up a lot of this stat (good for the over). Red = it gives up little."><label>${esc(opp)} allows</label><b>${dvp[0].toFixed(1)}</b><small>rank ${dvp[1]} of ${S.h.dvpTeams} to ${esc(bucket)}</small></div>` : ''}
  </div>
  <div class="panel pad" data-gp="${group}|${id}|${market.key}|${line}">${chart(shown, line, sum.avg)}</div>
  <h2 style="margin-top:14px">Every stat, last 10 games</h2>
  <div class="minis">${markets.filter((m) => m.key === market.key || D.playerLines(S.live, p, m.key).length || D.relevantGames(S.h, p, m.key).some((x) => x.v)).map((m) => { const ml = D.playerLines(S.live, p, m.key).find((l) => l.main)?.line ?? D.referenceLine(D.relevantGames(S.h, p, m.key)); const sm = D.summarize(D.relevantGames(S.h, p, m.key).slice(0, 10), ml); return `<div class="mini ${m.key === market.key ? 'on' : ''}" data-m="${m.key}"><div class="mini-h"><b>${esc(m.label)}</b><span class="muted small">line ${ml ?? '–'}</span></div>${spark(p, m.key, ml, 10, 190, 44)}<div class="small muted">avg ${f1(sm.avg)} · over ${sm.hits}/${sm.hits + sm.misses}</div></div>`; }).join('')}</div>
  <div class="cols" style="margin-top:14px">
  ${why ? `<div class="panel pad why"><h2>Why ${why.verdict === 'none' ? 'there is no clear lean' : `the ${why.verdict} is the lean`} <span class="tag ${why.verdict === 'over' ? 'o' : why.verdict === 'under' ? 'u' : 'ref'}">${why.pro} for the over · ${why.con} for the under</span></h2>
    ${why.list.map((x) => `<div class="reason ${x.dir && x.weight > 0 ? '' : 'detail'}"><span class="dot ${x.dir > 0 ? 'up' : x.dir < 0 ? 'down' : ''}">${x.dir > 0 ? '▲' : x.dir < 0 ? '▼' : '•'}</span><div><b>${esc(x.label)}</b> <span class="small ${x.dir > 0 ? 'over' : x.dir < 0 ? 'under' : 'faint'}">${x.dir > 0 ? 'favors the over' : x.dir < 0 ? 'favors the under' : 'context'}</span><div class="muted">${esc(first(x.text))}<span class="detail">${esc(String(x.text).slice(first(x.text).length))}</span></div></div></div>`).join('')}
    <p class="small faint simple-only" style="margin:8px 0 0">Switch to Detailed (top of the page) for every reason and the full numbers.</p><p class="small faint detail" style="margin:8px 0 0">Each reason is weighed separately; small samples are marked and count for less. Use the "What if" buttons above to see only the games that match a situation.</p></div>` : '<div></div>'}
  <div class="grid">
    <div class="panel pad"><h2>Over ${line} by sample</h2><table class="plain"><tbody>${windows.map(([l, g]) => { const s = D.summarize(g, line); return `<tr><td>${esc(l)}</td><td class="c">${hrCell(s)}</td><td class="n muted">avg ${f1(s.avg)}</td></tr>`; }).join('')}</tbody></table></div>
    ${lines.some((l) => !l.main) ? `<div class="panel pad"><h2>Alternate lines</h2><p class="small muted" style="margin-top:-6px">Break-even is what the price needs; compare it with how often he actually cleared it.</p><table class="plain"><thead><tr><th>Over</th><th class="n">Price</th><th class="n">Break-even</th><th class="c">L10</th><th class="c">Season</th></tr></thead><tbody>${lines.filter((l) => l.books[0].o !== null).map((l) => `<tr class="click" data-l="${l.line}"><td><b>${l.line}</b>${l.main ? ' <span class="tag b">MAIN</span>' : ''}</td><td class="n price">${odds(l.books[0].o)}</td><td class="n">${pct(americanToImplied(l.books[0].o))}</td><td class="c">${hrCell(D.summarize(all.slice(0, 10), l.line))}</td><td class="c">${hrCell(D.summarize(all, l.line))}</td></tr>`).join('')}</tbody></table></div>` : ''}
  </div>
  </div>
  <h2 style="margin-top:16px">Game log <span class="muted small" style="font-weight:400">— hover a date or a bar for the full story of that game</span></h2>
  <div class="table-wrap" style="max-height:420px"><table><thead><tr><th>Date</th><th>Opp</th><th class="n">${esc(market.label)}</th>${cols.map(([k]) => `<th class="n">${esc(k)}</th>`).join('')}</tr></thead><tbody>${filt(all).map((x) => `<tr data-gp="${group}|${id}|${market.key}|${line}"><td class="hov" data-gx="${x.gi}">${esc(day(x.game.d))}${x.low ? ' <span class="tag ref">LOW-USE</span>' : ''}</td><td>${ha(x.home, x.opp)}</td><td class="n"><b class="${x.v > line ? 'over' : x.v < line ? 'under' : 'muted'}">${f1(x.v)}</b></td>${cols.map(([, i]) => `<td class="n">${f1(x.stats[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  ${S.league === 'nfl' ? '<p class="small muted">Only games where he recorded a stat are listed; a game with no targets or carries usually does not appear in the box score. Games marked LOW-USE (a quarterback with very few pass attempts, or a skill player with no targets or carries) stay in the hit rates shown here but are left out of the lean.</p>' : ''}`;
  const snap = (v) => Math.max(0, Math.round(v * 2) / 2);
  $('#dn').onclick = () => go(market.key, snap(line - (Number.isInteger(line) ? 0.5 : 1)));
  $('#up').onclick = () => go(market.key, snap(line + (Number.isInteger(line) ? 0.5 : 1)));
  $('#ln').onchange = (ev) => { const v = Number(ev.target.value); if (Number.isFinite(v)) go(market.key, v); };
  app.querySelectorAll('[data-m]').forEach((el) => { el.onclick = () => go(el.dataset.m); });
  app.querySelectorAll('[data-l]').forEach((el) => { el.onclick = () => go(market.key, el.dataset.l); });
  $('#rg').onclick = (ev) => { const v = ev.target.dataset.v; if (v) { st.range = v === 'all' ? 'all' : Number(v); viewPlayer(group, id, market.key, line); } };
  $('#sp').onclick = (ev) => { if (ev.target.dataset.v) { st.split = ev.target.dataset.v; viewPlayer(group, id, market.key, line); } };
  if ($('#vs')) $('#vs').onclick = () => { st.vs = !st.vs; viewPlayer(group, id, market.key, line); };
  if ($('#fullonly')) $('#fullonly').onclick = () => { st.full = !st.full; if (st.full) st.range = 'all'; viewPlayer(group, id, market.key, line); };
  if ($('#qbonly')) $('#qbonly').onclick = () => { st.qb = !st.qb; if (st.qb) st.range = 'all'; viewPlayer(group, id, market.key, line); };
  if ($('#addleg')) $('#addleg').onclick = (ev) => { const v = ev.target.dataset.v; if (v) { toggleLeg(rowNow, v); viewPlayer(group, id, market.key, line); } };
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
    return `<rect class="bar" x="${cx - bw / 2}" y="${Math.min(top, y(0) - 2)}" width="${bw}" height="${Math.max(2, y(0) - top)}" rx="3" fill="${c}"${x.low ? ' opacity=".4"' : ''} data-gx="${x.gi}"/>${labels ? `<text class="val" x="${cx}" y="${Math.min(top, y(0) - 2) - 4}" text-anchor="middle">${f1(x.v)}</text><text x="${cx}" y="${H - B + 14}" text-anchor="middle" class="${x.home ? 'cl-h' : 'cl-a'}">${x.home ? 'vs ' : '@'}${esc(x.opp)}</text><rect x="${cx - bw / 2}" y="${y(0) + 2}" width="${bw}" height="3" rx="1.5" fill="${x.home ? 'var(--home)' : 'var(--away)'}"/><text class="hov" data-gx="${x.gi}" x="${cx}" y="${H - B + 26}" text-anchor="middle">${esc(day(x.game.d))}</text>` : ''}`; }).join('')}
  ${avg !== null ? `<line class="avg" x1="${L}" x2="${W - R}" y1="${y(avg)}" y2="${y(avg)}"/>` : ''}
  <line class="ln" x1="${L}" x2="${W - R}" y1="${y(line)}" y2="${y(line)}"/><text class="lnlabel" x="${W - R + 5}" y="${y(line) + 4}">${line}</text>
  <text x="${L}" y="${H - 6}">oldest → most recent · dashed = line · dotted = average · blue = home · purple = away${g.some((x) => x.low) ? ' · faded bar = low-usage game' : ''}</text></svg>`;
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
  <div class="panel pad tldr"><b>The short version</b><ul><li><b class="over">Green</b> = over. <b class="under">Red</b> = under. Grey = no pick.</li><li><span class="ha h"><i>HOME</i></span> is blue. <span class="ha a"><i>AWAY</i></span> is purple. <span class="price">Prices</span> are teal. <span style="color:var(--caution)">Amber</span> = be careful (questionable, line moved). <span class="star">7</span> = popularity rank.</li><li>Start on the <b>Props board</b>. The best bets are at the top.</li><li>Tap a player. Read the one-line verdict, look at the chart, check the reasons.</li><li>Check <b>Injuries</b> and <b>Games &amp; odds</b> before you bet. Skip red boxes unless you know why.</li><li>Tap ＋ to build a 6-pick entry. <b>Track record</b> shows how past picks did.</li><li>Never bet more than the suggested units. Most props are a pass.</li></ul></div>
  <p>Speedy Sports Props rebuilds itself from public data on a schedule. Nothing here is proprietary: it is the same box scores and posted lines the paid tools repackage.</p>
  <h2>Where the numbers come from</h2><ul>
  <li><b>NBA &amp; NFL</b> game logs, schedules, injuries, weather and game odds: ESPN's public API.</li><li><b>MLB</b> game logs, schedule and probable pitchers: the official MLB Stats API.</li>
  <li><b>Prop lines</b>: DraftKings lines as republished by ESPN. NBA lines include prices and the alternate ladder; NFL lines come without prices.</li>
  <li><b>More sportsbooks</b> (optional): add a key from the-odds-api.com as the <code>ODDS_API_KEY</code> repository secret and their books are merged in.</li>
  <li><b>PrizePicks, Betr, Underdog</b>: these apps block automated access, so their lines are not pulled. Type their line on the Pick'em page and it is priced against the sportsbook.</li></ul>
  <h2>How to read it</h2><ul>
  <li><b>Hit rate</b> = how often the player went over the line in that sample. Pushes are left out.</li>
  <li><b>Mkt</b> = the sportsbook's own probability once its margin is removed. This is the number to beat, and it is usually sharper than any hit rate.</li>
  <li><b>OVER / UNDER / NO LEAN</b> = the one lean for a prop, the same on the board and on the player page. It comes from the reasons below weighed together, and appears only when they agree strongly enough. Over leans are listed at the top of the board, under leans at the bottom.</li>
  <li><b>Reasons</b> = separate factors weighed for and against the over: season record, recent form, playing time, key teammates out (with his numbers without them), the likely quarterback (NFL), matchup, earlier meetings, home/road, blowout risk from the spread, back-to-backs, weather and the sportsbook's price. A trend such as "worse on the road" or "less without a teammate" only counts when those games did not clearly land on the other side of the line. A day-to-day teammate is shown as a what-if and never counted.</li>
  <li><b>Shown but not counted</b>: <b>line movement</b> — every hit rate is already measured against the current line, so a lower line being easier to clear is in the record itself; a move of 10% or more is tagged SHARP as a warning that something changed. The <b>game total</b> counts only for points and touchdown props; for yards, catches and attempts it is background.</li>
  <li><b>Record edge</b> = from the season record alone: the hit rate pulled toward the market probability (50% when no price is posted), minus that probability. It shrinks small samples on purpose. Because the lean weighs every reason, the two can point different ways; the tag's tooltip says so when they do.</li>
  <li><b>LOW-USE</b> (NFL) = a game where he barely took part: a quarterback with fewer than 10 pass attempts (or under 40% of his usual), or a runner or receiver with no targets or carries. These games stay in the log and in the hit-rate columns, are faded on the charts, and are left out of the record the lean and the record edge use. The player page has a "Full games only" button.</li>
  <li><b>Likely QB</b> (NFL) = inferred, not confirmed: the one quarterback on the team the sportsbook has posted passing lines for. A receiver's page can then show only the games that quarterback threw the most passes.</li>
  <li><b>My entries</b> = the tray at the bottom of the screen. Press ＋ on a prop (or "Add to entry" on a player page) to build up to three six-pick entries. It keeps one pick per player, warns until there are six players from at least two teams, points out picks that are linked (same game, teammates on the same side, a quarterback with his own receiver), and exports the entries as JSON or text. Entries are saved in your browser only.</li>
  <li><b>Play</b> = a stake in units (1 unit = 1% of bankroll) from quarter-Kelly on a deliberately cautious estimate at the posted price, capped at 1 unit. A stake only appears when the price pays enough, the reasons and the last 10 games agree with the side, the sample is big enough, and there is no role change or injury flag. Most rows say Pass, and hovering shows why. These stakes come from a model that has not been tracked against results yet. That is how disciplined bettors operate: few bets, sized small, only when the price pays more than the chance requires.</li>
  <li><b>Opp</b> = how much the opponent allows to that position. <b>MIN ▲▼</b> = his minutes have changed, so old games mislead.</li></ul>
  <h2>What it cannot do</h2><ul>
  <li>No tool makes betting profitable by itself. Books price injuries and role changes faster than a hit rate reflects them; a "90% over" with a heavily juiced price is usually the market knowing something.</li>
  <li>The most reliable edges are structural: a pick'em line that is softer than the sportsbook's no-vig price, or a better price at one book than the market consensus.</li>
  <li>NFL box scores only list players who recorded a stat, so zero-touch games are missing from NFL logs.</li>
  <li>Times are shown in your device's timezone, with its label. No feed publishes starting lineups or snap counts, so "likely QB" and LOW-USE are inferences from box scores and posted lines.</li></ul>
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
    tip.innerHTML = `<div class="gc-h"><b>${esc(new Date(c.date).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))} ${ha(c.home, c.opp)}</b><span>${esc(c.result)}</span></div><div class="gc-v"><b class="${c.outcome || ''}">${f1(c.value)}</b> ${esc(c.label)}${c.outcome ? ` <span class="tag ${c.outcome === 'over' ? 'o' : c.outcome === 'under' ? 'u' : 'ref'}">${c.outcome.toUpperCase()} ${c.line}</span>` : ''}</div><div class="gc-s">${c.statLine.map(esc).join(' · ')}</div>${c.notes.length ? `<ul class="gc-n">${c.notes.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}`;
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
