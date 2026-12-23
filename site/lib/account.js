// Accounts and tiers. Holds the session (`me`), talks to the PHP API under api/, and tells the
// views when something changed. No DOM in here.
//
// Two modes. STATIC: there is no backend (local server, static preview). Nothing is locked and
// no account screens exist. BACKEND: api/me.php answered with backend:1, so data comes from
// api/data.php and the tiers below apply. The server is what withholds premium data; this
// module only decides what the screens say.

const state = { me: null, backend: false, ready: false, booting: null };
const subs = new Set();

/** An API failure the screens can show: `code` is the contract's snake_case code, `message` is for the user. */
export class ApiError extends Error {
  constructor(code, message, status = 0) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; }
}

const NETWORK = 'Could not reach the server. Check your connection and try again.';
const BROKEN = 'The server sent an answer this page could not read. Try again in a minute.';

/** A me.php body from a live backend, as opposed to a 404 page or a PHP file served as text. */
export const isMeBody = (b) => Boolean(b) && typeof b === 'object' && b.ok === true && b.backend === 1 && typeof b.access === 'object' && b.access !== null;

/**
 * Call the API. With a body: POST JSON carrying the X-SSP header. Without: GET.
 * Returns the parsed body when ok is true. Throws ApiError otherwise.
 */
export async function api(path, body, { signal } = {}) {
  let res;
  const post = body !== undefined;
  try {
    res = await fetch(path, {
      method: post ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal,
      headers: post ? { 'Content-Type': 'application/json', 'X-SSP': '1' } : undefined,
      body: post ? JSON.stringify(body) : undefined,
    });
  } catch { throw new ApiError('network', NETWORK); }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!data || typeof data !== 'object') throw new ApiError('bad_response', BROKEN, res.status);
  if (data.ok !== true) {
    const e = data.error && typeof data.error === 'object' ? data.error : {};
    throw new ApiError(typeof e.code === 'string' ? e.code : 'error', typeof e.message === 'string' && e.message ? e.message : 'Something went wrong. Try again.', res.status);
  }
  return data;
}

// ---------- state ----------
export const isBackend = () => state.backend;
export const isReady = () => state.ready;
export const me = () => state.me;
export const user = () => state.me?.user || null;
export const access = () => state.me?.access || null;
export const plan = () => state.me?.plan || null;
/** Premium, or static mode, where nothing is locked. */
export const isPremium = () => !state.backend || state.me?.access?.tier === 'premium';
/** Backend mode and not premium: the only case in which anything is locked. */
export const isFree = () => state.backend && state.me?.access?.tier !== 'premium';

/** Listen for session changes. fn({ tierChanged, userChanged, me }). Returns the unsubscribe function. */
export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
const sig = (m) => `${m?.user?.id ?? ''}|${m?.access?.tier ?? ''}`;

// The last session this browser saw. Kept so the installed app still opens with no signal, and so a
// slow connection does not send a site that has the backend down the no-backend path (where the
// data files do not exist). It only decides what the screens say: the server decides what data
// each request gets, whatever is stored here.
const KEEP = 'sspMe';
const box = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const remember = (body) => { try { box()?.setItem(KEEP, JSON.stringify(body)); } catch { /* private mode */ } };
const forget = () => { try { box()?.removeItem(KEEP); } catch { /* private mode */ } };
function recall() { try { const b = JSON.parse(box()?.getItem(KEEP) || 'null'); return isMeBody(b) ? b : null; } catch { return null; } }

/** Take a me.php body (from me, login, register, reset, claim or redeem) as the new session. */
export function adopt(body) {
  if (!isMeBody(body)) return false;
  const before = state.me;
  state.me = body; state.backend = true;
  remember(body);
  if (before && JSON.stringify(before) === JSON.stringify(body)) return true; // nothing changed, nobody to tell
  const ev = { me: body, tierChanged: sig(before) !== sig(body), userChanged: (before?.user?.id ?? null) !== (body.user?.id ?? null) };
  for (const fn of [...subs]) { try { fn(ev); } catch (e) { console.error(e); } }
  return true;
}

/**
 * Find out which mode this is. Asked once at startup, with a short timeout: a slow or missing
 * backend must not hold up a site that also runs without one.
 *
 * An answer that is not a session (a 404, a PHP file served as text) means there is no backend.
 * No answer at all (offline, timed out, server error) settles nothing, so the last session this
 * browser saw is used if there is one. `again` asks once more, for a caller that found the
 * no-backend path does not work here.
 */
export function init({ timeout = 3500, again = false } = {}) {
  if (state.booting && !(again && !state.backend)) return state.booting;
  state.booting = (async () => {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeout) : null;
    let answered = false;
    try {
      const res = await fetch('api/me.php', { credentials: 'same-origin', cache: 'no-store', signal: ctl?.signal });
      answered = res.status < 500;
      const body = res.ok ? await res.json() : null;
      if (isMeBody(body)) { state.me = body; state.backend = true; remember(body); }
    } catch { /* no backend, or no answer */ }
    if (timer) clearTimeout(timer);
    if (!state.backend) {
      if (answered) forget();
      else { const last = recall(); if (last) { state.me = last; state.backend = true; } }
    }
    state.ready = true;
    return state.backend;
  })();
  return state.booting;
}

