import { LEAGUES, LEAGUE_KEYS, bucketOf, marketsFor, statsFor } from './lib/markets.js';
import { rateGame } from './lib/gamerate.js';
import { renderTrack, PLAYS, breakEven } from './views/track.js';
import * as D from './lib/data.js';
import { addLeg, entryProblems, correlationNotes, exportEntries, entriesMarkdown, ENTRY_SIZE } from './lib/entry.js';
import { americanToImplied, americanToDecimal, probToAmerican, devigTwoWay, expectedValue, mean } from './lib/edge.js';
import * as A from './lib/account.js';
import { renderAccount, renderPricing, renderReset } from './views/account.js';
import { renderTerms, renderPrivacy } from './views/legal.js';

// Stake suggestions stay off until the track record has enough graded picks to back them.
// With this off the site shows a neutral price check instead of units, everywhere.
const SHOW_STAKES = false;

const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (p, d = 0) => (p === null || p === undefined || Number.isNaN(p) ? '–' : `${(p * 100).toFixed(d)}%`);
const signed = (p, d = 1) => (p === null || Number.isNaN(p) ? '–' : `${p >= 0 ? '+' : ''}${(p * 100).toFixed(d)}%`);
const odds = (a) => (a === null || a === undefined ? '–' : a > 0 ? `+${a}` : `${a}`);
const f1 = (v) => (v === null || v === undefined ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Labels are Title Case; sentences stay sentence case. Table headers and tags are upper-cased in CSS.
const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'per', 'the', 'to', 'vs', 'with']);
const T = (s) => String(s).split(' ').map((w, i) => (i && SMALL.has(w.toLowerCase()) ? w.toLowerCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w)).join(' ').replace(/([(-])([a-z])/g, (m, a, c) => a + c.toUpperCase());
/** Sentences written in the data layer, tidied for display: no dash asides, no arrows. */
const plain = (s) => String(s ?? '').replace(/\s+—\s+/g, ': ').replace(/\s*→\s*/g, ' to ').replace(/[▲▼•]\s*/g, '');
const sentence = (s) => { const t = plain(s).trim(); return t ? t[0].toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.') : ''; };
const tri = (dir) => `<i class="tri ${dir > 0 ? 'up' : dir < 0 ? 'down' : 'flat'}"></i>`;
const proCon = (why) => `<span class="reasons"><span class="over">${tri(1)}${why.pro}</span><span class="under">${tri(-1)}${why.con}</span></span>`;
const empty = (title, text = '') => `<div class="empty"><h3>${title}</h3>${text ? `<p>${text}</p>` : ''}</div>`;
const SKELETON = '<div class="skeleton" aria-busy="true" aria-label="Loading"><i class="sk-title"></i><i class="sk-line"></i><i class="sk-bar"></i><i class="sk-block"></i></div>';
// Times are shown in the viewer's own timezone, and say which one.
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const clock = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const day = (iso) => new Date(iso).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
const minsAgo = (iso) => (iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)) : null);
const ago = (iso) => { const m = minsAgo(iso); return m === null ? 'unknown' : m < 1 ? 'just now' : m < 90 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
// Each platform keeps one colour: its badge, its chip and its line on the charts. Sportsbook prices are teal.
const APP_STYLE = { PrizePicks: ['#a855f7', 'PP'], ParlayPlay: ['#fde047', 'PL'], Underdog: ['#fb923c', 'UD'], 'DraftKings Pick6': ['#a3e635', 'P6'] };
const BOOK_COLOR = '#22d3ee';
const appStyle = (name) => APP_STYLE[name] || ['#e5e5e5', String(name).slice(0, 2).toUpperCase()];
const appBadge = (name) => { const [c, t] = appStyle(name); return `<i class="appb" style="--ac:${c}">${t}</i>`; };
const appShort = (name) => String(name).replace('DraftKings ', '');
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };

const S = { meta: null, league: null, view: null, h: null, live: null, render: null, board: { source: 'book', market: 'all', game: 'all', side: 'all', q: '', sort: 'pop', dir: -1, limit: 250, win: store.get('win', 'l10'), minG: 0, strong: false, healthy: false }, entries: store.get('entries', {}), pop: store.get('pop', 'stars'), simple: store.get('simple', true), slot: store.get('slot', 'all'), app: store.get('app', 'PrizePicks'), play: store.get('play', 'flex6'), theirs: store.get('theirs', {}) };
// Ordered by what people check first when they decide. Calculators and How It Works are reference pages.
const VIEWS = [['props', 'Props Board'], ['pickem', "Pick'em Edge"], ['injuries', 'Injuries'], ['games', 'Games & Odds'], ['defense', 'Defense vs Position'], ['track', 'Track Record']];
const MORE = [['tools', 'Calculators'], ['about', 'How It Works']];
const PHONE = window.matchMedia('(max-width: 700px)');

// ---------- plans ----------
// Only with the accounts backend, and only for visitors who are not premium. In static mode
// isFree() is always false, so nothing below locks anything. The server withholds the premium
// lines; these helpers decide what a free visitor is shown in their place.
const LOCK = '<svg class="lk" viewBox="0 0 12 14" aria-hidden="true"><path d="M3.4 6.2V4.1a2.6 2.6 0 0 1 5.2 0v2.1" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="1.4" y="6" width="9.2" height="7" rx="1.6" fill="currentColor"/></svg>';
const PREMIUM_VIEWS = new Set(['pickem', 'defense']);
const isFree = () => A.isFree();
/** Slate games whose lines a free visitor does not get. Worked out once per live file. */
function lockedIds() {
  if (!isFree() || !S.live) return NONE;
  if (S.live._locked?.[0] !== S.live.access) S.live._locked = [S.live.access, A.lockedGames(S.live)];
  return S.live._locked[1];
}
const NONE = new Set();
const gameLocked = (g) => Boolean(g) && lockedIds().has(String(g.id));
/** The call to action for a visitor who is not premium, and the line under it. */
function ctaRow() {
  const c = A.cta(A.me()), out = !A.user();
  return `<div class="cta-row"><a class="btn primary" href="${c.href}">${c.kind === 'upgrade' ? 'Upgrade to Premium' : c.label}</a>${out ? '<a class="btn" href="#/account?tab=signin">Sign In</a>' : ''}<a class="link small" href="#/pricing">Compare Free and Premium</a></div>`;
}
function ctaNote() {
  const pl = A.plan() || {}, c = A.cta(A.me());
  return c.kind === 'trial' ? `${plural(pl.trialDays, 'day')} of Premium, free. No card needed.` : c.kind === 'join' ? 'An account is free. No card needed.' : `Premium is ${esc(pl.priceLabel || '')} a ${esc(pl.interval || 'month')}. Cancel any time. Have a promo code? Enter it on your account page.`;
}
/** A whole page that belongs to Premium: what it does, and how to get it. */
function lockScreen(title, what, points) {
  app.innerHTML = `${stateBanner()}<div class="lockscreen"><span class="lock-tag">${LOCK}Premium</span><h1>${title}</h1><p class="sub">${what}</p><ul class="lock-points">${points.map((x) => `<li>${x}</li>`).join('')}</ul>${ctaRow()}<p class="note">${ctaNote()}</p></div>`;
}
/** A locked block inside a page that is otherwise free. */
const lockPanel = (title, text) => `<div class="lockpanel"><div class="lp-head">${LOCK}<b>${title}</b></div><p>${text}</p>${ctaRow()}<p class="note">${ctaNote()}</p></div>`;
/** Slim strip above the board for free visitors: the free game, how many are locked, one button. */
function freeBar() {
  if (!isFree() || !S.live) return '';
  const lockedN = lockedIds().size, free = A.freeGames(S.live), now = Date.now();
  if (!lockedN && !free.length) return '';
  const name = (g) => `${esc(g.away)} @ ${esc(g.home)}`;
  const open = free.filter((g) => g.state === 'pre' && Date.parse(g.date) > now);
  const lead = open.length ? `<b>${open.length > 1 ? 'Free Games' : 'Free Game'}</b><span>${open.slice(0, 3).map((g) => `${name(g)} · ${esc(when(g.date))}`).join(', ')}</span>` : free.length ? `<b>Free Game Has Started</b><span>${name(free[0])}</span>` : '<b>No Free Game Right Now</b>';
  const c = A.cta(A.me());
  return `<div class="freebar"><div class="fb-text">${lead}${lockedN ? `<span class="fb-locked">${LOCK}${plural(lockedN, 'other game')} locked</span>` : ''}</div><a class="btn primary" href="${c.href}">${c.label}</a></div>`;
}

// ---------- game-time filter (Eastern time, the way slates are named) ----------
const etHour = (iso) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
const slotOf = (iso) => { const h = etHour(iso); return h < 15 ? 'early' : h < 19 ? 'late' : 'night'; };
const SLOTS = [['early', '1 PM', 'Early', 'Starts before 3 PM Eastern'], ['late', '4 PM', 'Afternoon', 'Starts 3 PM to 7 PM Eastern'], ['night', 'Night', 'Night', 'Starts 7 PM Eastern or later']];
const slotCounts = () => (S.live?.slate || []).filter((g) => g.state !== 'post').reduce((m, g) => { m[slotOf(g.date)]++; return m; }, { early: 0, late: 0, night: 0 });
const slotNow = () => (!isFree() && S.slot !== 'all' && slotCounts()[S.slot] ? S.slot : 'all');
const inSlot = (g) => { const s = slotNow(); return s === 'all' || (!!g && slotOf(g.date) === s); };
function slotBar() {
  const c = slotCounts(), total = c.early + c.late + c.night, now = slotNow();
  if (!total) return '';
  const free = isFree();
  return `<div class="slotbar${free ? ' locked' : ''}"><span class="lbl">Game Time</span><span class="seg">${[['all', 'All', 'All', 'Every game', total], ...SLOTS.map((x) => [...x, c[x[0]]])].map(([k, nfl, other, tip, n]) => `<button data-slot="${k}" class="${now === k ? 'on' : ''}" ${n && !(free && k !== 'all') ? '' : 'disabled'} data-tip="${free && k !== 'all' ? 'Game-window filters are part of Premium' : tip}">${S.league === 'nfl' ? nfl : other}<span class="n">${n}</span>${free && k !== 'all' ? LOCK : ''}</button>`).join('')}</span></div>`;
}
document.addEventListener('click', (e) => { const b = e.target.closest?.('button[data-slot]'); if (!b || b.disabled) return; S.slot = b.dataset.slot; store.set('slot', S.slot); S.render?.(); });

// ---------- freshness: every source has its own clock ----------
// Minutes after which a source is flagged as old. Pick'em lines move during the day, so they get the shortest leash that the pull schedule allows.
const STALE = { stats: 120, book: 120, apps: 180, inj: 240 };
function sources() {
  const L = S.live, m = S.meta?.leagues?.[S.league];
  if (!L) return [];
  const list = [['stats', 'Stats and schedule', m?.updatedAt || L.generatedAt], ['book', 'Sportsbook lines', L.lines?.updatedAt || null], ['apps', "Pick'em lines", D.dfsApps(L).length ? L.lines?.oddsApi?.updatedAt || null : undefined], ['inj', 'Injuries', L.generatedAt]];
  return list.filter((x) => x[2] !== undefined).map(([k, label, at]) => ({ k, label, at, old: at === null || minsAgo(at) > STALE[k] }));
}
const appsOld = () => sources().find((x) => x.k === 'apps')?.old ?? false;
const sourceLine = (keys) => `<p class="note srcs">${sources().filter((x) => !keys || keys.includes(x.k)).map((x) => `<span class="${x.old ? 'old' : ''}" ${x.at ? `data-tip="Pulled ${esc(new Date(x.at).toLocaleString())}"` : ''}>${x.label} ${x.at ? ago(x.at) : 'time not recorded'}${x.old ? ' (old)' : ''}</span>`).join('')}</p>`;
function freshness() {
  if (!S.meta?.generatedAt) return;
  const el = $('#fresh'), src = sources(), old = src.some((x) => x.old) || minsAgo(S.meta.generatedAt) > STALE.stats;
  el.className = `fresh ${old ? 'stale' : ''}`;
  el.innerHTML = `<span class="pulse"></span>Updated ${ago(S.meta.generatedAt)}`;
  el.title = src.length ? src.map((x) => `${x.label}: ${x.at ? ago(x.at) : 'time not recorded'}${x.old ? ' (old)' : ''}`).join('\n') : `Data rebuilt ${new Date(S.meta.generatedAt).toLocaleString()}`;
}

// ---------- small render helpers ----------
const shotUrl = (p) => (S.league === 'mlb' ? `https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_auto:best/v1/people/${p.id}/headshot/67/current` : `https://a.espncdn.com/i/headshots/${S.league}/players/full/${p.id}.png`);
/** A small round player photo. Tries a light thumbnail first, then the full photo, then goes away. */
const faceFor = (league, id) => {
  if (!id || !league) return '';
  const full = league === 'mlb' ? `https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_auto:best/v1/people/${id}/headshot/67/current` : `https://a.espncdn.com/i/headshots/${league}/players/full/${id}.png`;
  const thumb = league === 'mlb' ? full.replace('w_180', 'w_96') : `https://a.espncdn.com/combiner/i?img=/i/headshots/${league}/players/full/${id}.png&w=96&h=70`;
  return `<img class="face" src="${esc(thumb)}" data-full="${esc(full)}" alt="" loading="lazy" decoding="async" onerror="if(this.dataset.full){this.src=this.dataset.full;delete this.dataset.full}else{this.remove()}">`;
};
const face = (p) => faceFor(S.league, p?.id);
const logo = (t) => (S.h.teams[t]?.logo ? `<img class="logo" src="${esc(S.h.teams[t].logo)}" alt="" loading="lazy" onerror="this.remove()">` : '');
const mlabel = (m) => esc(T(m.label));
/** Over rate for a sample. Samples under three games are shown plainly, without colour, and sort last. */
function hrCell(st) {
  if (!st || st.rate === null) return '<span class="hr h-na">–</span>';
  const r = st.rate, n = st.hits + st.misses;
  if (n < 3) return `<span class="hr h-thin" data-tip="Only ${plural(n, 'game')}. Too few to read anything into.">${st.hits}/${n}<small>${plural(n, 'game')}</small></span>`;
  const c = r >= 0.75 ? 'g3' : r >= 0.62 ? 'g2' : r > 0.52 ? 'g1' : r >= 0.48 ? '' : r >= 0.38 ? 'r1' : r >= 0.25 ? 'r2' : 'r3';
  return `<span class="hr ${c ? `h-${c}` : ''}">${Math.round(r * 100)}%<small>${st.hits}/${n}</small></span>`;
}
const rateKey = (st) => (st && st.rate !== null && st.hits + st.misses >= 3 ? st.rate : null);
function rankCell(d, n) {
  if (!d) return '<span class="faint">–</span>';
  const q = (d[1] - 1) / Math.max(1, n - 1); // 0 = stingiest, 1 = most generous
  const c = q >= 0.8 ? 'g3' : q >= 0.6 ? 'g1' : q <= 0.2 ? 'r3' : q <= 0.4 ? 'r1' : '';
  return `<span class="rank ${c ? `h-${c}` : ''}" data-tip="Allows ${d[0]} per game. Ranked ${d[1]} of ${n}, where 1 allows the least.">${d[1]}</span>`;
}
/** His record at a line, said for the side in question: "Under 2.5 in 9 of 13". */
const recordFor = (side, st, line) => `${side === 'under' ? 'Under' : 'Over'} ${line} in ${side === 'under' ? st.misses : st.hits} of ${st.hits + st.misses}`;
/** The data layer words the season record for the over. On an under lean, say it for the under. */
function forSide(text, side) {
  const t = plain(text);
  if (side !== 'under') return t;
  return t.replace(/^Over ([\d.]+) in (\d+) of (\d+) ((?:full )?games this season) \((\d+)%\)/, (m, l, h, n, g, p) => `Under ${l} in ${n - h} of ${n} ${g} (${100 - p}%)`).replace(/\bOver in (\d+) of (\d+) of those\./, (m, h, n) => `Under in ${n - h} of ${n} of those.`);
}
/** The one lean shown everywhere: the verdict of all reasons weighed together (row.lean). */
function leanTag(r) {
  const count = `${r.why.pro} for the over, ${r.why.con} for the under`;
  if (r.lean === 'none') return `<span class="tag ref" data-tip="${esc(r.why.held ? sentence(r.why.held) : `The reasons do not agree strongly enough to lean either way: ${count}.`)}">No Lean</span>`;
  const n = r.rec.hits + r.rec.misses, against = n >= 8 && (r.lean === 'over') !== (r.edge >= 0);
  return `<span class="tag ${r.lean === 'over' ? 'o' : 'u'}" data-tip="${esc(`Every reason weighed together: ${count}. ${recordFor(r.lean, r.rec, r.line)}${r.lowN ? ' full games' : ''} this season.${against ? ' The season record alone points the other way; the other reasons outweigh it.' : ''}`)}">${r.lean}</span>`;
}
const lowTag = (r) => (r.lowN ? ` <span class="tag ref" data-tip="${esc(`${r.lowGames.map((x) => `${x.date} vs ${x.opp}: ${x.note.replace('Low-usage game: ', '')}`).join(' ')} The hit-rate columns count every game. The lean leaves ${r.lowN > 1 ? 'these' : 'this one'} out: over in ${r.rec.hits} of ${r.rec.hits + r.rec.misses} full games.`)}">${r.lowN} Low-Use</span>` : '');
/** A window that covers his whole season repeats the Season column, so it is not shown twice. */
const winCell = (st, r, size) => (r.games <= size ? `<span class="hr h-na" data-tip="Only ${r.games} games this season, so this matches the Season column">–</span>` : hrCell(st));
function roleTag(p) {
  if (S.league !== 'nba') return '';
  const s = D.series(S.h, p, 'min');
  if (s.length < 8) return '';
  const a = mean(s.slice(0, 5).map((x) => x.v)), b = mean(s.map((x) => x.v));
  if (Math.abs(a - b) < 3 || Math.abs(a - b) / b < 0.15) return '';
  return ` <span class="tag w" data-tip="Minutes: last 5 average ${a.toFixed(1)}, season ${b.toFixed(1)}. His role has changed, so older games say less.">Min ${a > b ? 'Up' : 'Down'}</span>`;
}
/** Roster status when he is not on the active roster (practice squad and the like). */
const rsTag = (p) => (p.rs ? ` <span class="tag w" data-tip="${esc(`Roster status: ${p.rs}. He may not be active for the next game.`)}">${esc(p.rs)}</span>` : '');
const injTag = (i) => (i ? ` <span class="tag w" data-tip="${esc(`${i.status}. ${plain(i.note)}`)}">${esc(i.status.slice(0, 14))}</span>` : '');
/** Last-N strip: one bar per game, oldest to newest, coloured against the line. Bars open the hover card. */
function spark(p, marketKey, line, n = 10, w = 86, h = 26, lc = '') {
  const g = D.relevantGames(S.h, p, marketKey).slice(0, n).reverse();
  if (!g.length) return '';
  const max = Math.max(line || 0, ...g.map((x) => x.v), 1), bw = w / n, y = (v) => 2 + (h - 4) * (1 - v / max);
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" data-gp="${p.group}|${p.id}|${marketKey}|${line ?? ''}">${g.map((x, i) => `<rect data-gi="${g.length - 1 - i}" x="${(n - g.length + i) * bw + 1}" y="${Math.min(y(x.v), h - 3)}" width="${bw - 2}" height="${Math.max(2, h - 1 - y(x.v))}" rx="1.5"${x.low ? ' opacity=".4"' : ''} fill="${line === null || line === undefined ? 'var(--muted)' : x.v > line ? 'var(--over)' : x.v < line ? 'var(--under)' : 'var(--push)'}"/>`).join('')}${line !== null && line !== undefined ? `<line x1="0" x2="${w}" y1="${y(line)}" y2="${y(line)}" stroke="${lc || 'var(--text)'}" stroke-width="1" stroke-dasharray="2 2" opacity="${lc ? 1 : 0.7}" vector-effect="non-scaling-stroke"/>` : ''}</svg>`;
}
/** Tile colour: green when the number is good for the over, red when it is bad, plain when it is in between. */
const tone = (v) => (v > 0 ? ' good' : v < 0 ? ' bad' : '');
/** Home / away marker: blue for home, purple for away, everywhere on the site. */
const ha = (home, opp) => `<span class="ha ${home ? 'h' : 'a'}"><i>${home ? 'HOME' : 'AWAY'}</i> ${home ? 'vs' : '@'} ${esc(opp)}</span>`;
/** src = whose line this is ('book' or a pick'em app's name), so the chart can draw it in that platform's colour. */
const playerHref = (p, m, line, src) => `#/${S.league || S.h?.league}/player/${p.group}/${p.id}/${m}${line !== undefined && line !== null ? `/${line}${src ? `/${encodeURIComponent(src)}` : ''}` : ''}`;
const rowHref = (r) => playerHref(r.player, r.marketKey, r.line, r.app || (r.reference ? null : 'book'));
const whoLine = (r, withLogo = true) => `${withLogo ? logo(r.player.t) : ''}${esc(r.player.t)}${r.player.p ? ` · ${esc(r.player.p)}` : ''}${r.opp ? ` · ${ha(r.isHome, r.opp)}` : ''}${r.game ? ` · ${esc(when(r.game.date))}` : ''}`;