/** Ask the server who we are again. sync:true also has it check the subscription with Stripe. */
export async function refresh({ sync = false } = {}) {
  if (!state.backend) return null;
  const body = await api(`api/me.php${sync ? '?sync=1' : ''}`);
  adopt(body);
  return state.me;
}

export async function signOut() {
  await api('api/logout.php', {});
  // The server has forgotten the session. If asking who we are now fails, do not keep showing the old one.
  try { await refresh(); } catch {
    adopt({ ...state.me, user: null, adminClaimOpen: false, access: { tier: 'free', reason: 'none', until: null, trialUsed: false, trialEndsAt: null, compUntil: null, lifetime: false, sub: null, pendingDiscount: null } });
  }
}

// ---------- what the screens say (pure) ----------
const DAY = 86400000;
const SLACK = 10 * 60000;
/**
 * Whole days left until `iso`, counting a started day as a day. 0 when it has passed.
 * The end time comes from the server's clock and `now` from this device's, so a few minutes are
 * forgiven: a 7-day trial that just began must not read "8 days" on a phone whose clock runs slow.
 */
export function daysLeft(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || t <= now) return 0;
  return Math.max(1, Math.ceil((t - now - SLACK) / DAY));
}
/** Days left in the free trial: never more than the trial is long. */
export function trialDaysLeft(m, now = Date.now()) {
  const a = m?.access, n = daysLeft(a?.until || a?.trialEndsAt, now), cap = m?.plan?.trialDays;
  return cap > 0 ? Math.min(n, cap) : n;
}
const days = (n) => (n <= 1 ? 'Last Day' : `${n} Days Left`);
const SUB_OK = ['active', 'trialing', 'past_due'];
export const hasSubscription = (m) => Boolean(m?.access?.sub && SUB_OK.includes(m.access.sub.status));

/** The header badge for a signed-in user: { label, tone } where tone is 'premium', 'trial', 'warn' or 'free'. */
export function planBadge(m, now = Date.now()) {
  const a = m?.access;
  if (!a || a.tier !== 'premium') return { label: 'Free', tone: 'free' };
  if (a.reason === 'trial') return { label: `Trial · ${days(trialDaysLeft(m, now))}`, tone: 'trial' };
  if (a.reason === 'subscription' && a.sub?.status === 'past_due') return { label: 'Payment Issue', tone: 'warn' };
  if (a.reason === 'promo' && !a.lifetime && a.until && daysLeft(a.until, now) <= 14) return { label: `Premium · ${days(daysLeft(a.until, now))}`, tone: 'premium' };
  return { label: 'Premium', tone: 'premium' };
}

/**
 * The one call to action for someone who is not premium.
 * Signed out: start the trial (when the owner offers one), on the sign-up screen. Signed in: upgrade.
 * An account's trial starts when the account is made and cannot be started later, so a signed-in
 * user is never told to start one. Upgrade always opens Pricing: it says what Premium costs and
 * how to get it today, whether or not card payments are switched on.
 */
export function cta(m) {
  if (!m?.user) {
    const trial = (m?.plan?.trialDays ?? 0) > 0;
    return { kind: trial ? 'trial' : 'join', label: trial ? 'Start Free Trial' : 'Create Account', href: '#/account' };
  }
  return { kind: 'upgrade', label: 'Upgrade', href: '#/pricing' };
}

/** Free in backend mode: which slate games have their lines withheld. Set of game ids. */
export function lockedGames(live) {
  const a = live?.access;
  if (!a || a.tier !== 'free') return new Set();
  const free = new Set((a.freeGameIds || []).map(String));
  const out = new Set((a.lockedGameIds || []).map(String));
  // Every game that is not final and not a free game is locked, whether or not its lines were posted yet.
  for (const g of live.slate || []) if (g.state !== 'post' && !free.has(String(g.id))) out.add(String(g.id));
  for (const id of free) out.delete(id);
  return out;
}
/**
 * Is this game withheld from a free visitor? `locked` is lockedGames(live).
 * A game that is only on the schedule past the slate (`upcoming: true`, see nextGameFor) has no
 * sportsbook lines yet, so its rows are reference-line research, which free visitors could already
 * see for players with no game on the slate. It is not locked; it becomes a slate game (free or
 * locked) once the slate reaches it.
 */
export function gameIsLocked(live, game, locked = lockedGames(live)) {
  if (!game) return false;
  if (game.upcoming) return false;
  return locked.has(String(game.id));
}
/** The free games that are still on the slate, soonest first. */
export function freeGames(live) {
  const ids = new Set((live?.access?.freeGameIds || []).map(String));
  return (live?.slate || []).filter((g) => ids.has(String(g.id)) && g.state !== 'post').sort((x, y) => String(x.date).localeCompare(String(y.date)));
}

/** "4.99" or "$4.99" to 499. Null when it is not a price. */
export function dollarsToCents(v) {
  const m = String(v ?? '').trim().replace(/^\$/, '').match(/^(\d{1,6})(?:\.(\d{1,2}))?$/);
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : null;
}
export const centsToDollars = (c) => (Number.isFinite(Number(c)) ? (Number(c) / 100).toFixed(2) : '');

/** Only follow a checkout or billing link that is a web address. */
export function safeUrl(url, base = (typeof location !== 'undefined' ? location.href : 'https://localhost/')) {
  try { const u = new URL(String(url), base); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch { return null; }
}

/** Test hook: put the module back to its first state. */
export function _reset() { state.me = null; state.backend = false; state.ready = false; state.booting = null; subs.clear(); }