// ---------- routing ----------
const firstMarket = (p) => S.h.cfg.markets.find((m) => m.group === p.group).key;
function setTitle(page) { document.title = `${page ? `${page} · ` : ''}${S.league ? `${LEAGUES[S.league].name} · ` : ''}Speedy Sports Props`; }
/** Where Back on a player page goes: the last list page you were on, at the spot you left it. */
function backTarget() { return S.backTo && S.backTo.startsWith(`#/${S.league}/`) ? S.backTo : `#/${S.league}/props`; }
function backLabel() { const v = backTarget().split('/')[2] || 'props'; return VIEWS.find((x) => x[0] === v)?.[1] || 'Props Board'; }
function goBack() { const to = backTarget(); S.restore = to; location.hash = to; }

// ---------- account pages (backend mode only) ----------
// fresh: this draw is a visit (the address changed), not a redraw of the page that is already open.
const pageCtx = (fresh = false) => ({ esc, T, plural, LOCK, fresh, query: S.query, parts: S.parts || [], rerender: () => S.render?.() });
async function viewAdmin() {
  if (!A.user()?.admin) { app.innerHTML = empty('Admin Only', 'Sign in with the owner account to open this page.'); return; }
  if (app.querySelector('.adm')) return; // already open: a session refresh must not wipe a half-filled form
  app.innerHTML = SKELETON;
  let mod = null;
  try { mod = await import('./views/admin.js'); } catch { /* shown below */ }
  if (S.view !== 'admin') return;
  if (!mod) { app.innerHTML = empty('Admin Did Not Load', 'Check your connection and reload the page.'); return; }
  mod.renderAdmin(app, pageCtx());
}
const PAGES = {
  account: ['Account', (fresh) => renderAccount(app, pageCtx(fresh === true))], pricing: ['Pricing', () => renderPricing(app, pageCtx())], reset: ['Reset Password', () => renderReset(app, pageCtx())],
  admin: ['Admin', viewAdmin], terms: ['Terms', () => renderTerms(app, pageCtx())], privacy: ['Privacy', () => renderPrivacy(app, pageCtx())],
};
function swClearData() { try { navigator.serviceWorker?.controller?.postMessage({ type: 'clear-data' }); } catch { /* no worker */ } }
/** The session changed: signed in or out, a code redeemed, a subscription started, a trial run out. */
A.subscribe(async (ev) => {
  if (!S.meta) return; // still starting up; the first render reads the session itself
  chrome(); renderTray();
  if (!S.league) S.render?.(); // account pages redraw at once
  if (!ev.tierChanged) return;
  // The server sends different files to each plan, so the ones in memory (and the offline copy) are the wrong ones now.
  D.dropLive(); swClearData();
  if (S.h) {
    const lg = S.h.league;
    // route() waits for this, so a page opened in the meantime is drawn once, from the right file.
    const swap = S.swap = D.loadLive(lg, true).then((live) => {
      if (S.h?.league !== lg) return;
      S.live = live;
      // A different set of games and lines: the game filter and the Sportsbook / All Players choice start over.
      Object.assign(S.board, { game: 'all', source: D.bookRows(S.h, live).length ? 'book' : 'ref' });
    }, () => { /* the next load will ask again */ });
    await swap;
    if (S.swap === swap) S.swap = null;
  }
  if (S.league) { S.render?.(); renderTray(); }
});

async function route() {
  // Remember where you were on the page you are leaving, so Back can put you there again.
  if (S.hashNow && !/\/player\//.test(S.hashNow)) { (S.scrolls ||= {})[S.hashNow] = scrollY; if (/\/player\//.test(location.hash)) S.backTo = S.hashNow; }
  const cameFromPlayer = /\/player\//.test(S.hashNow || '');
  S.hashNow = location.hash;
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  S.query = new URLSearchParams(query);
  // Which mode is this? Asked once, before the first data file, because the answer decides where data comes from.
  if (!A.isReady()) { await A.init(); D.useBackend(A.isBackend()); }
  if (!S.meta) S.meta = await D.loadMeta().catch(() => null);
  // No data on the no-backend path. On a slow connection the session check may simply have timed out: ask once more, patiently.
  if (!S.meta && !A.isBackend() && !S.probed) { S.probed = true; if (await A.init({ timeout: 20000, again: true })) { D.useBackend(true); S.meta = await D.loadMeta().catch(() => null); } }
  if (!S.meta) { app.innerHTML = empty('No Data Yet', 'The first update has not finished. Reload in a few minutes.'); return; }
  if (['tools', 'about'].includes(parts[0])) { S.league = null; S.view = parts[0]; S.render = parts[0] === 'tools' ? viewTools : viewAbout; chrome(); window.scrollTo(0, 0); S.render(); setTitle(MORE.find((x) => x[0] === S.view)[1]); renderTray(); return; }
  if (PAGES[parts[0]]) {
    // Account pages exist only with the backend. Without it they do not, and the link lands on the board.
    if (!A.isBackend()) { location.replace('#/'); return; }
    S.league = null; S.view = parts[0]; S.parts = parts; S.render = PAGES[parts[0]][1]; chrome(); window.scrollTo(0, 0); S.render(true); setTitle(PAGES[parts[0]][0]); renderTray(); return;
  }
  let league = LEAGUE_KEYS.includes(parts[0]) ? parts[0] : null;
  if (!league) {
    const saved = store.get('league', null);
    league = S.meta.leagues[saved]?.games ? saved : ['nfl', 'nba', 'mlb'].find((k) => S.meta.leagues[k]?.state === 'in-season' && S.meta.leagues[k]?.games) || LEAGUE_KEYS.find((k) => S.meta.leagues[k]?.games);
    location.replace(`#/${league}/props`); return;
  }
  const fns = { props: viewBoard, pickem: viewPickem, games: viewGames, defense: viewDefense, injuries: viewInjuries, track: viewTrack, player: () => viewPlayer(parts[2], parts[3], parts[4], parts[5], parts[6] ? decodeURIComponent(parts[6]) : undefined) };
  // Anything else, including pages that have been retired, lands on the board.
  if (!fns[parts[1] || 'props']) { location.replace(`#/${league}/props`); return; }
  store.set('league', league);
  const changed = league !== S.h?.league;
  S.league = league; S.view = parts[1] || 'props';
  chrome();
  if (S.swap) { app.innerHTML = SKELETON; const here = location.hash; await S.swap; if (location.hash !== here) return; } // the plan just changed: its data is on the way
  if (changed || !S.h) {
    app.innerHTML = SKELETON;
    try { [S.h, S.live] = await Promise.all([D.loadHistory(league), D.loadLive(league)]); }
    catch (e) { app.innerHTML = empty(`${esc(LEAGUES[league].name)} Data Is Not Available Yet`, esc(e.message)); return; }
    if (S.league !== league) return;
    // The file says which plan it was cut for. If that is not the plan this page thinks it has (a trial ran out), ask again.
    if (A.isBackend() && S.live.access?.tier && S.live.access.tier !== A.access()?.tier) A.refresh().catch(() => {});
    Object.assign(S.board, { market: 'all', game: 'all', q: '', side: 'all', minG: 0, strong: false, healthy: false, limit: 250, source: D.bookRows(S.h, S.live).length ? 'book' : 'ref' });
    freshness();
  }
  S.render = fns[S.view];
  // Changing the stat or the line on the same player keeps your place: the big chart stays
  // where it was on screen (or glides into view) and the new one fades in.
  const playerKey = S.view === 'player' ? `${league}/${parts[2]}/${parts[3]}` : null;
  const samePlayer = Boolean(playerKey) && playerKey === S.playerKey && !changed;
  S.playerKey = playerKey;
  const before = samePlayer ? $('.chartbox')?.getBoundingClientRect() : null;
  if (!samePlayer) window.scrollTo(0, 0);
  S.render();
  if (S.view !== 'player' && (S.restore === location.hash || cameFromPlayer) && S.scrolls?.[location.hash]) window.scrollTo(0, S.scrolls[location.hash]);
  S.restore = null;
  if (samePlayer) {
    const box = $('.chartbox');
    if (box) {
      const now = box.getBoundingClientRect(), head = ($('#viewTabs')?.getBoundingClientRect().bottom || 0) + 8;
      const wasVisible = before && before.bottom > head + 60 && before.top < innerHeight - 60;
      if (wasVisible) window.scrollBy(0, now.top - before.top);
      else window.scrollTo({ top: Math.max(0, scrollY + now.top - head), behavior: 'smooth' });
      box.classList.add('swap');
    }
  }
  if (S.view !== 'player') setTitle(VIEWS.find((x) => x[0] === S.view)?.[1]);
  renderTray();
}

function chrome() {
  const lg = S.league || store.get('league', null) || 'nfl', keep = VIEWS.some((x) => x[0] === S.view) ? S.view : 'props';
  $('#leagueTabs').innerHTML = ['nfl', 'nba', 'mlb'].map((k) => {
    const m = S.meta.leagues[k];
    return `<a href="#/${k}/${keep}" class="${k === lg ? 'on' : ''}" data-tip="${m ? `${esc(m.season)} season, ${esc(String(m.state).replace('-', ' '))}` : 'No data'}">${LEAGUES[k].name}<span class="dot ${m?.state === 'in-season' ? 'live' : ''}"></span></a>`;
  }).join('');
  document.body.classList.toggle('simple', S.simple);
  const nav = $('#viewTabs');
  const free = isFree(), more = A.isBackend() && !A.hasSubscription(A.me()) && !A.user()?.admin ? [...MORE, ['pricing', 'Pricing']] : MORE;
  nav.innerHTML = `<div class="views-in">${VIEWS.map(([k, label]) => `<a href="#/${lg}/${k}" class="${S.league && S.view === k ? 'on' : ''}">${label}${free && PREMIUM_VIEWS.has(k) ? `${LOCK}<span class="sr"> (Premium)</span>` : ''}</a>`).join('')}<span class="gap"></span>${more.map(([k, label]) => `<a href="#/${k}" class="sec ${S.view === k ? 'on' : ''}">${label}</a>`).join('')}</div>`;
  accountControl();
  const on = $('a.on', nav); if (on) nav.scrollLeft = on.offsetLeft + on.offsetWidth > nav.clientWidth - 48 ? on.offsetLeft - 16 : 0;
  const mode = $('#mode');
  mode.dataset.tip = 'Simple shows what you need to decide. Detailed shows every number.';
  mode.innerHTML = `<button data-v="1" class="${S.simple ? 'on' : ''}">Simple</button><button data-v="0" class="${S.simple ? '' : 'on'}">Detailed</button>`;
  mode.onclick = (e) => { const v = e.target.dataset.v; if (!v || (v === '1') === S.simple) return; S.simple = v === '1'; store.set('simple', S.simple); chrome(); S.render?.(); };
  freshness();
}
/** The account control at the right of the header, the footer links and the body classes the plan styles hang on. */
const PERSON = '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="4.2" r="2.7"/><path d="M1.6 13.2a5.4 5.4 0 0 1 10.8 0z"/></svg>';
function accountControl() {
  const el = $('#acct'), on = A.isBackend(), u = A.user();
  document.body.classList.toggle('has-acct', on);
  document.body.classList.toggle('acct-out', on && !u);
  document.body.classList.toggle('tier-free', isFree());
  if ($('#footLinks')) $('#footLinks').hidden = !on;
  if (!el) return;
  el.hidden = !on;
  if (!on) { el.innerHTML = ''; return; }
  if (!u) { const c = A.cta(A.me()); el.innerHTML = `<a class="acct-in" href="#/account?tab=signin">Sign In</a><a class="btn primary" href="${c.href}">${c.kind === 'trial' ? '<span class="wide">Start&nbsp;</span>Free Trial' : c.label}</a>`; return; }
  const b = A.planBadge(A.me());
  el.innerHTML = `<a class="plan t-${b.tone} ${S.view === 'account' ? 'on' : ''}" href="#/account" aria-label="Your account. Plan: ${esc(b.label)}">${PERSON}${esc(b.label)}</a>`;
}
function stateBanner() {
  const m = S.meta.leagues[S.league]; let out = '';
  if (m && !m.ok) out += `<div class="banner">The last ${LEAGUES[S.league].name} update failed, so this is the previous data. ${esc(sentence(m.error))}</div>`;
  if (S.h.state !== 'in-season') out += `<div class="banner"><b>${LEAGUES[S.league].name} is out of season.</b> This is the finished ${esc(S.h.season)} season${S.live.next ? `, and the next game is ${esc(new Date(S.live.next.date).toLocaleDateString([], { month: 'long', day: 'numeric' }))}` : ''}. Lines here are reference lines built from each player's own average. Sportsbook lines return when games do.</div>`;
  return out;
}

// ---------- props board ----------
const SORTS = { pop: (r) => (r.star ? -r.star : null), player: (r) => r.player.n, line: (r) => r.line, l5: (r) => rateKey(r.l5), l10: (r) => rateKey(r.l10), l20: (r) => rateKey(r.l20), season: (r) => rateKey(r.season), vs: (r) => rateKey(r.vsOpp), split: (r) => rateKey(r.split), avg: (r) => r.l10.avg - r.line, streak: (r) => (r.streak.side === 'over' ? 1 : -1) * r.streak.length, why: (r) => Math.abs(r.why.score), play: (r) => (SHOW_STAKES ? (r.bet ? r.bet.units * 10 + Math.max(0, r.bet.ev) : null) : r.bet && r.mkt ? r.bet.prob - r.bet.breakEven : null), dvp: (r) => r.dvp?.[1] ?? null, implied: (r) => r.mkt?.over ?? null, edge: (r) => Math.abs(r.edge) };
const WINS = [['l5', 'Last 5'], ['l10', 'Last 10'], ['l20', 'Last 20'], ['season', 'Season'], ['vs', 'vs This Opponent'], ['split', 'Home / Away']];
/** The strongest cases on the board. With stakes off they are ranked by the weight of the reasons alone. */
const strongest = (rows) => D.topPlays(SHOW_STAKES ? rows : rows.map((r) => (r.bet ? { ...r, bet: null } : r)));
function viewBoard() {
  const b = S.board, cfg = S.h.cfg;
  if (b.source === 'ref' && b.market === 'all') b.market = cfg.markets[0].key;
  const appsNow = D.dfsApps(S.live), appName = appsNow.includes(S.app) ? S.app : appsNow[0];
  if (b.source === 'app' && !appName) b.source = 'book';
  let rows = b.source === 'app' ? D.appRows(S.h, S.live, appName) : b.source === 'book' ? D.bookRows(S.h, S.live) : D.referenceRows(S.h, S.live, b.market);
  rows = rows.filter((r) => inSlot(r.game) && !gameLocked(r.game));
  const baseEmpty = !rows.length;
  const games = [...new Map(rows.filter((r) => r.game).map((r) => [r.game.id, r.game])).values()].sort((x, y) => x.date.localeCompare(y.date));
  const have = new Set(rows.map((r) => r.marketKey));
  // Kickoff windows: games that start at the same time, e.g. the Sunday 1:00 slate.
  const slates = [...games.reduce((m, g) => m.set(g.date, (m.get(g.date) || 0) + 1), new Map())].filter(([, n]) => n >= 2);
  if (b.game.startsWith('slate:') && !slates.some(([d]) => `slate:${d}` === b.game)) b.game = 'all';
  if (b.game !== 'all' && !b.game.startsWith('slate:') && !games.some((g) => g.id === b.game)) b.game = 'all';
  if (b.game.startsWith('slate:')) rows = rows.filter((r) => `slate:${r.game?.date}` === b.game);
  else if (b.game !== 'all') rows = rows.filter((r) => r.game?.id === b.game);
  if (b.minG) rows = rows.filter((r) => r.games >= b.minG);
  if (b.strong) rows = rows.filter((r) => r.rec.rate !== null && r.rec.hits + r.rec.misses >= 5 && (r.rec.rate >= 0.65 || r.rec.rate <= 0.35));
  if (b.healthy) rows = rows.filter((r) => !r.injury);
  // Players who are not expected to play stay off the list. Typing a name in the filter (or the search box) still finds them.
  const beforeActive = rows.length;
  if (!b.q) rows = rows.filter((r) => !D.isInactive(r));
  const hiddenInactive = beforeActive - rows.length;
  const stars = S.pop === 'stars';
  const everyone = rows; // the strongest cases look at every player, not only the popular ones
  if (stars && b.market !== 'all' && !D.isOffenseMarket(S.league, b.market)) b.market = b.source !== 'ref' ? 'all' : cfg.markets[0].key;
  if (stars && !b.q) rows = rows.filter((r) => D.isStarRow(S.h, r));
  if (b.q) { const q = b.q.toLowerCase(); rows = rows.filter((r) => r.player.n.toLowerCase().includes(q) || r.player.t.toLowerCase() === q); }
  if (b.market !== 'all') rows = rows.filter((r) => r.marketKey === b.market);
  const nOver = rows.filter((r) => r.lean === 'over').length, nUnder = rows.filter((r) => r.lean === 'under').length, nNone = rows.length - nOver - nUnder;
  if (b.side !== 'all') rows = rows.filter((r) => r.lean === b.side);
  const key = SORTS[b.sort] || SORTS.edge;
  rows.sort((x, y) => { const a = key(x), c = key(y); if (a === null || a === undefined) return 1; if (c === null || c === undefined) return -1; return typeof a === 'string' ? b.dir * a.localeCompare(c) : b.dir * (a - c); });
  // Overs at the top, no-lean in the middle, unders at the bottom; the chosen sort applies inside each group.
  const grp = (r) => (r.lean === 'over' ? 0 : r.lean === 'under' ? 2 : 1);
  rows = rows.map((r, i) => [r, i]).sort((x, y) => grp(x[0]) - grp(y[0]) || x[1] - y[1]).map((x) => x[0]);
  const priced = rows.some((r) => r.mkt);
  const showL20 = rows.some((r) => r.games > 20); // an NFL season never reaches 20 games
  const win = WINS.some(([k]) => k === b.win) && (b.win !== 'l20' || showL20) ? b.win : 'l10';
  const sparkN = S.simple && win === 'l5' ? 5 : S.simple && win === 'l20' ? 20 : 10;
  viewBoard.rows = rows;
  const free = isFree();
  const top = free || b.q || b.side !== 'all' ? { rows: [] } : strongest((stars ? everyone.filter((r) => D.isStarRow(S.h, r)) : everyone).filter((r) => b.market === 'all' || r.marketKey === b.market));
  const phone = PHONE.matches, old = b.source === 'app' && appsOld();
  const th = (k, label, cls = 'n', tip = '') => `<th class="${cls} sort ${b.sort === k ? `sorted${b.dir > 0 ? ' asc' : ''}` : ''}" data-sort="${k}" ${tip ? `data-tip="${esc(tip)}"` : ''}>${label}</th>`;
  const mk = (b.source !== 'ref' ? cfg.markets.filter((m) => have.has(m.key)) : cfg.markets).filter((m) => !stars || D.isOffenseMarket(S.league, m.key));
  const playHead = SHOW_STAKES ? ['Stake', 'Suggested stake in units, where 1 unit is 1% of bankroll.'] : ['Price Check', 'His estimated chance on the better-priced side next to the chance that price needs to break even. Shown only where the sportsbook posts both sides. A check on the price, not a recommendation.'];
  const sideSeg = [['all', 'All', rows.length && b.side === 'all' ? '' : ''], ['over', 'Overs', nOver], ['under', 'Unders', nUnder]];
  app.innerHTML = `${stateBanner()}
  <h1>${LEAGUES[S.league].name} Props Board</h1>
  <p class="sub">How often each player has cleared his line, and what could change that today. <b class="over">Green</b> means the over has been hitting, <b class="under">red</b> the under. Tap a player for the full picture.${b.source === 'book' ? '' : b.source === 'app' ? '' : ' Lines marked Ref are built from his own average, not posted by a sportsbook.'}</p>
  ${freeBar()}
  ${slotBar()}
  ${free ? `<a class="lockline" href="#/pricing">${LOCK}<b>Strongest Cases</b><span>The props with the most reasons pointing one way, from every game on the slate.</span><span class="go">Premium</span></a>` : ''}
  ${top.rows.length ? `<div class="topplays"><div class="tp-head"><h2>Strongest Cases</h2><span class="muted small">Most reasons pointing one way${stars ? ', among popular players' : ', from every player'}</span></div><div class="tp-row">${top.rows.map((r) => { const side = r.why.verdict; const reason = r.why.list.filter((x) => x.dir === (side === 'over' ? 1 : -1) && x.weight > 0).sort((x, y) => y.weight - x.weight)[0]; return `<a class="tp ${side[0]}" href="${rowHref(r)}"><div class="tp-top"><img class="tp-face" src="${shotUrl(r.player)}" alt="" loading="lazy" onerror="this.remove()"><div class="tp-id"><b>${esc(r.player.n)}</b><div class="small muted">${esc(r.player.t)}${r.opp ? ` ${ha(r.isHome, r.opp)}` : ''}</div></div></div><div class="tp-pick"><span class="tag ${side[0]}">${side}</span> <b>${r.line}</b> ${mlabel(r.market)}</div>${spark(r.player, r.marketKey, r.line, 10, 150, 30)}<div class="small muted tp-why">${reason ? esc(gist(reason, side)) : ''}</div></a>`; }).join('')}</div></div>` : ''}
  <div class="controls">
    ${popSeg()}
    <div class="seg fill" id="src"><button data-v="book" class="${b.source === 'book' ? 'on' : ''}" data-tip="Lines posted by the sportsbook">Sportsbook</button>${appName ? `<button data-v="app" class="${b.source === 'app' ? 'on' : ''}" data-tip="Hit rates, charts and leans measured against ${esc(appName)}'s own lines. Change the app on the Pick'em Edge page.">${appBadge(appName)}${esc(appShort(appName))}</button>` : ''}<button data-v="ref" class="${b.source === 'ref' ? 'on' : ''}" data-tip="Every player with games this season, on a reference line built from his own average">All Players</button></div>
    <select id="mkt" aria-label="Stat">${b.source !== 'ref' ? '<option value="all">All Stats</option>' : ''}${mk.map((m) => `<option value="${m.key}" ${b.market === m.key ? 'selected' : ''}>${mlabel(m)}</option>`).join('')}</select>
    <select id="gm" aria-label="Game"><option value="all">All Games</option>${slates.length ? `<optgroup label="Kickoff Windows">${slates.map(([d, n]) => `<option value="slate:${d}" ${b.game === `slate:${d}` ? 'selected' : ''}>${esc(when(d))} · ${n} Games</option>`).join('')}</optgroup><optgroup label="Single Games">` : ''}${games.map((g) => `<option value="${g.id}" ${b.game === g.id ? 'selected' : ''}>${g.away} @ ${g.home} · ${esc(when(g.date))}</option>`).join('')}${slates.length ? '</optgroup>' : ''}</select>
    <div class="seg fill" id="side">${sideSeg.map(([v, l, n]) => `<button data-v="${v}" class="${b.side === v ? `on${v === 'over' ? ' o' : v === 'under' ? ' u' : ''}` : ''}">${l}${n === '' ? '' : `<span class="n">${n}</span>`}</button>`).join('')}</div>
    <input type="text" id="bq" placeholder="Filter by Player or Team" value="${esc(b.q)}" aria-label="Filter by player or team">
  </div>
  <div class="controls">
    <select id="ming" aria-label="Games played" data-tip="Hide players with too few games this season for the record to mean much">${[[0, 'Any Games Played'], [5, '5+ Games'], [8, '8+ Games'], [10, '10+ Games'], [12, '12+ Games']].map(([v, l]) => `<option value="${v}" ${b.minG === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <span class="chip ${b.strong ? 'on' : ''}" id="strong" data-tip="Only props he has gone over at least 65% of the time, or at most 35% of the time, this season">Strong Records</span>
    <span class="chip ${b.healthy ? 'on' : ''}" id="healthy" data-tip="Hide players on the injury report">Hide Injured</span>
    <span class="count">${b.side === 'all' ? `${plural(rows.length, 'prop')}: ${plural(nOver, 'over')}, ${nNone} no lean, ${plural(nUnder, 'under')}.${hiddenInactive ? ` <span data-tip="Players on injured reserve, ruled out, suspended or off the active roster are left off this list. Type a name in the filter or the search box to see one.">Inactive players hidden.</span>` : ''}${nUnder && nOver + nNone > 8 && !phone ? ' <a href="#" id="jumpu" class="link">Jump to Unders</a>' : ''}` : plural(rows.length, 'prop')}</span>
  </div>
  ${old ? `<div class="banner"><b>Old lines, confirm in the app.</b> ${esc(appName)} lines were last pulled ${ago(S.live.lines.oddsApi?.updatedAt)}.</div>` : ''}
  ${rows.length && phone ? `<div class="controls"><label>Sort <select id="msort">${[['pop', 'Most Popular'], ['why', 'Strongest Reasons'], ['l10', 'Last 10 Hit Rate'], ['season', 'Season Hit Rate'], ['edge', 'Record Edge']].map(([k, l]) => `<option value="${k}" ${b.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div><div class="pcards">${rows.slice(0, Math.min(b.limit, 120)).map(boardCard(priced)).join('')}</div>${rows.length > 120 ? `<p class="note">Showing the first 120 of ${rows.length}. Pick a game or a stat to narrow it down.</p>` : ''}` : rows.length ? `<div class="table-wrap"><table><thead><tr>
    ${th('player', 'Player', 'sticky')}<th class="c col-entry" data-tip="Add this pick to your pick'em entry">Entry</th>${th('pop', 'Rank', 'c', 'Popularity rank among offensive players. No public source publishes betting volume, so this ranks players by recent offensive production.')}<th>Stat</th>${th('line', 'Line')}${priced ? `<th class="n detail" data-tip="Sportsbook price for the over and the under">Over / Under</th>${th('implied', 'Market', 'n detail', "The sportsbook's own chance of the over once its margin is removed")}` : ''}
    <th class="c" data-tip="His last ${sparkN} games, oldest to newest, against this line. Hover a bar for that game.">Last ${sparkN}</th>${th('l5', 'L5', 'c detail')}<th class="c simple-only" data-tip="Pick the stretch of games this column counts"><select id="winsel" class="thsel" aria-label="Time frame">${WINS.filter(([k]) => k !== 'l20' || showL20).map(([k, l]) => `<option value="${k}" ${win === k ? 'selected' : ''}>${l}</option>`).join('')}</select></th>${th('l10', 'L10', 'c detail')}${showL20 ? th('l20', 'L20', 'c detail') : ''}${th('season', 'Season', 'c')}${th('vs', 'vs Opp', 'c detail', 'Games against this opponent this season')}${th('split', 'H/A', 'c detail', 'Only home games if he is home next, only away games if away')}
    ${th('avg', 'L10 Avg', 'n detail', 'Last-10 average and how far it is from the line')}${th('streak', 'Streak', 'c detail')}${th('dvp', 'Opp Rank', 'c detail', 'How much the opponent allows to this position in this stat. Green is generous, red is stingy.')}
    ${th('why', 'Reasons', 'c', 'How many separate reasons point to the over (green) and the under (red): form, role, teammates out, matchup, blowout risk, rest, weather, price. Hover a row for the top ones.')}
    <th class="simple-only">Main Reason</th>
    ${priced ? th('play', playHead[0], 'c detail', playHead[1]) : ''}
    ${th('edge', 'Record Edge', 'n detail', priced ? 'From his season record alone: the hit rate pulled toward the market chance, minus the market chance. The lean weighs every reason, so the two can differ.' : 'From his season record alone: the hit rate pulled toward 50%, minus 50%. No price is posted, so this is not an expected value.')}
  </tr></thead><tbody>${rows.slice(0, b.limit).map(boardRow(priced, showL20, win, sparkN)).join('')}</tbody></table></div>${rows.length > b.limit ? `<p class="note"><a href="#" id="more" class="link">Show All ${rows.length}</a></p>` : ''}`
    : free && baseEmpty && lockedIds().size && b.source !== 'ref' ? lockPanel(`Lines for ${plural(lockedIds().size, 'Game')} Are Locked`, `${A.freeGames(S.live).length ? 'The free game has no open lines right now: it has started, or its lines are not posted yet.' : 'There is no free game on the slate right now.'} Premium has the lines, leans and reasons for every game. All Players still shows everyone outside the locked games on a reference line.`)
    : b.source === 'book' && !D.bookRows(S.h, S.live).length ? empty('No Sportsbook Lines Right Now', S.h.state === 'in-season' ? 'Lines appear here when the sportsbook posts them, usually the day before a game. All Players shows everyone on a reference line in the meantime.' : `The season is over. All Players shows the finished ${esc(S.h.season)} season on reference lines.`)
    : empty('No Props Match', 'Loosen a filter above, or switch to Everyone.')}
  ${rows.length ? sourceLine(b.source === 'app' ? ['stats', 'apps', 'inj'] : b.source === 'book' ? ['stats', 'book', 'inj'] : ['stats', 'inj']) : ''}`;
  $('#src').onclick = (e) => { const v = e.target.closest('button')?.dataset.v; if (v) { b.source = v; b.market = v !== 'ref' ? 'all' : cfg.markets[0].key; b.limit = 250; viewBoard(); } };
  bindPop(viewBoard);
  $('#side').onclick = (e) => { const v = e.target.closest('button')?.dataset.v; if (v) { b.side = v; viewBoard(); } };
  $('#mkt').onchange = (e) => { b.market = e.target.value; viewBoard(); };
  $('#gm').onchange = (e) => { b.game = e.target.value; viewBoard(); };
  $('#ming').onchange = (e) => { b.minG = Number(e.target.value); viewBoard(); };
  $('#strong').onclick = () => { b.strong = !b.strong; viewBoard(); };
  $('#healthy').onclick = () => { b.healthy = !b.healthy; viewBoard(); };
  app.querySelectorAll('button.add').forEach((el) => { el.onclick = (e) => { e.stopPropagation(); toggleLeg(viewBoard.rows[Number(el.dataset.add)]); syncAddButtons(); }; });
  $('#bq').oninput = (e) => { b.q = e.target.value; clearTimeout(viewBoard.t); viewBoard.t = setTimeout(() => { viewBoard(); const i = $('#bq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 250); };
  if ($('#jumpu')) $('#jumpu').onclick = (e) => { e.preventDefault(); const i = rows.findIndex((r) => r.lean === 'under'); if (i >= b.limit) { b.limit = 5000; viewBoard(); } app.querySelectorAll('tbody tr')[i]?.scrollIntoView({ behavior: 'smooth', block: 'center' }); };
  if ($('#more')) $('#more').onclick = (e) => { e.preventDefault(); b.limit = 5000; viewBoard(); };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { const k = el.dataset.sort; if (b.sort === k) b.dir *= -1; else { b.sort = k; b.dir = k === 'player' ? 1 : -1; } viewBoard(); }; });
  app.querySelectorAll('tr.click, .pcard').forEach((tr) => { tr.onclick = () => { location.hash = tr.dataset.href; }; });
  if ($('#winsel')) { $('#winsel').onclick = (e) => e.stopPropagation(); $('#winsel').onchange = (e) => { b.win = e.target.value; store.set('win', b.win); b.sort = b.win; b.dir = -1; viewBoard(); }; }
  if ($('#msort')) $('#msort').onchange = (e) => { b.sort = e.target.value; b.dir = -1; viewBoard(); };
}
PHONE.addEventListener('change', () => { if (S.league) S.render?.(); });
// Phones get one card per prop instead of a wide table.
const boardCard = (priced) => (r, i) => {
  const p = r.player, a = addState(r), bk = r.lineRec?.books[0];
  const cell = (label, st) => `<div><label>${label}</label>${hrCell(st)}</div>`;
  return `<div class="pcard ${r.lean === 'over' ? 'o' : r.lean === 'under' ? 'u' : ''}" data-href="${rowHref(r)}">
  <div class="pc-top"><div class="who">${face(p)}<b>${esc(p.n)}${injTag(r.injury)}${rsTag(p)}${lowTag(r)}</b><span>${whoLine(r, false)}</span></div><button class="add ${a.on ? 'on' : ''}" data-add="${i}" aria-label="${a.on ? 'Remove from entry' : 'Add to entry'}">${a.text}</button></div>
  <div class="pc-pick">${leanTag(r)} <b>${r.line}</b> ${mlabel(r.market)}${r.reference ? ' <span class="tag ref">Ref</span>' : ''}${r.app ? ` <span class="small muted">${r.bookLine === null ? '' : r.bookLine === r.line ? 'Same as book' : `Book ${r.bookLine}`}</span>` : ''}${priced && bk && bk.o !== null ? ` <span class="price small">${odds(bk.o)} / ${odds(bk.u)}</span>` : ''}</div>
  ${spark(p, r.marketKey, r.line, 10, 300, 34)}
  <div class="pc-rates">${cell('L5', r.l5)}${cell('L10', r.l10)}${cell('Season', r.season)}${cell(r.isHome === null ? 'vs Opp' : r.isHome ? 'Home' : 'Away', r.isHome === null ? r.vsOpp : r.split)}</div>
  <div class="small muted pc-why">${proCon(r.why)} ${esc(shortWhy(r))}</div></div>`;
};
/** First sentence of a text, for people who want the short version. */
const first = (t) => {
  const s = String(t || ''), re = /[.!?](?=\s|$)/g;
  // "Jr.", "St." and initials such as "T.J." do not end a sentence.
  for (let m; (m = re.exec(s));) { if (m[0] === '.' && /(?:^|[\s.(])(?:[A-Z]|Jr|Sr|St|vs)$/.test(s.slice(0, m.index))) continue; return s.slice(0, m.index + 1); }
  return s;
};
/** One-sentence version of a reason. Two reasons open with a set-up sentence, so the point is in the next one. */
function gist(x, side) {
  const t = forSide(x.text, side), a = first(t), b = first(t.slice(a.length).trim());
  return x.key === 'qb' && b ? b : x.key === 'blowout' && b ? `${a} ${b}` : a;
}
/** The single strongest reason behind a row's lean, in one sentence. When a lean was held back, say why. */
function shortWhy(r) {
  if (r.lean === 'none' && r.why.held) return sentence(r.why.held);
  const dir = r.lean === 'over' ? 1 : r.lean === 'under' ? -1 : 0;
  const x = r.why.list.filter((y) => y.weight > 0 && (dir ? y.dir === dir : y.dir)).sort((a, b) => b.weight - a.weight)[0];
  return x ? gist(x, r.lean) : 'Nothing points clearly either way.';
}
const boardRow = (priced, showL20, win, sparkN) => (r, i) => {
  const p = r.player, b = r.lineRec?.books[0], mv = r.move;
  const moved = mv ? `<div class="move" data-tip="${esc(`Opened at ${mv.open}, now ${r.line}. ${mv.sharp ? 'A move of 10% or more usually follows news about his role or a teammate, so his earlier games may not describe today.' : 'The hit rates are already measured against the new number.'}`)}">${mv.up ? 'Up' : 'Down'} from ${mv.open}${mv.sharp ? ' <span class="tag w">Big Move</span>' : ''}</div>` : '';
  const a = addState(r), diff = r.l10.avg - r.line;
  const tips = r.why.list.filter((x) => x.dir && x.weight > 0).slice(0, 3).map((x) => `${x.dir > 0 ? 'Over' : 'Under'}: ${x.label}. ${first(plain(x.text))}`).join(' ');
  return `<tr class="click" data-href="${rowHref(r)}">
  <td class="sticky"><div class="who">${face(p)}<b>${esc(p.n)}${injTag(r.injury)}${rsTag(p)}${roleTag(p)}${lowTag(r)}${r.newQB ? ` <span class="tag w" data-tip="${esc(`${r.newQB} is the likely quarterback and has not been ${p.t}'s main passer in any of this player's games. None of these hit rates were with him.`)}">New QB</span>` : ''}</b><span>${whoLine(r)}</span></div></td>
  <td class="c col-entry"><button class="add ${a.on ? 'on' : ''}" data-add="${i}" data-tip="${esc(a.tip)}" aria-label="${a.on ? 'Remove from entry' : 'Add to entry'}">${a.text}</button></td>
  <td class="c">${r.star ? `<span class="${r.star <= 25 ? 'star' : 'faint'}">${r.star}</span>` : '<span class="faint">–</span>'}</td>
  <td>${mlabel(r.market)} ${leanTag(r)}</td>
  <td class="n"><b>${r.line}</b>${r.reference ? ' <span class="tag ref" data-tip="Reference line built from his own average. No sportsbook line is posted.">Ref</span>' : ''}${r.app ? `<div class="move" data-tip="${esc(r.app)} line. Sportsbook line: ${r.bookLine ?? 'none posted'}.">${r.bookLine === null ? 'No book line' : r.bookLine === r.line ? 'Same as book' : `Book ${r.bookLine}`}</div>` : moved}</td>
  ${priced ? `<td class="n price detail">${b && b.o !== null ? `${odds(b.o)} / ${odds(b.u)}` : '–'}</td><td class="n detail">${r.mkt ? pct(r.mkt.over) : '–'}</td>` : ''}
  <td class="c">${spark(r.player, r.marketKey, r.line, sparkN)}</td><td class="c detail">${winCell(r.l5, r, 5)}</td><td class="c simple-only">${{ l5: () => winCell(r.l5, r, 5), l10: () => winCell(r.l10, r, 10), l20: () => winCell(r.l20, r, 20), season: () => hrCell(r.season), vs: () => hrCell(r.vsOpp), split: () => hrCell(r.split) }[win]()}</td><td class="c detail">${winCell(r.l10, r, 10)}</td>${showL20 ? `<td class="c detail">${winCell(r.l20, r, 20)}</td>` : ''}<td class="c">${hrCell(r.season)}</td><td class="c detail">${hrCell(r.vsOpp)}</td><td class="c detail">${hrCell(r.split)}</td>
  <td class="n detail">${f1(r.l10.avg)} <span class="${diff >= 0 ? 'over' : 'under'} small">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}</span></td>
  <td class="c detail">${r.streak.length >= 2 ? `<span class="${r.streak.side}">${r.streak.side === 'over' ? 'O' : 'U'}${r.streak.length}</span>` : '<span class="faint">–</span>'}</td>
  <td class="c detail">${rankCell(r.dvp, r.dvpTeams)}</td>
  <td class="c" data-tip="${esc(tips || 'No reason points clearly either way.')}">${proCon(r.why)}</td>
  <td class="simple-only small muted why-short">${esc(shortWhy(r))}</td>
  ${priced ? `<td class="c detail">${playCell(r)}</td>` : ''}
  <td class="n detail"><b class="${r.edge >= 0 ? 'over' : 'under'}">${signed(r.edge)}</b></td></tr>`;
};
/** What the add button of a board row shows, given the current entry. */
function addState(r) {
  const leg = currentEntry().legs.find((l) => l.playerId === r.player.id), on = Boolean(leg && leg.marketKey === r.marketKey && leg.line === r.line);
  return { on, text: on ? (leg.side === 'over' ? 'Over' : 'Under') : '+', tip: on ? `In your entry as the ${leg.side}. Click to remove.` : `Add to your entry as ${defaultSide(r)} ${r.line}. You can flip the side in the tray.${leg ? ` Replaces his ${leg.market} pick.` : ''}` };
}
function syncAddButtons() {
  app.querySelectorAll('button.add').forEach((el) => { const r = viewBoard.rows?.[Number(el.dataset.add)]; if (!r) return; const a = addState(r); el.className = `add ${a.on ? 'on' : ''}`; el.textContent = a.text; el.dataset.tip = a.tip; });
}
const money = (v) => `$${Math.abs(v).toFixed(v >= 100 ? 0 : 2)}`;
/** Neutral price check: estimated chance against what the posted price needs. Only where both sides are priced. */
const priceCheck = (b) => `Estimated chance ${pct(b.prob)} · Needed ${pct(b.breakEven, 1)} at ${odds(b.price)}`;
function playCell(r) {
  const b = r.bet;
  if (!b || !r.mkt) return '<span class="faint">–</span>';
  if (SHOW_STAKES && b.units) return `<span class="play" data-tip="${esc(`${T(b.side)} at ${odds(b.price)} (${b.book}). ${priceCheck(b)}.`)}"><span class="tag o">${b.units}u ${b.side}</span><span class="price">${odds(b.price)}</span></span>`;
  return `<span class="play" data-tip="${esc(`${T(b.side)} at ${odds(b.price)} (${b.book}). His estimated chance is ${pct(b.prob, 1)}: the season record pulled toward the market. That price needs ${pct(b.breakEven, 1)} to break even. A check on the price, not a recommendation.`)}"><span><b>${pct(b.prob)}</b> <span class="muted">vs ${pct(b.breakEven, 1)}</span></span><span class="price">${b.side === 'over' ? 'Over' : 'Under'} ${odds(b.price)}</span></span>`;
}

const popSeg = () => `<div class="seg fill" id="pop" data-tip="Popular shows the league's top offensive players and offensive stats only, ranked by production. No public source publishes betting volume."><button data-v="stars" class="${S.pop === 'stars' ? 'on' : ''}">Popular</button><button data-v="all" class="${S.pop === 'all' ? 'on' : ''}">Everyone</button></div>`;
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
  else { const res = addLeg(e.legs, legOf(r, side || defaultSide(r))); e.legs = res.legs; trayMsg = res.error ? sentence(res.error) : res.replaced ? `Replaced the earlier ${r.player.n} pick. One pick per player.` : ''; if (res.error) entryState().open = true; }
  saveEntries(); renderTray();
}
function entryDoc() {
  const e = entryState(), legs = e.list.flatMap((x) => x.legs), start = legs.map((l) => l.start).filter(Boolean).sort()[0];
  return exportEntries(e.list, { slate: `${LEAGUES[S.league].name}${start ? ` ${new Date(start).toLocaleDateString('en-CA')} · first game ${when(start)}` : ''}`, source: `${(S.live?.lines?.sources || []).join(' + ') || 'Reference'} lines via Speedy Sports Props`, note: "Built in the Speedy Sports Props entry tray. Nothing was placed. Hit rates are games over the line / games played. Real pick'em lines may differ." });
}
function renderTray() {
  let el = $('#tray');
  if (!el) { el = document.createElement('div'); el.id = 'tray'; el.className = 'tray'; document.body.appendChild(el); el.addEventListener('click', trayClick); }
  if (!S.league || !S.h || isFree()) { el.hidden = true; document.body.classList.remove('has-tray'); return; } // My Entries is part of Premium
  const st = entryState(), e = currentEntry(), total = st.list.reduce((n, x) => n + x.legs.length, 0);
  el.hidden = false; document.body.classList.add('has-tray'); el.classList.toggle('open', Boolean(st.open));
  const problems = entryProblems(e.legs).map(sentence), notes = correlationNotes(e.legs), now = Date.now();
  const tabs = st.list.map((x, i) => `<button data-entry="${i}" class="${i === st.cur ? 'on' : ''}"><span class="wide">Entry&nbsp;</span>${esc(x.name)}<span class="n">${x.legs.length}/${ENTRY_SIZE}</span></button>`).join('');
  const bar = (hint) => `<div class="tray-bar" data-act="toggle">${S.view === 'player' ? '<button class="tray-back" data-act="back" aria-label="Back to the list">Back</button>' : ''}<b>My Entries</b><div class="seg">${tabs}</div>${hint ? `<span class="small muted">${hint}</span>` : ''}<span class="tray-open">${st.open ? 'Close' : 'Open'}</span></div>`;
  if (!st.open) { el.innerHTML = bar(e.legs.length ? (problems.length ? esc(problems[0]) : `Entry ${esc(e.name)} is ready`) : 'Press + on any prop to start an entry'); return; }
  el.innerHTML = `${bar('')}
  <div class="tray-body">
    ${trayMsg ? `<div class="tray-msg">${esc(trayMsg)}</div>` : ''}
    ${e.legs.length ? `<table class="plain"><tbody>${e.legs.map((l, i) => `<tr><td class="faint t-n">${i + 1}</td><td class="t-who"><a href="#/${S.league}/player/${esc(l.group)}/${esc(l.playerId)}/${esc(l.marketKey)}/${l.line}"><b>${esc(l.player)}</b></a> <span class="muted small">${esc(l.team)}${l.opp ? ` ${l.home === false ? '@' : 'vs'} ${esc(l.opp)}` : ''}${l.start ? ` · ${esc(when(l.start))}` : ''}${l.start && Date.parse(l.start) <= now ? ' · <b class="warn">Already started</b>' : ''}</span></td><td class="t-pick"><b>${l.line}</b> ${esc(T(l.market))}${l.reference ? ' <span class="tag ref">Ref</span>' : ''}</td><td class="small muted t-rec">Season ${esc(l.seasonHit)} · L5 ${esc(l.l5Hit.replace(' over', ''))}</td><td class="c t-side"><div class="seg"><button data-side="over" data-i="${i}" class="${l.side === 'over' ? 'on o' : ''}">Over</button><button data-side="under" data-i="${i}" class="${l.side === 'under' ? 'on u' : ''}">Under</button></div>${l.lean && l.lean !== 'none' && l.lean !== l.side ? '<div class="small warn" data-tip="The board leans the other way on this prop">Against the lean</div>' : ''}</td><td class="c t-x"><button class="x" data-rm="${i}" aria-label="Remove ${esc(l.player)}">×</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No picks yet. Press + next to a prop on the board, or Add to Entry on a player page.</p>'}
    ${e.legs.length ? (problems.length ? problems.map((x) => `<div class="tray-msg">${esc(x)}</div>`).join('') : `<div class="tray-ok">Ready: ${ENTRY_SIZE} different players from ${new Set(e.legs.map((l) => l.team)).size} teams.</div>`) : ''}
    ${notes.length ? `<div class="small tray-note"><b>Linked picks.</b> Pick'em payouts assume every pick is independent.</div>${notes.map((x) => `<div class="small tray-note ${x.kind === 'against' ? 'against' : ''}">${esc(sentence(x.text))}</div>`).join('')}` : ''}
    <div class="controls tray-actions"><button class="btn" data-act="md" ${total ? '' : 'disabled'}>Copy as Text</button><button class="btn" data-act="json" ${total ? '' : 'disabled'}>Copy as JSON</button><button class="btn" data-act="dl" ${total ? '' : 'disabled'}>Download JSON</button><button class="btn" data-act="clear" ${e.legs.length ? '' : 'disabled'}>Clear Entry ${esc(e.name)}</button><span class="small muted" id="trayDone" role="status"></span></div>
    <p class="note">Exports include every entry with picks. Entries are saved in this browser only. Nothing is placed for you.</p>
  </div>`;
}
function trayClick(ev) {
  const t = ev.target.closest('button,[data-act]'); if (!t) return;
  const st = entryState(), e = currentEntry();
  const done = (msg) => { const d = $('#trayDone'); if (d) d.textContent = msg; };
  if (t.dataset.act === 'back') { ev.stopPropagation(); goBack(); return; }
  if (t.dataset.entry !== undefined) { st.cur = Number(t.dataset.entry); st.open = true; trayMsg = ''; ev.stopPropagation(); }
  else if (t.dataset.side) { e.legs[Number(t.dataset.i)].side = t.dataset.side; }
  else if (t.dataset.rm !== undefined) { e.legs.splice(Number(t.dataset.rm), 1); trayMsg = ''; }
  else if (t.dataset.act === 'toggle') { st.open = !st.open; }
  else if (t.dataset.act === 'clear') { e.legs = []; trayMsg = ''; }
  else if (t.dataset.act === 'json' || t.dataset.act === 'md') {
    const doc = entryDoc(), text = t.dataset.act === 'json' ? JSON.stringify(doc, null, 2) : entriesMarkdown(doc);
    (navigator.clipboard?.writeText(text) || Promise.reject()).then(() => done('Copied.'), () => { const w = window.open('', '_blank'); if (w) { w.document.title = 'Speedy Sports Props Entries'; w.document.body.innerHTML = `<pre>${esc(text)}</pre>`; done('Opened in a new tab.'); } else done('The browser blocked the copy. Use Download JSON.'); });
    return;
  } else if (t.dataset.act === 'dl') {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(entryDoc(), null, 2)], { type: 'application/json' })); a.download = `speedy-sports-props-${S.league}-entries.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); done('Downloaded.');
    return;
  } else return;
  saveEntries(); renderTray();
  // Keep the add buttons on the page in step with the tray.
  if (S.view === 'props') syncAddButtons(); else if (S.view === 'player') viewPlayer.again?.();
}

// ---------- pick'em edge ----------
// A gap between the app's line and the sportsbook's line is shown as a fact, never turned into a pick.
// A pick comes only from the player's own lean measured at the app's line, or from the sportsbook's
// no-vig chance when the sportsbook prices that identical line on both sides.
const overNeeds = (line) => Math.floor(line) + 1, underNeeds = (line) => Math.ceil(line) - 1;
function gapFacts(theirs, book, appName) {
  if (theirs === null || book === null) return { head: '<span class="faint">–</span>', notes: [] };
  const gap = Number((theirs - book).toFixed(1)), notes = [];
  if (gap && overNeeds(theirs) === overNeeds(book)) notes.push(`Same number needed to win the over (${overNeeds(book)})`);
  if (gap && underNeeds(theirs) === underNeeds(book)) notes.push(`Same number needed to win the under (${underNeeds(book)})`);
  if (Number.isInteger(theirs)) notes.push(`Exactly ${theirs} is a tie in ${appName}`);
  if (Number.isInteger(book) && book !== theirs) notes.push(`Exactly ${book} is a tie at the book`);
  return { head: gap ? `<b>${Math.abs(gap)} ${gap < 0 ? 'lower' : 'higher'}</b><div class="move">Over is ${gap < 0 ? 'easier' : 'harder'} than at the book</div>` : '<span class="muted">Same line</span>', notes };
}
/** Wins, losses and ties at a line for one side: "7-5-1". */
const wlt = (st, side) => `${side === 'under' ? st.misses : st.hits}-${side === 'under' ? st.hits : st.misses}-${st.pushes || 0}`;
function viewPickem() {
  if (isFree()) { lockScreen(`${LEAGUES[S.league].name} Pick'em Edge`, "Your pick'em app's line next to the sportsbook's line, with the player's own record at the app's line.", ['Lines from PrizePicks, Underdog, DraftKings Pick6 and ParlayPlay, or type your own.', 'A pick only when his record and the reasons back a side at that line.', 'My Entries: build up to three six-pick entries, check them for linked picks, then copy or download them.']); return; }
  const apps = D.dfsApps(S.live);
  const app0 = apps.includes(S.app) ? S.app : S.app === 'manual' || !apps.length ? 'manual' : apps[0];
  const manual = app0 === 'manual', appName = manual ? 'your app' : app0;
  const play = PLAYS.find((x) => x.key === S.play) || PLAYS[0], be = breakEven(play);
  const old = !manual && appsOld(), api = S.live.lines?.oddsApi;
  const rows = (manual ? D.bookRows(S.h, S.live) : D.appRows(S.h, S.live, app0)).filter((r) => !D.isInactive(r)).filter((r) => S.pop !== 'stars' || D.isStarRow(S.h, r)).filter((r) => inSlot(r.game)).map((r0) => {
    const k = `${S.league}|${r0.player.id}|${r0.marketKey}`, gid = r0.game?.id || '';
    const typed = S.theirs[k]?.gid === gid ? S.theirs[k].line : null;
    const book = manual ? r0.line : r0.bookLine, appLine = manual ? null : r0.line, theirs = typed ?? appLine;
    let r = r0;
    if (theirs !== null && theirs !== r0.line) {
      // Re-measure everything at the line that was typed. The sportsbook price only carries over when it is for that same line.
      const rec = D.playerLines(S.live, r0.player, r0.marketKey).find((l) => l.main && l.line === theirs) || null;
      r = D.buildRow(S.h, S.live, r0.player, r0.marketKey, theirs, rec, r0.game) || r0;
    }
    const mkt = theirs !== null && theirs === book ? r.mkt : null;
    const lean = theirs === null ? 'none' : r.why.verdict;
    const fairSide = mkt ? (mkt.over >= 0.5 ? 'over' : 'under') : null, fairP = mkt ? Math.max(mkt.over, 1 - mkt.over) : null;
    // The lean first. Without one, the sportsbook's fair chance counts only when it clears the entry's break-even.
    const side = lean !== 'none' ? lean : fairP !== null && fairP >= be ? fairSide : null;
    const p = side && mkt ? (side === 'over' ? mkt.over : 1 - mkt.over) : null;
    const season = theirs === null ? null : D.summarize(D.relevantGames(S.h, r.player, r.marketKey), theirs);
    const others = manual ? [] : D.appLinesFor(S.live, r.player, r.marketKey, book).filter((a) => a.app !== app0);
    return { r, k, gid, typed, appLine, theirs, book, side, from: lean !== 'none' ? 'lean' : side ? 'price' : null, p, edge: p === null ? null : p - be, season, others, score: lean !== 'none' ? 10 + Math.abs(r.why.score) : side ? fairP : 0 };
  }).sort((a, b) => ({ over: 0, under: 2 }[a.side] ?? 1) - ({ over: 0, under: 2 }[b.side] ?? 1) || b.score - a.score || (a.r.star ?? 999) - (b.r.star ?? 999));
  const differ = rows.filter((x) => x.theirs !== null && x.book !== null && x.theirs !== x.book).length, picks = rows.filter((x) => x.side).length;
  const priced = rows.some((x) => x.p !== null);
  const payNote = priced ? `<p class="note">Payouts assumed for break-even (${esc(PLAYS.asOf)}): ${PLAYS.map((x) => `${esc(x.label)} ${esc(x.pays)}`).join('; ')}. Check the current payouts in your app. Apps change them and can lower them for popular picks.</p>` : '';
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} Pick'em Edge</h1>
  <p class="sub">${manual ? 'Type the line your app shows and see how the player has done against it.' : `The ${esc(app0)} line next to the sportsbook line, with the player's own record at the app's line.`} A different line is only a fact. A pick shows up when his record and the reasons back a side at that line.</p>
  ${slotBar()}
  <div class="controls">
    ${popSeg()}
    <label>App <select id="papp">${apps.map((a) => `<option value="${esc(a)}" ${app0 === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}<option value="manual" ${manual ? 'selected' : ''}>Type My Own Lines</option></select></label>
    ${priced ? `<label data-tip="How often each pick has to win for that entry to break even. Worked out from the payout table below.">Break-Even <select id="be">${PLAYS.map((x) => `<option value="${x.key}" ${x.key === play.key ? 'selected' : ''}>${x.label} · ${pct(breakEven(x), 1)}</option>`).join('')}</select></label>` : ''}
    <span class="count">${manual ? plural(rows.length, 'prop') : `${plural(rows.length, 'line')}: ${differ} differ from the book, ${plural(picks, 'pick')}.`}</span>
  </div>
  ${old ? `<div class="banner"><b>Old lines, confirm in the app.</b> ${esc(app0)} lines were last pulled ${ago(api?.updatedAt)}${api?.updatedAt ? ` (${esc(clock(api.updatedAt))})` : ''}. ${api?.note ? esc(sentence(api.note)) : ''}</div>` : !manual ? `<p class="note above">${esc(app0)} lines pulled ${ago(api?.updatedAt)}${api?.updatedAt ? ` (${esc(clock(api.updatedAt))})` : ''}. Lines move during the day, so confirm in the app before you enter. ${api?.note ? esc(sentence(api.note)) : ''}</p>` : ''}
  ${rows.length && PHONE.matches ? `<div class="pcards">${rows.slice(0, 150).map(pickCard(app0, manual, appName, old, be)).join('')}</div>${payNote}${sourceLine(manual ? ['stats', 'book'] : ['stats', 'book', 'apps'])}` : rows.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Player</th><th>Stat</th><th class="c" data-tip="The line the app shows. Filled in when the app's lines are loaded. Type over it if your app shows something else.">${manual ? 'Your Line' : 'App Line'}</th><th class="n" data-tip="The sportsbook's main line for the same game">Book Line</th><th data-tip="How the app's line compares with the sportsbook's. A fact about the two numbers, not a pick.">Gap</th><th class="c" data-tip="From his record and the reasons at the app's line. Where the sportsbook prices this exact line, its fair chance can make a pick too.">Pick</th>${priced ? `<th class="n" data-tip="The sportsbook's chance for that side with its margin removed. Shown only when the sportsbook prices this exact line.">Fair Chance</th><th class="n" data-tip="Fair chance minus the ${pct(be, 1)} each pick needs in a ${esc(play.label)}">vs Break-Even</th>` : ''}<th class="c" data-tip="Wins, losses and ties at this line this season, for the picked side (the over when there is no pick)">Season W-L-T</th><th class="c">Last 10</th><th class="c detail" data-tip="How often he went over this line in his last 10">L10 Over</th>${apps.length > 1 && !manual ? '<th class="detail">Other Apps</th>' : ''}</tr></thead><tbody>
  ${rows.slice(0, 400).map(({ r, k, gid, typed, appLine, theirs, book, side, from, p, edge, season, others }) => { const gf = gapFacts(theirs, book, appName), line = theirs ?? book; return `<tr>
    <td class="sticky"><a href="${playerHref(r.player, r.marketKey, line, typed === null && !manual ? app0 : theirs === book ? 'book' : null)}"><div class="who">${face(r.player)}<b>${esc(r.player.n)}${injTag(r.injury)}${rsTag(r.player)}${roleTag(r.player)}</b><span>${whoLine(r)}</span></div></a></td>
    <td>${mlabel(r.market)}</td>
    <td class="c"><input type="number" step="0.5" inputmode="decimal" class="theirs ${typed !== null ? 'typed' : ''}" data-k="${esc(k)}" data-gid="${esc(gid)}" value="${theirs ?? ''}" placeholder="${appLine ?? 'Line'}" aria-label="${esc(appName)} line for ${esc(r.player.n)}">${old && typed === null ? '<div><span class="tag w" data-tip="This line is from an old pull. Confirm it in the app.">Old Line</span></div>' : ''}</td>
    <td class="n">${book === null ? '<span class="faint" data-tip="The sportsbook has not posted this prop">–</span>' : `<b>${book}</b>`}</td>
    <td class="gapcell">${gf.head}${gf.notes.map((n) => `<div class="move">${esc(n)}</div>`).join('')}</td>
    <td class="c">${side ? `<span class="tag ${side[0]}" data-tip="${from === 'lean' ? esc(`From his record and the reasons at ${theirs}: ${r.why.pro} for the over, ${r.why.con} for the under.`) : `The sportsbook prices this exact line and makes this side ${pct(p, 1)} once its margin is removed.`}">${side}</span>` : `<span class="faint" data-tip="${esc(theirs === null ? 'Type a line to measure him against it.' : r.why.held ? sentence(r.why.held) : 'Nothing at this line backs either side strongly enough. A gap by itself is not a reason.')}">No pick</span>`}</td>
    ${priced ? `<td class="n">${p === null ? '<span class="faint">–</span>' : pct(p, 1)}</td><td class="n">${edge === null ? '<span class="faint">–</span>' : `<b class="${edge > 0 ? 'over' : 'under'}">${signed(edge)}</b>`}</td>` : ''}
    <td class="c">${season && season.n ? `<b>${wlt(season, side)}</b><div class="move">${side === 'under' ? 'Under' : 'Over'} ${theirs}</div>` : '<span class="faint">–</span>'}</td>
    <td class="c">${spark(r.player, r.marketKey, line, 10, 86, 26, typed === null && !manual ? appStyle(app0)[0] : '')}</td><td class="c detail">${hrCell(D.summarize(D.relevantGames(S.h, r.player, r.marketKey).slice(0, 10), line))}</td>
    ${apps.length > 1 && !manual ? `<td class="detail small muted">${others.map((a) => `<span class="nowrap">${appBadge(a.app)}${a.line}</span>`).join('') || '–'}</td>` : ''}</tr>`; }).join('')}
  </tbody></table></div>
  ${payNote}${sourceLine(manual ? ['stats', 'book'] : ['stats', 'book', 'apps'])}` : empty('Nothing to Compare Right Now', manual ? 'Sportsbook lines appear the day before a game. Come back then and type your app\'s line next to any of them.' : `No ${esc(app0)} lines are loaded for upcoming games. They are pulled a few times a day once games are close.`)}`;
  bindPop(viewPickem);
  $('#papp').onchange = (e) => { S.app = e.target.value; store.set('app', S.app); viewPickem(); };
  if ($('#be')) $('#be').onchange = (e) => { S.play = e.target.value; store.set('play', S.play); viewPickem(); };
  app.querySelectorAll('input.theirs').forEach((el) => { el.onchange = () => { const v = el.value === '' ? null : Number(el.value); if (v === null || !Number.isFinite(v) || v < 0) delete S.theirs[el.dataset.k]; else S.theirs[el.dataset.k] = { line: v, gid: el.dataset.gid }; store.set('theirs', S.theirs); viewPickem(); }; });
}

/** Phone version of a pick'em row: one card per prop. */
const pickCard = (app0, manual, appName, old, be) => ({ r, k, gid, typed, appLine, theirs, book, side, p, edge, season }) => {
  const gf = gapFacts(theirs, book, appName), line = theirs ?? book;
  return `<div class="pcard pk ${side ? side[0] : ''}">
  <div class="pc-top"><a class="who" href="${playerHref(r.player, r.marketKey, line, typed === null && !manual ? app0 : theirs === book ? 'book' : null)}">${face(r.player)}<b>${esc(r.player.n)}${injTag(r.injury)}${rsTag(r.player)}</b><span>${whoLine(r, false)}</span></a>${side ? `<span class="tag ${side[0]}">${side}</span>` : '<span class="tag ref">No Pick</span>'}</div>
  <div class="pk-lines"><label>${manual ? 'Your Line' : `${esc(appShort(app0))} Line`}<input type="number" step="0.5" inputmode="decimal" class="theirs ${typed !== null ? 'typed' : ''}" data-k="${esc(k)}" data-gid="${esc(gid)}" value="${theirs ?? ''}" placeholder="${appLine ?? 'Line'}" aria-label="${esc(appName)} line for ${esc(r.player.n)}"></label><div><b>${mlabel(r.market)}</b><div class="small muted">Book ${book ?? 'not posted'}${old && typed === null ? ' · <span class="warn">Old line, confirm in the app</span>' : ''}</div></div></div>
  ${theirs !== null && book !== null ? `<div class="small gapcell">${gf.head}${gf.notes.map((n) => `<div class="move">${esc(n)}</div>`).join('')}</div>` : ''}
  ${spark(r.player, r.marketKey, line, 10, 300, 34, typed === null && !manual ? appStyle(app0)[0] : '')}
  <div class="small muted">${season && season.n ? `Season at ${theirs}: <b class="pk-rec">${wlt(season, side)}</b> ${side === 'under' ? 'under' : 'over'} (wins-losses-ties)` : 'Type a line to see his record at it'}${p !== null ? ` · Fair chance ${pct(p, 1)}, ${signed(edge)} vs break-even` : ''}</div></div>`;
};

// ---------- games ----------
const RATE = { good: 'Nothing Unusual', bad: 'Check Before Betting', mixed: 'Mixed' };
function viewGames() {
  // Upcoming and live games first, finished games last.
  const games = S.live.slate.filter(inSlot).sort((x, y) => (x.state === 'post') - (y.state === 'post') || x.date.localeCompare(y.date));
  const side = (g, t, rec, score, ml) => `<div class="team">${S.h.teams[t]?.logo ? `<img src="${esc(S.h.teams[t].logo)}" alt="" onerror="this.remove()">` : ''}${esc(S.h.teams[t]?.name || t)} <span class="rec">${esc(rec || '')}</span>${g.state !== 'pre' && score !== null ? `<span class="score">${score}</span>` : ml !== null && ml !== undefined ? `<span class="score price">${odds(ml)}</span>` : ''}</div>`;
  const mv = (cur, open, fmt = (x) => x) => (open !== null && open !== undefined && cur !== null && open !== cur ? `<div class="move">Opened ${fmt(open)}</div>` : '');
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} Games &amp; Odds</h1><p class="sub">Each box runs the same checks on a game: injuries to key players, rest, weather and big line moves. <b class="over">Green</b> means nothing unusual turned up. <b class="under">Red</b> means check before betting. They are warning checks, not predictions.</p>${slotBar()}
  ${games.length ? `<div class="grid g2">${games.map((g) => {
    const o = g.odds, dv = o ? devigTwoWay(o.homeML, o.awayML) : null;
    const sp = (x) => (x > 0 ? `+${x}` : `${x}`);
    const rt = g.state === 'pre' ? rateGame(S.h, S.live, g) : null;
    const rate = rt && rt.verdict !== 'none' ? `<div class="rate ${rt.verdict}"><div class="rate-h">${RATE[rt.verdict] || RATE.mixed}</div>${rt.reasons.map((r) => `<div class="rate-r">${tri(r.pts)}<span>${esc(sentence(r.text))}</span></div>`).join('')}</div>` : '';
    return `<div class="panel game ${rt ? `rate-${rt.verdict}` : ''}" data-gid="${g.id}"><div class="when"><span>${g.state === 'in' ? `<span class="live">LIVE</span> ${esc(g.status)}` : g.state === 'post' ? esc(g.status || 'Final') : esc(when(g.date))}${g.typeLabel && g.type !== 2 ? ` · ${esc(g.typeLabel)}` : ''}</span><span>${esc(g.tv || '')}</span></div>
    ${side(g, g.away, g.awayRecord, g.as, o?.awayML)}${side(g, g.home, g.homeRecord, g.hs, o?.homeML)}
    ${o ? `<div class="odds"><div><label>Spread</label><b>${esc(g.home)} ${o.spread === null ? '–' : sp(o.spread)}</b>${mv(o.spread, o.open?.spread, sp)}</div><div><label>Total</label><b>${o.total ?? '–'}</b> <span class="small price detail">${odds(o.overOdds)} / ${odds(o.underOdds)}</span>${mv(o.total, o.open?.total)}</div><div data-tip="The moneyline with the sportsbook's margin removed"><label>Win Chance</label><b>${dv ? `${esc(g.home)} ${pct(dv.a)}` : '–'}</b>${mv(o.homeML, o.open?.homeML, odds)}</div></div>` : ''}
    <div class="small muted">${[g.venue, g.indoor === true ? 'Indoors' : null, g.weather?.text ? `${g.weather.text}${g.weather.temp !== null ? `, ${g.weather.temp}°F` : ''}` : null, g.note].filter(Boolean).map(esc).join(' · ')}</div>
    ${g.probables ? `<div class="small">Probable starters: ${['away', 'home'].map((k) => (g.probables[k] ? `<a class="link" href="#/${S.league}/player/pit/${g.probables[k].id}/pk">${esc(g.probables[k].name)}</a>` : 'TBD')).join(' vs ')}</div>` : ''}
    ${rate}
    ${g.state === 'pre' ? (gameLocked(g) ? `<a class="lockmore small" href="#/pricing">${LOCK}Props for this game are part of Premium</a>` : `<a class="more link" href="#" data-game="${g.id}">View ${esc(g.away)} @ ${esc(g.home)} Props</a>`) : ''}</div>`;
  }).join('')}</div>` : empty('No Games Scheduled', S.live.next ? `The next game is ${esc(S.live.next.matchup)} on ${esc(new Date(S.live.next.date).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }))}. Games and odds show up here a few days before.` : 'Games and odds show up here a few days before they are played.')}`;
  app.querySelectorAll('a.more').forEach((a) => { a.onclick = (e) => { e.preventDefault(); S.board.game = a.dataset.game; S.board.source = 'book'; S.board.market = 'all'; S.board.side = 'all'; location.hash = `#/${S.league}/props`; }; });
}

// ---------- defense vs position ----------
function viewDefense(bucketArg) {
  if (isFree()) { lockScreen(`${LEAGUES[S.league].name} Defense vs Position`, 'What each defense gives up per game to each position, stat by stat, ranked across the league.', ['Every team, every position group, every stat on the board.', 'Green for a generous matchup, red for a tough one.', 'Narrow it to one game or one kickoff window.']); return; }
  const cfg = S.h.cfg, bucket = (typeof bucketArg === 'string' && bucketArg) || viewDefense.bucket?.[S.league] || cfg.dvp.buckets[0];
  (viewDefense.bucket ||= {})[S.league] = bucket;
  let teams = Object.keys(S.h.dvp).filter((t) => S.h.dvp[t].b[bucket]);
  const allTeams = teams;
  const group = S.league === 'mlb' ? (bucket === 'BAT' ? 'bat' : 'pit') : 'all';
  const markets = cfg.markets.filter((m) => m.group === group && m.key !== 'min').filter((m) => { const a = mean(teams.map((t) => S.h.dvp[t].b[bucket][m.key]?.[0]).filter((v) => v !== undefined)); return a !== null && a >= m.min * 0.5; });
  const sortKey = viewDefense.sort || 'team';
  // Each team's next game, so the list can be narrowed to one game or one kickoff window.
  const upcoming = S.live.slate.filter((g) => g.state === 'pre').sort((a, b) => a.date.localeCompare(b.date));
  const nextGame = new Map(); for (const g of [...upcoming].reverse()) { nextGame.set(g.home, g); nextGame.set(g.away, g); }
  const next = new Map([...nextGame].map(([t, g]) => [t, g.home === t ? `vs ${g.away}` : `@ ${g.home}`]));
  if (viewDefense.game && !upcoming.some((g) => g.id === viewDefense.game)) viewDefense.game = null;
  const gameId = viewDefense.game || 'all', slotOn = slotNow() !== 'all';
  if (gameId !== 'all') teams = teams.filter((t) => nextGame.get(t)?.id === gameId);
  else if (slotOn) teams = teams.filter((t) => inSlot(nextGame.get(t)));
  const games = upcoming.filter((g) => inSlot(g));
  const blabel = (k) => T(cfg.dvp.bucketLabels[k]).replace(/^Opposing /, 'vs ');
  teams.sort((a, b) => (sortKey === 'team' ? a.localeCompare(b) : (S.h.dvp[b].b[bucket][sortKey]?.[0] ?? -1) - (S.h.dvp[a].b[bucket][sortKey]?.[0] ?? -1)));
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} Defense vs Position</h1><p class="sub">What each defense gives up per game to ${esc(cfg.dvp.bucketLabels[bucket].toLowerCase())}. <b class="over">Green</b> is a generous matchup, <b class="under">red</b> a tough one. Rank 1 allows the least.</p>
  ${slotBar()}
  <div class="controls"><div class="seg fill" id="bk">${cfg.dvp.buckets.map((k) => `<button data-v="${k}" class="${k === bucket ? 'on' : ''}">${esc(blabel(k))}</button>`).join('')}</div>
    ${upcoming.length ? `<select id="dvg" aria-label="Game"><option value="all">All Games</option>${games.map((g) => `<option value="${esc(g.id)}" ${g.id === gameId ? 'selected' : ''}>${esc(g.away)} @ ${esc(g.home)} · ${esc(when(g.date))}</option>`).join('')}</select>` : ''}
    ${gameId !== 'all' || slotOn ? `<span class="count">${plural(teams.length, 'team')} playing ${gameId !== 'all' ? 'in this game' : 'in this window'}. Ranks are still out of all ${allTeams.length}.</span>` : ''}</div>
  ${teams.length ? `<div class="table-wrap"><table><thead><tr><th class="sticky sort ${sortKey === 'team' ? 'sorted asc' : ''}" data-s="team">Team</th><th data-tip="Next opponent on the schedule">Next</th><th class="n">Games</th>${markets.map((m) => `<th class="n sort ${sortKey === m.key ? 'sorted' : ''}" data-s="${m.key}">${mlabel(m)}</th>`).join('')}</tr></thead><tbody>
  ${teams.map((t) => `<tr><td class="sticky">${logo(t)}<b>${esc(t)}</b></td><td class="muted small">${esc(next.get(t) || '–')}</td><td class="n">${S.h.dvp[t].gp}</td>${markets.map((m) => { const d = S.h.dvp[t].b[bucket][m.key]; return `<td class="n">${d ? `${d[0].toFixed(1)} ${rankCell(d, S.h.dvpTeams)}` : '–'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>` : allTeams.length ? empty('No Teams In This Window', 'No team has its next game in the window or game you picked. Choose All to see every defense.') : empty('No Games Played Yet', 'This fills in once the season has a few games.')}`;
  $('#bk').onclick = (e) => { if (e.target.dataset.v) { viewDefense.sort = 'team'; viewDefense(e.target.dataset.v); } };
  if ($('#dvg')) $('#dvg').onchange = (e) => { viewDefense.game = e.target.value === 'all' ? null : e.target.value; viewDefense(bucket); };
  app.querySelectorAll('th.sort').forEach((el) => { el.onclick = () => { viewDefense.sort = el.dataset.s; viewDefense(bucket); }; });
}

// ---------- track record ----------
async function viewTrack() {
  if (!app.querySelector('.tr-page')) app.innerHTML = SKELETON;
  let track = null;
  try { track = await D.loadTrack(); } catch { /* shown as empty */ }
  if (S.view !== 'track') return;
  renderTrack(app, { track, league: S.league, esc, playerHref, faceFor, showStakes: SHOW_STAKES, title: `${LEAGUES[S.league].name} Track Record`, T });
}

// ---------- injuries ----------
function viewInjuries() {
  const st = D.starRanks(S.h), OFF = { nfl: /^(QB|RB|WR|TE|FB)$/ }[S.league];
  const up = S.live.slate.filter((g) => g.state !== 'post').filter(inSlot).sort((a, b) => a.date.localeCompare(b.date));
  // "By Game" covers the next wave of games: everything within 20 hours of the next start.
  const games = up.filter((g) => Date.parse(g.date) - Date.parse(up[0].date) < 20 * 3600000), later = up.length - games.length;
  const mode = games.length ? viewInjuries.mode ?? 'games' : 'teams';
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
    const name = i.p ? `<a href="${playerHref(i.p, firstMarket(i.p))}"><b>${esc(i.name)}</b></a>` : `<b>${esc(i.name)}</b>`;
    return `<div class="inj s${i.sev}"><div class="inj-top"><span class="inj-who">${face(i.p)}${name} <span class="muted small">${esc(i.pos || '')}</span>${i.rank && i.rank <= D.STAR_COUNT[S.league] ? ` <span class="star" data-tip="Popularity rank among offensive players">${i.rank}</span>` : ''}</span><span class="tag ${i.sev === 0 || i.sev === 3 ? 'u' : 'w'}">${esc(i.status)}</span></div>
    <div class="small muted">${part ? `<b class="inj-part">${esc(part)}</b> · ` : ''}${i.date ? `Updated ${esc(day(i.date))}` : ''}</div>${String(i.note).length > 24 ? `<div class="small inj-note detail">${esc(i.note)}</div>` : ''}</div>`;
  };
  const team = (t) => {
    const l = byTeam.get(t) || [], now = l.filter((i) => i.sev < 3), long = l.filter((i) => i.sev === 3);
    const n = (k) => l.filter((i) => i.sev === k).length;
    const sum = [[n(0), 'out'], [n(1), 'doubtful'], [n(2), 'questionable'], [long.length, 'long-term']].filter((x) => x[0]).map((x) => `${x[0]} ${x[1]}`).join(', ');
    return `<div class="inj-team"><div class="inj-th"><i class="swatch" style="background:#${esc(S.h.teams[t]?.color || '2b2b2b')}"></i>${logo(t)}<b>${esc(S.h.teams[t]?.name || t)}</b><span class="muted small">${sum || 'No one listed'}</span></div>
    ${now.map(one).join('') || `<div class="small muted">No ${offOnly ? 'offensive player' : 'one'} out or questionable.</div>`}
    ${long.length ? `<details class="inj-long"><summary>Long-Term (${long.length})</summary>${long.map(one).join('')}</details>` : ''}</div>`;
  };
  const last = games.at(-1), sameDay = games.length && new Date(games[0].date).toDateString() === new Date(last.date).toDateString();
  const dayName = (iso) => new Date(iso).toLocaleDateString([], { weekday: 'long' });
  const scope = mode === 'games' ? `The next ${plural(games.length, 'game')}, ${sameDay ? `all on ${dayName(last.date)}` : `through ${dayName(last.date)}`}.${later ? ` ${plural(later, 'later game')} ${later === 1 ? 'is' : 'are'} under All Teams.` : ''}` : `${plural(byTeam.size, 'team')} with a player listed.`;
  app.innerHTML = `${stateBanner()}<h1>${LEAGUES[S.league].name} Injuries</h1>
  <p class="sub"><span class="tag u">Out</span> will not play. <span class="tag w">Questionable</span> might. A gold number marks a popular player. When he sits, his teammates usually get more.</p>${slotBar()}
  <div class="controls">${games.length ? `<div class="seg fill" id="im"><button data-v="games" class="${mode === 'games' ? 'on' : ''}">By Game</button><button data-v="teams" class="${mode === 'teams' ? 'on' : ''}">All Teams</button></div>` : ''}
  ${OFF ? `<div class="seg fill" id="ioff"><button data-v="1" class="${offOnly ? 'on' : ''}">Offense Only</button><button data-v="0" class="${offOnly ? '' : 'on'}">All Positions</button></div>` : ''}<span class="count">${scope}</span></div>
  ${mode === 'games' ? games.map((g) => `<div class="panel inj-game"><div class="inj-head"><span class="inj-match">${logo(g.away)}<b>${esc(g.away)}</b><span class="muted">@</span>${logo(g.home)}<b>${esc(g.home)}</b></span><span class="muted small">${esc(when(g.date))}${g.odds?.details ? ` · ${esc(g.odds.details)}` : ''}${g.odds?.total ? ` · Total ${g.odds.total}` : ''}</span></div><div class="inj-cols">${team(g.away)}${team(g.home)}</div></div>`).join('')
    : (byTeam.size ? `<div class="inj-grid">${[...byTeam.keys()].sort().map((t) => `<div class="panel inj-game">${team(t)}</div>`).join('')}</div>` : empty('No Injuries Listed', S.h.state === 'in-season' ? 'Nothing is on the injury report right now.' : 'Injury reports return with the season.'))}
  ${sourceLine(['inj'])}`;
  if ($('#im')) $('#im').onclick = (e) => { if (e.target.dataset.v) { viewInjuries.mode = e.target.dataset.v; viewInjuries(); } };
  if ($('#ioff')) $('#ioff').onclick = (e) => { if (e.target.dataset.v) { viewInjuries.off = e.target.dataset.v === '1'; viewInjuries(); } };
}

// ---------- player ----------
/** The player's next game at a glance: matchup, spread, total and the weather he plays in. */
function gameBar(g, p, why, market) {
  if (!g) return '';
  const o = g.odds, home = g.home === p.t, opp = home ? g.away : g.home;
  const sp = (v) => (v > 0 ? `+${v}` : `${v}`);
  const mine = o && o.spread !== null && o.spread !== undefined ? (home ? o.spread : -o.spread) : null;
  const w = g.weather, indoors = g.indoor === true || S.league === 'nba';
  const rough = w && (/rain|snow|storm|wind|shower|sleet/i.test(w.text || '') || (w.temp !== null && w.temp !== undefined && w.temp <= 25));
  const wf = why?.list?.find((x) => x.key === 'weather') || null, stat = market ? mlabel(market) : 'this stat';
  const place = indoors ? (S.league === 'nfl' ? 'Dome' : 'Indoors') : 'Outdoors';
  const factor = indoors ? 'Not a Factor' : !w ? 'Forecast Pending' : !rough ? 'Not a Factor' : wf?.dir < 0 ? `Factor: Hurts ${stat}` : wf?.dir > 0 ? `Factor: Helps ${stat}` : `Minor for ${stat}`;
  const fCls = indoors || !w || !rough ? 'muted' : wf?.dir < 0 ? 'under' : wf?.dir > 0 ? 'over' : 'warn';
  const wText = indoors ? place : w?.text ? `${w.text}${w.temp !== null && w.temp !== undefined ? `, ${w.temp}°F` : ''}` : w && w.temp !== null && w.temp !== undefined ? `${w.temp}°F` : 'No Forecast Yet';
  const wTip = indoors ? 'Played indoors, so weather is not a factor.' : rough ? 'Rough weather usually trims passing and kicking and leans teams toward the run. It is already counted in the reasons below where it applies.' : w ? 'Nothing in the forecast that usually changes how a game is played.' : 'The forecast is posted a few days before the game. Check back closer to kickoff.';
  const cell = (label, value, cls = '', tip = '', sub = '') => `<div class="gb-c"${tip ? ` data-tip="${esc(tip)}"` : ''}><label>${label}</label><b class="${cls}">${value}</b>${sub}</div>`;
  return `<div class="gamebar">
    ${cell('Next Game', `${logo(p.t)}<span class="${home ? 'home' : 'away'}">${home ? 'vs' : '@'}</span> ${logo(opp)}${esc(opp)}`, '', `${esc(g.away)} at ${esc(g.home)}${g.venue ? `, ${g.venue}` : ''}`)}
    ${cell('Kickoff', esc(when(g.date))).replace('Kickoff', S.league === 'nfl' ? 'Kickoff' : S.league === 'nba' ? 'Tip-Off' : 'First Pitch')}
    ${cell('Spread', mine === null ? '–' : `${esc(p.t)} ${sp(mine)}`, '', mine === null ? 'No spread posted yet.' : `${p.t} ${mine < 0 ? `favored by ${-mine}` : mine > 0 ? `underdogs by ${mine}` : 'in a pick’em game'}. A wide spread raises the chance starters sit late.`)}
    ${cell('Game Total', o?.total ?? '–', '', o?.total ? 'The sportsbook’s over/under for both teams’ combined points. Background only: it is not a reason for either side of a player prop.' : 'No total posted yet.')}
    ${cell(indoors ? 'Venue' : 'Weather · Outdoors', esc(wText), rough ? 'warn' : '', wTip, `<span class="gb-s ${fCls}">${esc(factor)}</span>`)}
  </div>`;
}

function viewPlayer(group, id, marketKey, lineArg, srcArg) {
  const p = S.h.players[group]?.get(id);
  if (!p) { app.innerHTML = empty('Player Not Found', 'He has no games this season in this league.'); setTitle('Player'); return; }
  // Only stats that belong to his position, and only ones he has actually recorded (or has a line for).
  const groupMarkets = S.h.cfg.markets.filter((m) => m.group === group);
  // A stat outside his position still shows when a sportsbook posts a line for it, or when the link asks
  // for it and he has recorded it, so a board row never opens a different stat.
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
  if (st.pid !== p.id) { st.without = null; st.script = 'all'; st.full = false; st.qb = false; st.vs = false; st.pid = p.id; }
  const lowN = all.filter((x) => x.low).length;
  // Likely quarterback today (inferred from posted passing lines), offered only when some of his games had someone else throwing.
  const qbGuess = S.league === 'nfl' && ['RB', 'WR', 'TE', 'FB'].includes(p.p) ? D.likelyQB(S.h, S.live, p.t) : null;
  const mineNow = all.filter((x) => x.team === p.t), qbGames = qbGuess ? mineNow.filter((x) => qbGuess.started.has(x.gi)).length : 0;
  const qb = qbGuess && qbGames && qbGames < mineNow.length ? qbGuess : null;
  if (!lowN) st.full = false; if (!qb) st.qb = false;
  const mateOff = mates.find((t) => t.mate.id === st.without) || null;
  const line = lineArg !== undefined && lineArg !== null && lineArg !== '' && Number.isFinite(Number(lineArg)) ? Number(lineArg) : main?.line ?? D.referenceLine(all) ?? 0.5;
  // Whose line this is. The chart draws the line in that platform's colour; a typed line stays white.
  const appLines = D.appLinesFor(S.live, p, market.key, main ? main.line : null);
  const owners = [...(main && main.line === line ? ['book'] : []), ...appLines.filter((a) => a.line === line).map((a) => a.app)];
  const src = owners.includes(srcArg) ? srcArg : lineArg === undefined && owners.includes('book') ? 'book' : owners.includes(S.app) ? S.app : owners[0] || null;
  const lc = src === 'book' ? BOOK_COLOR : src ? appStyle(src)[0] : '', owner = src === 'book' ? main.books[0].b : src;
  const again = (viewPlayer.again = () => viewPlayer(group, id, market.key, line, src));
  S.render = again;
  const game = D.nextGameFor(S.live, p.t), opp = game ? (game.home === p.t ? game.away : game.home) : null;
  // His game is not a free game: the history, the chart and the log stay, the lines, lean and reasons do not.
  const lockedP = gameLocked(game);
  const filt = (g) => g.filter((x) => (st.split === 'all' || (st.split === 'home') === x.home) && (!st.vs || x.opp === opp) && (!mateOff || (x.team === p.t && !mateOff.played.has(x.gi))) && (st.script === 'all' || (st.script === 'blow') === D.isBlowout(S.league, x)) && (!st.full || !x.low) && (!st.qb || (x.team === p.t && qb.started.has(x.gi))));
  const shown = filt(all).slice(0, st.range === 'all' ? 999 : st.range);
  const sum = D.summarize(shown, line), season = D.summarize(all, line);
  const mkt = main && line === main.line ? D.marketProb(main) : null;
  const rowNow = lockedP ? null : D.buildRow(S.h, S.live, p, market.key, line, lines.find((l) => l.line === line) || null, game);
  const why = rowNow?.why, side = why?.verdict === 'under' ? 'under' : 'over';
  const e = D.estimate(rowNow?.rec ?? season, mkt);
  const leg = currentEntry().legs.find((l) => l.playerId === p.id), legHere = leg && leg.marketKey === market.key && leg.line === line ? leg : null;
  const bucket = bucketOf(S.league, group, p.p, p.p === 'SP'), dvp = opp && bucket && !lockedP ? S.h.dvp[opp]?.b?.[bucket]?.[market.key] : null;
  const rep = (viewPlayer.rep = S.h.state === 'in-season' && !lockedP ? D.opponentReport(S.h, p, market.key, opp, line) : null);
  const repOk = rep && rep.games.length >= 3;
  const inj = S.live.injuryById.get(p.id);
  const shot = shotUrl(p);
  const go = (m, l, s) => { location.replace(playerHref(p, m, l, s)); };
  // A "last N" window that already covers the whole season would just repeat the Season row.
  const windows = [...[5, 10, 20].filter((n) => all.length > n).map((n) => [`Last ${n}`, all.slice(0, n)]), ['Season', all], ...(lowN ? [[`Full Games Only (${all.length - lowN})`, D.fullGames(all)]] : []), ['Home', all.filter((x) => x.home)], ['Away', all.filter((x) => !x.home)]];
  if (opp) windows.push([`vs ${opp}`, all.filter((x) => x.opp === opp)]);
  if (qb) windows.push([`With ${qb.p.n} at QB`, mineNow.filter((x) => qb.started.has(x.gi))], ['With Other QBs', mineNow.filter((x) => !qb.started.has(x.gi))]);
  const nFor = why ? (side === 'over' ? why.pro : why.con) : 0, nAgainst = why ? (side === 'over' ? why.con : why.pro) : 0, graded = rowNow ? rowNow.rec.hits + rowNow.rec.misses : 0;
  const topReason = why ? why.list.filter((x) => x.weight > 0 && x.dir === (side === 'over' ? 1 : -1)).sort((a, b) => b.weight - a.weight)[0] : null;
  const check = rowNow?.bet && rowNow.mkt ? rowNow.bet : null;
  const rate = sum.rate === null ? null : side === 'under' ? 1 - sum.rate : sum.rate;
  const mini = (m) => { const on = m.key === market.key, g = D.relevantGames(S.h, p, m.key), ml = on ? line : D.playerLines(S.live, p, m.key).find((l) => l.main)?.line ?? D.referenceLine(g); const sm = D.summarize(g.slice(0, 10), ml); return `<div class="mini ${on ? 'on' : ''}" data-m="${m.key}"><div class="mini-h"><b>${mlabel(m)}</b><span class="muted small">Line ${ml ?? '–'}</span></div>${spark(p, m.key, ml, 10, 190, 44, on ? lc : '')}<div class="small muted">Avg ${f1(sm.avg)} · Over ${sm.hits} of ${sm.hits + sm.misses}</div></div>`; };
  const reasonSide = (x) => (x.dir ? (x.dir < 0 ? 'under' : 'over') : side);
  app.innerHTML = `<a class="backlink" href="${backTarget()}" data-back>${esc(backLabel())}</a><div class="phead"><img class="shot" src="${shot}" alt="" onerror="this.remove()"><div><h1>${esc(p.n)}${injTag(inj)}${rsTag(p)}${roleTag(p)}</h1>
    <div class="meta">${logo(p.t)}${esc(S.h.teams[p.t]?.name || p.t)}${p.p ? ` · ${esc(p.p)}` : ''} · ${plural(all.length, 'game')}${game ? ` · Next ${ha(game.home === p.t, opp)} ${esc(when(game.date))}` : ''}${qbGuess ? ` · <span data-tip="Inferred. No feed publishes starters, but he is the only ${esc(p.t)} quarterback the sportsbook has posted passing lines for.">Likely QB ${esc(qbGuess.p.n)}</span>` : ''}</div>${inj ? `<div class="small warn">${esc(inj.note)}</div>` : ''}</div></div>
  ${gameBar(game, p, why, market)}
  <div class="chips statchips">${markets.map((m) => `<span class="chip ${m.key === market.key ? 'on' : ''}" data-m="${m.key}">${mlabel(m)}</span>`).join('')}</div>
  <div class="controls">
    <label>Line <span class="stepper"><button id="dn" aria-label="Lower line">−</button><input id="ln" type="number" step="0.5" inputmode="decimal" value="${line}" aria-label="Line"><button id="up" aria-label="Raise line">+</button></span></label>
    ${main ? `<span class="chip app ${src === 'book' ? 'on' : ''}" style="--ac:${BOOK_COLOR}" data-l="${main.line}" data-src="book" data-tip="${esc(main.books[0].b)}'s line${main.open?.line !== null && main.open?.line !== undefined && main.open.line !== main.line ? `. Opened at ${main.open.line}.` : ''}">${esc(main.books[0].b)} ${main.line}${main.books[0].o !== null ? `<span class="detail">&nbsp;· ${odds(main.books[0].o)} / ${odds(main.books[0].u)}</span>` : ''}</span>` : ''}${appLines.map((a) => `<span class="chip app ${src === a.app ? 'on' : ''}" style="--ac:${appStyle(a.app)[0]}" data-l="${a.line}" data-src="${esc(a.app)}" data-tip="${esc(a.app)}'s line${appsOld() ? ', from an old pull. Confirm it in the app' : ''}. Tap to measure the chart and every hit rate against it.">${appBadge(a.app)}${esc(appShort(a.app))} ${a.line}</span>`).join('')}${main || appLines.length ? '' : lockedP ? '<span class="tag ref" data-tip="The posted lines for this game are part of Premium. The chart below is measured against a reference line built from his recent average. Type any line to measure him against it.">Reference Line</span>' : '<span class="tag ref" data-tip="No sportsbook line is posted. This starting line is built from his recent average.">Reference Line</span>'}${appLines.length && appsOld() ? '<span class="tag w" data-tip="Pick\'em lines are from an old pull.">Old line, confirm in the app</span>' : ''}
    ${rowNow ? `<span class="entry-add"><span class="lbl">Add to Entry</span><div class="seg" id="addleg">${['over', 'under'].map((v) => `<button data-v="${v}" class="${legHere?.side === v ? `on ${v[0]}` : ''}" data-tip="${legHere?.side === v ? 'In your entry. Click to remove.' : `Add ${esc(p.n)} ${v} ${line} ${mlabel(market)} to your entry`}">${T(v)}</button>`).join('')}</div></span>` : ''}
  </div>
  ${lockedP ? lockPanel('Lines, Lean and Reasons Are Locked', `${esc(game.away)} @ ${esc(game.home)} is not a free game. His game log and charts below are free, measured against a reference line from his own average. Premium adds the posted lines, line history, the lean and the reasons behind it for every game.`) : ''}
  ${why ? `<div class="bottomline bl-${why.verdict}"><b>${why.verdict === 'none' ? 'No Clear Pick' : `${T(side)} ${line} ${mlabel(market)}`}</b><span>${why.verdict === 'none' ? (why.held ? esc(sentence(why.held)) : `${plural(why.pro, 'reason')} for the over, ${why.con} for the under. Nothing separates them.`) : `${plural(nFor, 'reason')} for, ${nAgainst} against. ${topReason ? esc(gist(topReason, side)) : ''}${graded < 8 ? ` <b class="warn">Small sample: only ${plural(graded, 'game')} to go on.</b>` : ''}`}${check && !SHOW_STAKES ? ` <span class="pricecheck">Price check, ${check.side}: ${priceCheck(check).replace(/^E/, 'e')}.</span>` : ''}${SHOW_STAKES && rowNow?.bet?.units ? ` <b class="over">Suggested: ${rowNow.bet.units}u ${rowNow.bet.side}.</b>` : ''}</span></div>` : ''}
  <div class="tiles">
    ${why ? `<div class="tile${tone(why.verdict === 'over' ? 1 : why.verdict === 'under' ? -1 : 0)}" data-tip="The one lean for this prop: every reason below weighed together. The board shows the same lean."><label>Lean</label><b>${why.verdict === 'none' ? 'No Lean' : T(why.verdict)}</b><small>${why.pro} for the over, ${why.con} for the under</small></div>` : ''}
    <div class="tile${tone(sum.rate === null ? 0 : sum.rate >= 0.55 ? 1 : sum.rate <= 0.45 ? -1 : 0)}" data-tip="How often he finished ${side} ${line} in the games charted below"><label>${T(side)} ${line}</label><b>${pct(rate)}</b><small>${side === 'under' ? sum.misses : sum.hits} of ${sum.hits + sum.misses}${sum.pushes ? ` · ${plural(sum.pushes, 'tie')}` : ''}</small></div>
    <div class="tile${lockedP ? '' : ' detail'}${tone(sum.avg === null ? 0 : sum.avg > line ? 1 : sum.avg < line ? -1 : 0)}"><label>Average</label><b>${f1(sum.avg)}</b><small>Median ${f1(sum.med)}</small></div>
    <div class="tile${lockedP ? '' : ' detail'}${tone(!sum.ci ? 0 : sum.ci.low >= 0.5 ? 1 : sum.ci.high <= 0.5 ? -1 : 0)}" data-tip="95% range for his true over rate given this many games. A wide range means a small sample."><label>Likely Range</label><b>${sum.ci ? `${Math.round(sum.ci.low * 100)}–${Math.round(sum.ci.high * 100)}%` : '–'}</b><small>Over rate, ${plural(sum.n, 'game')}</small></div>
    ${mkt ? `<div class="tile detail${tone(mkt.over >= 0.52 ? 1 : mkt.over <= 0.48 ? -1 : 0)}" data-tip="The sportsbook's chance of the over once its margin is removed"><label>Market Says</label><b>${pct(mkt.over)}</b><small>Over, fair price ${odds(probToAmerican(mkt.over))}</small></div>` : ''}
    ${lockedP ? '' : `<div class="tile detail${tone(e.edge > 0.02 ? 1 : e.edge < -0.02 ? -1 : 0)}" data-tip="From his season record alone${lowN ? ' (full games only)' : ''}: the over rate pulled toward ${mkt ? 'the market chance' : '50%'} by ${D.PRIOR} phantom games, so small samples cannot produce big edges. The lean weighs every reason, so the two can differ."><label>Record Estimate</label><b>${pct(e.est)}</b><small>${signed(e.edge)} vs ${mkt ? 'the market' : '50%'}</small></div>`}
    ${check ? (SHOW_STAKES ? `<div class="tile${tone(check.units ? 1 : 0)}"><label>Bet Sizing</label><b>${check.units ? `${check.units}u ${check.side}` : 'Pass'}</b><small>${check.units ? `Risk ${money(check.units * 10)} per $1,000` : esc(check.stop || 'the edge is too small')}</small></div>` : `<div class="tile" data-tip="${esc(`${T(check.side)} at ${odds(check.price)} (${check.book}). The estimate is his season record pulled toward the market. A check on the price, not a recommendation.`)}"><label>Price Check</label><b>${pct(check.prob)}</b><small>Needed ${pct(check.breakEven, 1)} at <span class="price">${odds(check.price)}</span> ${check.side}</small></div>`) : ''}
    ${dvp && !repOk ? `<div class="tile${tone(dvp[1] > S.h.dvpTeams * 2 / 3 ? 1 : dvp[1] <= S.h.dvpTeams / 3 ? -1 : 0)}" data-tip="Green means this defense gives up a lot of this stat. Red means it gives up little."><label>${esc(opp)} Allows</label><b>${dvp[0].toFixed(1)}</b><small>Rank ${dvp[1]} of ${S.h.dvpTeams}</small></div>` : ''}
  </div>
  <div class="controls filters"><span class="lbl">Games</span>
    <div class="seg" id="rg">${[5, 10, 20, 'all'].filter((v) => v === 'all' || v === 5 || all.length > (v === 10 ? 5 : 10)).map((v) => `<button data-v="${v}" class="${String(st.range) === String(v) ? 'on' : ''}">${v === 'all' ? 'Season' : `L${v}`}</button>`).join('')}</div>
    <div class="seg" id="sp">${['all', 'home', 'away'].map((v) => `<button data-v="${v}" class="${st.split === v ? 'on' : ''}">${T(v)}</button>`).join('')}</div>
    ${S.league !== 'mlb' ? `<div class="seg" id="sc">${[['all', 'Any Score'], ['blow', 'Blowouts'], ['close', 'Close Games']].map(([v, l]) => `<button data-v="${v}" class="${st.script === v ? 'on' : ''}">${l}</button>`).join('')}</div>` : ''}
    ${opp ? `<span class="chip ${st.vs ? 'on' : ''}" id="vs">vs ${esc(opp)} Only</span>` : ''}
    ${lowN ? `<span class="chip ${st.full ? 'on' : ''}" id="fullonly" data-tip="Leave out ${plural(lowN, 'low-usage game')}: he left early, played mop-up duty or had no real role. ${esc(all.filter((x) => x.low).map((x) => `${day(x.game.d)}: ${x.low.replace('Low-usage game: ', '')}`).join(' '))}">Full Games Only</span>` : ''}
    ${qb ? `<span class="chip ${st.qb ? 'on' : ''}" id="qbonly" data-tip="Only the ${qbGames} games in which ${esc(qb.p.n)} threw the most passes for ${esc(p.t)}. He is the likely starter: inferred from posted passing lines, not confirmed.">With ${esc(qb.p.n)} at QB</span>` : ''}
    ${mates.map((t) => `<span class="chip ${st.without === t.mate.id ? 'on' : ''}" data-wo="${t.mate.id}" data-tip="Only games ${esc(t.mate.n)} did not play (${esc(t.inj.status)})">Without ${esc(t.mate.n)}</span>`).join('')}
  </div>
  <div class="panel pad chartbox" style="${lc ? `--lc:${lc}` : ''}" data-gp="${group}|${id}|${market.key}|${line}">${shown.length ? `${bars([...shown].reverse().map((x) => ({ v: x.v, low: x.low, tick: `${x.home ? 'vs ' : '@'}${x.opp}`, tickCls: x.home ? 'cl-h' : 'cl-a', sub: day(x.game.d), attr: `data-gx="${x.gi}"` })), { line, avg: sum.avg, label: `${owner ? `${appShort(owner)} ` : ''}${line}`, aria: `${p.n}, ${market.label}, game by game against a line of ${line}` })}
    <div class="legend"><span><i></i>${owner ? `${esc(appShort(owner))} line` : 'Line'} ${line}</span><span><i class="avg"></i>Average ${f1(sum.avg)}</span><span><i class="h"></i>Home</span><span><i class="a"></i>Away</span>${shown.some((x) => x.low) ? '<span><i class="low"></i>Low-usage game</span>' : ''}<span>Oldest to newest. Hover or tap a bar for that game.</span></div>` : empty('No Games Match', 'Loosen the game filters above.')}</div>
  <div class="section"><h2>Every Stat, Last 10 Games</h2>
  <div class="minis">${markets.filter((m) => m.key === market.key || hasLine(m) || recorded(m)).map(mini).join('')}</div></div>
  ${repOk ? oppPanel(rep, p, market, line, owner, lc) : ''}
  <div class="cols section">
  ${why ? `<div class="panel pad why"><h2>${why.verdict === 'none' ? 'Why There Is No Clear Lean' : `Why the ${T(side)} Is the Lean`} ${proCon(why)}</h2>
    ${why.list.map((x) => { const t = forSide(x.text, reasonSide(x)), a = first(t); return `<div class="reason ${(x.dir && x.weight > 0) || x.key === 'thin' ? '' : 'detail'}">${tri(x.dir)}<div><b>${esc(x.label)}</b> <span class="small ${x.dir > 0 ? 'over' : x.dir < 0 ? 'under' : 'faint'}">${x.dir > 0 ? 'Favors the over' : x.dir < 0 ? 'Favors the under' : 'Context'}</span><div class="muted">${esc(a)}<span class="detail">${esc(t.slice(a.length))}</span></div></div></div>`; }).join('')}
    <p class="note simple-only">Detailed mode shows every reason and the full numbers.</p><p class="note detail">Each reason is weighed separately. Small samples are marked and count for less. A lean needs at least 8 games and two reasons that agree, or a season record strong enough that its likely range clears 50%.</p></div>` : lockedP ? `<div class="panel pad lockcard"><h2>${LOCK}Why the Lean</h2><p class="muted">Every reason for and against, weighed together: season record, recent form, playing time, key teammates out, matchup, blowout risk, rest, weather and the sportsbook's price. Part of Premium for this game.</p><a class="link small" href="#/pricing">Compare Free and Premium</a></div>` : '<div></div>'}
  <div class="grid">
    <div class="panel pad"><h2>Over ${line} by Sample</h2><table class="plain"><tbody>${windows.map(([l, g]) => { const s = D.summarize(g, line); return `<tr><td>${esc(l)}</td><td class="c">${hrCell(s)}</td><td class="n muted">Avg ${f1(s.avg)}</td></tr>`; }).join('')}</tbody></table></div>
    ${lines.some((l) => !l.main && l.books[0].o !== null) ? `<div class="panel pad"><h2>Alternate Lines</h2><p class="note above">Needed is the chance the price requires. Compare it with how often he cleared that line.</p><table class="plain"><thead><tr><th>Over</th><th class="n">Price</th><th class="n">Needed</th><th class="c">L10</th><th class="c">Season</th></tr></thead><tbody>${lines.filter((l) => l.books[0].o !== null).map((l) => `<tr class="click" data-l="${l.line}"><td><b>${l.line}</b>${l.main ? ' <span class="tag b">Main</span>' : ''}</td><td class="n price">${odds(l.books[0].o)}</td><td class="n">${pct(americanToImplied(l.books[0].o))}</td><td class="c">${hrCell(D.summarize(all.slice(0, 10), l.line))}</td><td class="c">${hrCell(D.summarize(all, l.line))}</td></tr>`).join('')}</tbody></table></div>` : ''}
  </div>
  </div>
  <div class="section"><h2>Game Log</h2>
  <div class="table-wrap gamelog"><table><thead><tr><th>Date</th><th>Opponent</th><th class="n">${mlabel(market)}</th>${cols.map(([k]) => `<th class="n">${esc(k)}</th>`).join('')}</tr></thead><tbody>${filt(all).map((x) => `<tr data-gp="${group}|${id}|${market.key}|${line}"><td class="hov" data-gx="${x.gi}">${esc(day(x.game.d))}${x.low ? ' <span class="tag ref">Low-Use</span>' : ''}</td><td>${ha(x.home, x.opp)}</td><td class="n"><b class="${x.v > line ? 'over' : x.v < line ? 'under' : 'muted'}">${f1(x.v)}</b></td>${cols.map(([, i]) => `<td class="n">${f1(x.stats[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  <p class="note">Hover or tap a date for the story of that game.${S.league === 'nfl' ? ' A game with no targets or carries can be missing, because NFL box scores only list players who recorded a stat. Low-Use games stay in the hit rates here but are left out of the lean.' : ''}</p></div>`;
  setTitle(`${p.n} ${T(market.label)}`);
  const snap = (v) => Math.max(0, Math.round(v * 2) / 2);
  $('#dn').onclick = () => go(market.key, snap(line - (Number.isInteger(line) ? 0.5 : 1)));
  $('#up').onclick = () => go(market.key, snap(line + (Number.isInteger(line) ? 0.5 : 1)));
  $('#ln').onchange = (ev) => { const v = Number(ev.target.value); if (ev.target.value !== '' && Number.isFinite(v) && v >= 0) go(market.key, v); };
  app.querySelectorAll('[data-m]').forEach((el) => { el.onclick = () => go(el.dataset.m); });
  app.querySelectorAll('[data-l]').forEach((el) => { el.onclick = () => { if (el.dataset.src) { if (el.dataset.src !== 'book') { S.app = el.dataset.src; store.set('app', S.app); } if (Number(el.dataset.l) === line) { viewPlayer(group, id, market.key, line, el.dataset.src); history.replaceState(null, '', playerHref(p, market.key, line, el.dataset.src)); return; } } go(market.key, el.dataset.l, el.dataset.src); }; });
  const set = (fn) => () => { fn(); again(); };
  $('#rg').onclick = (ev) => { const v = ev.target.dataset.v; if (v) { st.range = v === 'all' ? 'all' : Number(v); again(); } };
  $('#sp').onclick = (ev) => { if (ev.target.dataset.v) { st.split = ev.target.dataset.v; again(); } };
  if ($('#vs')) $('#vs').onclick = set(() => { st.vs = !st.vs; if (st.vs) st.range = 'all'; });
  if ($('#fullonly')) $('#fullonly').onclick = set(() => { st.full = !st.full; if (st.full) st.range = 'all'; });
  if ($('#qbonly')) $('#qbonly').onclick = set(() => { st.qb = !st.qb; if (st.qb) st.range = 'all'; });
  if ($('#addleg')) $('#addleg').onclick = (ev) => { const v = ev.target.dataset.v; if (v) { toggleLeg(rowNow, v); again(); } };
  app.querySelectorAll('[data-wo]').forEach((el) => { el.onclick = set(() => { st.without = st.without === el.dataset.wo ? null : el.dataset.wo; if (st.without) st.range = 'all'; }); });
  if ($('#sc')) $('#sc').onclick = (ev) => { if (ev.target.dataset.v) { st.script = ev.target.dataset.v; if (st.script !== 'all') st.range = 'all'; again(); } };
}
/** What this defense has allowed at his position, game by game. These are other players, not his own games. */
function oppPanel(rep, p, market, line, owner, lc) {
  const g = [...rep.games].reverse(), n = rep.games.length, solo = rep.bucket === 'QB' || rep.games.every((x) => x.top.length < 2);
  const unit = T(rep.label).replace(/^Opposing /, ''), pos = rep.bucket === 'QB' ? 'QB' : unit.replace(/s$/, '');
  const q = rep.rank ? (rep.rank - 1) / Math.max(1, rep.teams - 1) : 0.5;
  return `<div class="section opp" style="${lc ? `--lc:${lc}` : ''}"><h2>${esc(rep.opp)} Defense vs ${esc(unit)} · ${mlabel(market)}</h2>
  <p class="note above">What other ${esc(rep.label.toLowerCase().replace(/^opposing /, ''))} did against ${esc(rep.opp)} this season. These are not ${esc(p.n)}'s games.</p>
  <div class="tiles">
    <div class="tile"><label>Allowed per Game</label><b>${rep.allowed === null ? '–' : f1(rep.allowed)}</b><small>To ${esc(unit.toLowerCase())}, ${plural(n, 'game')}</small></div>
    <div class="tile${tone(q >= 2 / 3 ? 1 : q <= 1 / 3 ? -1 : 0)}" data-tip="Rank 1 allows the least. Green means a generous defense for this stat, red a stingy one."><label>Rank</label><b>${rep.rank ?? '–'} <span class="of">of ${rep.teams}</span></b><small>${q >= 2 / 3 ? 'Generous' : q <= 1 / 3 ? 'Stingy' : 'Middle of the pack'}</small></div>
    <div class="tile${tone(rep.of >= 5 ? (rep.over / rep.of >= 0.6 ? 1 : rep.over / rep.of <= 0.4 ? -1 : 0) : 0)}" data-tip="In how many of those games the top ${esc(pos)} against them finished over ${line}"><label>Leading ${esc(pos)} Over ${line}</label><b>${rep.over} <span class="of">of ${rep.of}</span></b><small>Games the top ${esc(pos)} cleared it</small></div>
  </div>
  <div class="panel pad chartbox">${bars(g.map((x, i) => ({ v: x.top[0]?.v ?? 0, tick: x.vs, tickCls: '', sub: day(x.date), attr: `data-og="${n - 1 - i}"` })), { line, label: `${owner ? `${appShort(owner)} ` : ''}${line}`, aria: `Leading ${pos} against ${rep.opp}, game by game, against a line of ${line}` })}
  <div class="legend"><span><i></i>${owner ? `${esc(appShort(owner))} line` : 'Line'} ${line}</span><span>One bar per ${esc(rep.opp)} game: the top ${esc(pos)} they faced. Oldest to newest.</span></div></div>
  <div class="table-wrap detail opptable"><table><thead><tr><th>Date</th><th>Opponent</th><th>Leading ${esc(pos)}</th><th class="n">${mlabel(market)}</th>${solo ? '' : `<th>Next Best</th><th class="n">All ${esc(unit)}</th>`}</tr></thead><tbody>${rep.games.map((x) => `<tr><td>${esc(day(x.date))}</td><td>${x.home ? 'vs' : '@'} ${esc(x.vs)}</td><td>${x.top[0] ? esc(x.top[0].name) : '–'}</td><td class="n"><b class="${!x.top[0] ? 'muted' : x.top[0].v > line ? 'over' : x.top[0].v < line ? 'under' : 'muted'}">${x.top[0] ? f1(x.top[0].v) : '–'}</b></td>${solo ? '' : `<td class="muted">${x.top.slice(1).map((t) => `${esc(t.name)} ${f1(t.v)}`).join(', ') || '–'}</td><td class="n">${f1(x.total)}</td>`}</tr>`).join('')}</tbody></table></div></div>`;
}
/** Round axis steps, so the gridlines read 0, 50, 100 and not 0, 53, 106. */
function axis(peak) {
  const raw = peak / 5, mag = 10 ** Math.floor(Math.log10(raw));
  const step = peak <= 4 ? 1 : [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw), top = Math.ceil(peak / step) * step;
  return { top, ticks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}
/** Bar chart, one bar per game against a dashed line. Drawn narrower on phones so the labels stay readable. */
function bars(items, { line, avg = null, label = '', aria = '' }) {
  const phone = PHONE.matches, n = items.length;
  // Desktop keeps a right margin for the line's label; a phone has no room, so the label sits above the plot.
  const W = phone ? 420 : 1200, H = phone ? 250 : 330, L = phone ? 30 : 40, R = phone ? 8 : Math.max(48, 14 + label.length * 7.4), T0 = 30, B = 42;
  const { top, ticks } = axis(Math.max(line ?? 0, ...items.map((x) => x.v), 1) * 1.04);
  const y = (v) => T0 + (H - T0 - B) * (1 - v / top), step = (W - L - R) / n, bw = Math.min(phone ? 30 : 56, step * 0.7);
  const labels = step >= (phone ? 34 : 44), vals = step >= (phone ? 24 : 30), ly = y(line);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}">
  ${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)" stroke-width="1"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${Number(t.toFixed(2))}</text>`).join('')}
  ${items.map((x, i) => { const cx = L + step * i + step / 2, t = Math.min(y(x.v), y(0) - 2), c = x.v > line ? 'var(--over)' : x.v < line ? 'var(--under)' : 'var(--push)';
    return `<rect class="bar" x="${cx - bw / 2}" y="${t}" width="${bw}" height="${y(0) - t}" rx="3" fill="${c}"${x.low ? ' opacity=".4"' : ''} ${x.attr}/>${vals ? `<text class="val" x="${cx}" y="${t - 5}" text-anchor="middle">${f1(x.v)}</text>` : ''}${labels ? `<text x="${cx}" y="${H - B + 16}" text-anchor="middle" class="${x.tickCls}">${esc(x.tick)}</text><text class="hov" ${x.attr} x="${cx}" y="${H - B + 31}" text-anchor="middle">${esc(x.sub)}</text>` : ''}`; }).join('')}
  ${avg !== null ? `<line class="avg" x1="${L}" x2="${W - R}" y1="${y(avg)}" y2="${y(avg)}"/>` : ''}
  <line class="ln" x1="${L}" x2="${W - R}" y1="${ly}" y2="${ly}"/>${phone ? `<text class="lnlabel" x="${W - R}" y="14" text-anchor="end">${esc(label)}</text>` : `<text class="lnlabel" x="${W - R + 8}" y="${ly + 4}">${esc(label)}</text>`}</svg>`;
}

// ---------- calculators + how it works ----------
function viewTools() {
  app.innerHTML = `<h1>Calculators</h1><p class="sub">The same math the site uses, for numbers you type in. Prices are American odds.</p><div class="grid g2">
  <div class="panel pad tool"><h2>Remove the Vig</h2><div class="row"><label>Over Price<input id="va" value="-120" inputmode="text"></label><label>Under Price<input id="vb" value="+100" inputmode="text"></label></div><div class="out" id="vout"></div></div>
  <div class="panel pad tool"><h2>Expected Value</h2><div class="row"><label>Your Price<input id="ep" value="+105" inputmode="text"></label><label>Win Chance %<input id="ew" value="52" inputmode="decimal"></label></div><div class="out" id="eout"></div></div>
  <div class="panel pad tool"><h2>Pick'em Entry</h2><div class="row"><label>Win Chance % per Pick, Comma Separated<input id="pl" value="58, 57, 60" class="widein" inputmode="text"></label><label>Payout Multiplier<input id="pm" value="5" inputmode="decimal"></label></div><div class="out" id="pout"></div></div>
  <div class="panel pad tool"><h2>Odds Converter</h2><div class="row"><label>American Odds<input id="ca" value="-110" inputmode="text"></label></div><div class="out" id="cout"></div></div></div>
  <p class="note">Break-even for common pick'em entries, from the payouts assumed on this site (${esc(PLAYS.asOf)}): ${PLAYS.map((x) => `${esc(x.label)} ${pct(breakEven(x), 1)}`).join(', ')}. Check the current payouts in your app.</p>`;
  const A = (id) => { const v = String($(id).value).trim().replace('+', ''); return v === '' ? NaN : Number(v); };
  const run = () => {
    const d = devigTwoWay(A('#va'), A('#vb'));
    $('#vout').innerHTML = d ? `Fair chance <b>${pct(d.a, 1)}</b> over, <b>${pct(d.b, 1)}</b> under. Fair prices ${odds(probToAmerican(d.a))} and ${odds(probToAmerican(d.b))}. The book keeps ${pct(d.hold, 1)}.` : 'Enter two American prices, such as -120 and +100.';
    const p = Number($('#ew').value) / 100, ev = expectedValue(p, A('#ep'));
    $('#eout').innerHTML = Number.isNaN(ev) || !(p > 0 && p < 1) ? 'Enter a price and a win chance between 1 and 99.' : `Expected value <b class="${ev >= 0 ? 'over' : 'under'}">${signed(ev)}</b> per dollar. This price needs <b>${pct(americanToImplied(A('#ep')), 1)}</b> to break even.`;
    const dec = americanToDecimal(A('#ca'));
    $('#cout').innerHTML = Number.isNaN(dec) ? 'Enter American odds, such as -110 or +150.' : `Decimal <b>${dec.toFixed(3)}</b>. Implied chance <b>${pct(1 / dec, 1)}</b>. A $100 stake wins $${((dec - 1) * 100).toFixed(2)}.`;
    const legs = $('#pl').value.split(',').map((s) => Number(s) / 100).filter((x) => x > 0 && x < 1), mult = Number($('#pm').value);
    const hit = legs.reduce((a, b) => a * b, 1);
    $('#pout').innerHTML = legs.length && mult > 0 ? `All ${legs.length} picks win <b>${pct(hit, 1)}</b> of the time. Expected value <b class="${hit * mult - 1 >= 0 ? 'over' : 'under'}">${signed(hit * mult - 1)}</b> per dollar. Each pick needs <b>${pct(Math.pow(1 / mult, 1 / legs.length), 1)}</b> to break even. This treats the picks as independent.` : 'Enter the win chance of each pick and the payout multiplier.';
  };
  app.querySelectorAll('input').forEach((i) => { i.oninput = run; }); run();
}
function viewAbout() {
  const m = S.meta, be = pct(breakEven(PLAYS[0]), 1);
  const key = [['var(--over)', 'Green: the over, or good for the over'], ['var(--under)', 'Red: the under, or bad for the over'], ['var(--home)', 'Blue: home game'], ['var(--away)', 'Purple: away game'], ['var(--money)', 'Teal: sportsbook prices'], ['var(--gold)', 'Gold: popularity rank badge'], ['var(--caution)', 'Amber: a warning, such as an injury or an old line']];
  app.innerHTML = `<div class="prose"><h1>How It Works</h1>
  <p class="sub">Speedy Sports Props is a research tool. It puts a player's record against a line next to the things that could change it today, so you can make a better-informed decision. It does not predict games and it does not promise profit.</p>
  <h2>Five Steps</h2>
  <ol class="steps">
    <li><b>Props Board.</b> Every posted prop with how often the player has cleared the line. Overs are listed first, unders last. Strongest Cases at the top are the props with the most reasons pointing one way.</li>
    <li><b>Tap a player.</b> Read the one-line verdict, look at the chart, then the reasons. The panel below the chart shows what his opponent has allowed to players at his position.</li>
    <li><b>Pick'em Edge.</b> Your app's line next to the sportsbook's, with his record at the app's line.</li>
    <li><b>Injuries</b> and <b>Games &amp; Odds.</b> Check both before you commit. A star sitting out changes his teammates' numbers.</li>
    <li><b>My Entries.</b> Press + on a prop to build up to three six-pick entries, then copy or download them. <b>Track Record</b> shows how past leans did.</li>
  </ol>
  <h2>Colour Key</h2>
  <div class="key">${key.map(([c, t]) => `<div><i style="background:${c}"></i>${t}</div>`).join('')}</div>
  <p>Each pick'em app also keeps its own badge colour, and its line is drawn in that colour on the charts. Game boxes read Nothing Unusual, Mixed or Check Before Betting. They are warning checks on injuries, rest, weather and line moves, not predictions.</p>
  <h2>What the Terms Mean</h2>
  <dl class="terms">
    <dt>Hit Rate</dt><dd>How often he went over the line in that stretch of games. Ties are left out. Samples under three games are shown without colour.</dd>
    <dt>Over, Under, No Lean</dt><dd>The one lean for a prop, the same on the board and the player page. It needs at least 8 games and two reasons that agree, or a season record strong enough that its 95% range clears 50%. Otherwise it reads No Lean and says why.</dd>
    <dt>Reasons</dt><dd>Separate factors weighed for and against the over: season record, recent form, playing time, key teammates out, the likely quarterback, matchup, earlier meetings, home or road, blowout risk, rest, weather and the sportsbook's price.</dd>
    <dt>Price Check</dt><dd>Where the sportsbook posts both sides of a price: his estimated chance next to the chance that price needs to break even. Stake suggestions are switched off until the track record has enough graded picks to back them.</dd>
    <dt>Market</dt><dd>The sportsbook's own chance of the over once its margin is removed. It is usually sharper than any hit rate.</dd>
    <dt>Record Edge</dt><dd>From the season record alone, pulled toward the market so small samples cannot produce big numbers. The lean weighs every reason, so the two can differ.</dd>
    <dt>Break-Even</dt><dd>How often each pick must win for an entry to pay for itself. A 6-pick flex needs ${be} per pick on the payouts assumed here. Check the current payouts in your app.</dd>
    <dt>Low-Use</dt><dd>An NFL game where he barely took part. It stays in the log and the hit rates, is faded on charts, and is left out of the lean.</dd>
    <dt>Game Boxes</dt><dd>Game totals are background only. For the NFL, a line move counts only when it is a big move since the early line.</dd>
  </dl>
  <h2>What It Cannot Do</h2><ul>
  <li>No tool makes betting profitable. Sportsbooks price injuries and role changes faster than a hit rate reflects them.</li>
  <li>A line that differs between an app and the sportsbook is a fact, not an edge. A whole-number line can tie where a half-point line cannot.</li>
  <li>NFL box scores list only players who recorded a stat, so a game with no targets or carries can be missing from his log.</li>
  <li>No feed publishes starting lineups, so Likely QB and Low-Use are inferred from box scores and posted lines.</li>
  <li>The track record is new. Until enough games are graded, treat every lean as unproven.</li></ul>
  <h2>Where the Numbers Come From</h2><ul>
  <li><b>NFL and NBA</b> game logs, schedules, injuries, weather and game odds: ESPN's public data.</li>
  <li><b>MLB</b> game logs, schedule and probable pitchers: the MLB Stats API.</li>
  <li><b>Sportsbook prop lines</b>: DraftKings lines as republished by ESPN. NBA lines carry prices and alternate lines. NFL lines often come without prices.</li>
  <li><b>Pick'em lines</b>: PrizePicks, Underdog, DraftKings Pick6 and ParlayPlay lines are pulled from a lines feed a few times a day. Each page shows when they were last pulled and marks them when they are old. Always confirm the line in your app.</li>
  <li>Times are shown in your device's time zone.</li></ul>
  <h2>Data Status</h2><div class="table-wrap"><table><thead><tr><th>League</th><th>Season</th><th class="n">Games</th><th class="n">Players</th><th class="n">Prop Lines</th><th>Last Update</th></tr></thead><tbody>${Object.entries(m.leagues).map(([k, v]) => `<tr><td><b>${LEAGUES[k]?.name || k}</b></td><td>${esc(v.season)} · ${esc(T(String(v.state).replace('-', ' ')))}</td><td class="n">${v.games}</td><td class="n">${v.players}</td><td class="n">${v.propLines}</td><td>${v.ok ? `<span class="${minsAgo(v.updatedAt) > STALE.stats ? 'warn' : ''}">${ago(v.updatedAt)}</span> <span class="muted small">${esc(new Date(v.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</span>` : `<span class="warn">Failed. ${esc(sentence(v.error))}</span>`}</td></tr>`).join('')}</tbody></table></div>
  ${S.live ? `<p class="note">Sources for ${LEAGUES[S.live.league]?.name || 'the last league viewed'}:</p>${sourceLine()}` : ''}</div>`;
}

// ---------- search, tooltips, refresh ----------
const search = $('#search'), results = $('#searchResults');
search.oninput = () => {
  if (!S.h) return;
  const found = D.searchPlayers(S.h, search.value);
  results.hidden = !found.length;
  results.innerHTML = found.map((p) => `<a href="${playerHref(p, firstMarket(p))}"><span class="sr-who">${face(p)}<b>${esc(p.n)}</b>${rsTag(p)}</span><span class="muted">${esc(p.t)} · ${esc(p.p || S.h.groups[p.group].label || '')}</span></a>`).join('');
};
search.onfocus = () => { if (!S.h && !S.league) { const lg = store.get('league', 'nfl'); Promise.all([D.loadHistory(lg), D.loadLive(lg)]).then(([h, l]) => { if (!S.h) { S.h = h; S.live = l; } }).catch(() => {}); } };
search.onkeydown = (e) => { if (e.key === 'Enter' && results.firstChild) { location.hash = results.firstChild.getAttribute('href'); search.blur(); } if (e.key === 'Escape') search.blur(); };
search.onblur = () => setTimeout(() => { results.hidden = true; search.value = ''; }, 180);
const tip = $('#tip');
function showTip(e) {
  const t = e.target.closest ? e.target : e.target.parentElement;
  const og = t?.closest?.('[data-og]'), gEl = og ? null : t?.closest?.('[data-gi],[data-gx]');
  const el = og || gEl || t?.closest?.('[data-tip]');
  if (!el) { tip.hidden = true; return; }
  if (og) {
    const rep = viewPlayer.rep, x = rep?.games[Number(og.dataset.og)];
    if (!x || !x.top.length) { tip.hidden = true; return; }
    const solo = rep.bucket === 'QB';
    tip.innerHTML = `<div class="gc-h"><b>${esc(new Date(x.date).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))}</b><span>${x.home ? `${esc(x.vs)} at ${esc(rep.opp)}` : `${esc(rep.opp)} at ${esc(x.vs)}`}</span></div><ul class="gc-n plainlist">${x.top.slice(0, solo ? 1 : 3).map((p) => `<li><b>${f1(p.v)}</b> ${esc(p.name)}</li>`).join('')}</ul>${solo || x.top.length < 2 ? '' : `<div class="gc-s">${esc(T(rep.label))} combined: ${f1(x.total)}</div>`}`;
    tip.classList.add('wide');
  } else if (gEl && S.h) {
    const [group, pid, mk, ln] = (gEl.closest('[data-gp]')?.dataset.gp || '').split('|');
    const p = S.h.players[group]?.get(pid);
    const list = p ? D.relevantGames(S.h, p, mk) : [];
    const x = gEl.dataset.gx !== undefined ? list.find((y) => String(y.gi) === gEl.dataset.gx) : list[Number(gEl.dataset.gi)];
    if (!x) { tip.hidden = true; return; }
    const c = D.gameContext(S.h, p, mk, x, ln === '' ? null : Number(ln));
    tip.innerHTML = `<div class="gc-h"><b>${esc(new Date(c.date).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))} ${ha(c.home, c.opp)}</b><span>${esc(c.result)}</span></div><div class="gc-v"><b class="${c.outcome || ''}">${f1(c.value)}</b> ${esc(T(c.label))}${c.outcome ? ` <span class="tag ${c.outcome === 'over' ? 'o' : c.outcome === 'under' ? 'u' : 'ref'}">${c.outcome === 'push' ? 'Tie' : c.outcome} ${c.line}</span>` : ''}</div><div class="gc-s">${c.statLine.map(esc).join(' · ')}</div>${c.notes.length ? `<ul class="gc-n">${c.notes.map((n) => `<li>${esc(plain(n))}</li>`).join('')}</ul>` : ''}`;
    tip.classList.add('wide');
  } else { tip.textContent = el.dataset.tip; tip.classList.remove('wide'); }
  tip.hidden = false;
  const x = Math.max(8, Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)), y = e.clientY + 18 + tip.offsetHeight > innerHeight ? Math.max(8, e.clientY - tip.offsetHeight - 10) : e.clientY + 18;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
document.addEventListener('mousemove', showTip);
// Touch screens have no hover: a tap opens the same card, and the next tap elsewhere closes it.
document.addEventListener('click', (e) => { if (window.matchMedia('(hover: none)').matches) setTimeout(() => showTip(e), 0); });
document.addEventListener('scroll', () => { tip.hidden = true; }, { passive: true, capture: true });

let meAt = Date.now();
async function refresh() {
  // Every ten minutes, also ask who we are: a trial or a promo can run out while the page is open.
  if (A.isBackend() && Date.now() - meAt > 600000 && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) { meAt = Date.now(); A.refresh().catch(() => {}); }
  try {
    const meta = await D.loadMeta();
    const changed = meta.generatedAt !== S.meta?.generatedAt;
    S.meta = meta;
    if (changed && S.league) {
      const gamesChanged = meta.leagues[S.league]?.lastGame !== S.h?.games.at(-1)?.d;
      S.live = await D.loadLive(S.league, true);
      if (gamesChanged) S.h = await D.loadHistory(S.league, true);
      // Do not yank the page out from under someone typing or reading the open tray.
      if (!['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) S.render?.();
    }
  } catch { /* offline: keep what we have */ }
  freshness();
}
setInterval(refresh, 60000);
setInterval(freshness, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
document.addEventListener('click', (ev) => { const a = ev.target.closest('a[data-back]'); if (a) { ev.preventDefault(); goBack(); } });
window.addEventListener('hashchange', route);
route();

// Installed-app support (Add to Home Screen). Only on a real https site of its own: not in a
// preview frame and not on a local file, where a service worker cannot run.
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  let framed = true;
  try { framed = window.top !== window; } catch { framed = true; }
  if (!framed) navigator.serviceWorker.register('sw.js').catch(() => {});
}
