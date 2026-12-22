import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../site/lib/account.js';
import { dataUrl, useBackend } from '../site/lib/data.js';
import { planSummary } from '../site/views/account.js';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const at = (days) => new Date(NOW + days * 86400000).toISOString();
const me = (access = {}, user = { id: 7, email: 'a@example.test', admin: false, createdAt: at(-1) }, extra = {}) => ({
  ok: true, backend: 1, user,
  access: { tier: 'free', reason: 'none', until: null, trialUsed: false, trialEndsAt: null, compUntil: null, lifetime: false, sub: null, pendingDiscount: null, ...access },
  plan: { priceCents: 499, priceLabel: '$4.99', interval: 'month', trialDays: 7, paymentsOn: true },
  free: { gamesPerLeague: 1 }, supportEmail: null, adminClaimOpen: false, ...extra,
});
const visitor = (extra) => me({}, null, extra);

/** Answer fetch from a table of [status, body] by path; body may be a string (not JSON) or an Error to throw. */
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (path, opts = {}) => {
    calls.push({ path, opts });
    const hit = routes[String(path).split('?')[0]];
    if (!hit || hit instanceof Error) throw hit || new TypeError('network down');
    const [status, body] = typeof hit === 'function' ? hit(path, opts) : hit;
    return { ok: status >= 200 && status < 300, status, json: async () => { if (typeof body === 'string') throw new SyntaxError('not json'); return body; } };
  };
  return calls;
}

test('static mode: a missing, broken or non-backend me.php locks nothing', async () => {
  for (const routes of [{}, { 'api/me.php': [404, 'not found'] }, { 'api/me.php': [200, '<?php echo 1;'] }, { 'api/me.php': [200, { ok: true }] }, { 'api/me.php': [200, { ok: true, backend: 0, access: {} }] }, { 'api/me.php': [500, { ok: false }] }]) {
    A._reset(); stubFetch(routes);
    assert.equal(await A.init(), false);
    assert.equal(A.isBackend(), false);
    assert.equal(A.isPremium(), true, 'static mode is fully unlocked');
    assert.equal(A.isFree(), false);
    assert.equal(A.isReady(), true);
  }
});

test('backend mode: me.php with backend:1 switches the mode on, once', async () => {
  A._reset();
  const calls = stubFetch({ 'api/me.php': [200, visitor()] });
  assert.equal(await A.init(), true);
  await A.init();
  assert.equal(calls.length, 1, 'asked only once');
  assert.equal(calls[0].opts.credentials, 'same-origin');
  assert.equal(A.isBackend(), true);
  assert.equal(A.isPremium(), false);
  assert.equal(A.isFree(), true);
  assert.equal(A.user(), null);
});

test('no answer from me.php: the last session this browser saw decides the mode', async () => {
  const kept = new Map();
  globalThis.localStorage = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
  try {
    // First visit, offline: nothing is known, so the no-backend path.
    A._reset(); stubFetch({});
    assert.equal(await A.init(), false);
    // A good answer is kept.
    A._reset(); stubFetch({ 'api/me.php': [200, me({ tier: 'premium', reason: 'trial', until: at(5) })] });
    assert.equal(await A.init(), true);
    assert.equal(kept.size, 1);
    // Offline (or timed out) on the next visit: still the backend site, with the session last seen.
    A._reset(); stubFetch({});
    assert.equal(await A.init(), true);
    assert.equal(A.isBackend(), true);
    assert.equal(A.isPremium(), true);
    assert.equal(A.user().email, 'a@example.test');
    // A server error settles nothing either.
    A._reset(); stubFetch({ 'api/me.php': [503, 'down'] });
    assert.equal(await A.init(), true);
    // Signing out replaces what is kept, so the next offline visit is signed out.
    stubFetch({ 'api/logout.php': [200, { ok: true }], 'api/me.php': [200, visitor()] });
    await A.signOut();
    A._reset(); stubFetch({});
    assert.equal(await A.init(), true);
    assert.equal(A.user(), null);
    assert.equal(A.isFree(), true);
    // A clear "there is no backend here" forgets it.
    A._reset(); stubFetch({ 'api/me.php': [404, 'not found'] });
    assert.equal(await A.init(), false);
    assert.equal(kept.size, 0);
    A._reset(); stubFetch({});
    assert.equal(await A.init(), false);
  } finally { delete globalThis.localStorage; }
});

test('init({ again }): a timed-out check can be asked once more', async () => {
  A._reset(); stubFetch({});
  assert.equal(await A.init(), false);
  const calls = stubFetch({ 'api/me.php': [200, visitor()] });
  assert.equal(await A.init(), false, 'a plain second call does not ask again');
  assert.equal(calls.length, 0);
  assert.equal(await A.init({ again: true }), true);
  assert.equal(A.isBackend(), true);
  await A.init({ again: true });
  assert.equal(calls.length, 1, 'once it is the backend, it is not asked again');
});

test('api(): POST carries the X-SSP header and JSON; errors carry code, message and status', async () => {
  A._reset();
  const calls = stubFetch({
    'api/login.php': [401, { ok: false, error: { code: 'bad_credentials', message: 'That email and password do not match.' } }],
    'api/logout.php': [200, { ok: true }],
    'api/weird.php': [200, 'oops'],
    'api/empty.php': [500, { ok: false }],
  });
  await assert.rejects(A.api('api/login.php', { email: 'a', password: 'b' }), (e) => e instanceof A.ApiError && e.code === 'bad_credentials' && e.status === 401 && /do not match/.test(e.message));
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['X-SSP'], '1');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { email: 'a', password: 'b' });
  assert.deepEqual(await A.api('api/logout.php', {}), { ok: true });
  assert.equal(calls[1].opts.body, '{}');
  await assert.rejects(A.api('api/weird.php'), (e) => e.code === 'bad_response');
  assert.equal(calls[2].opts.method, 'GET');
  assert.equal(calls[2].opts.headers, undefined, 'a GET sends no X-SSP header');
  await assert.rejects(A.api('api/empty.php', {}), (e) => e.code === 'error' && e.message.length > 0);
  await assert.rejects(A.api('api/gone.php', {}), (e) => e.code === 'network');
});

test('adopt(): tells listeners when the tier or the user changes, and stays quiet when nothing did', () => {
  A._reset();
  const seen = [];
  A.subscribe((ev) => seen.push([ev.tierChanged, ev.userChanged]));
  assert.equal(A.adopt({ ok: true }), false, 'not a me body');
  assert.equal(A.adopt(visitor()), true);
  A.adopt(visitor());
  assert.equal(seen.length, 1, 'same body twice: one notice');
  A.adopt(me({ tier: 'premium', reason: 'trial', until: at(7), trialUsed: true }));
  assert.deepEqual(seen.at(-1), [true, true]);
  assert.equal(A.isPremium(), true);
  A.adopt(me({ tier: 'premium', reason: 'promo', until: at(30), trialUsed: true }));
  assert.deepEqual(seen.at(-1), [false, false], 'still premium, same user');
  A.adopt(me({ trialUsed: true }));
  assert.deepEqual(seen.at(-1), [true, false]);
  assert.equal(A.isFree(), true);
});

test('signOut(): shows a signed-out session even when the follow-up me.php fails', async () => {
  A._reset();
  A.adopt(me({ tier: 'premium', reason: 'trial', until: at(3) }));
  stubFetch({ 'api/logout.php': [200, { ok: true }] }); // me.php is unreachable
  await A.signOut();
  assert.equal(A.user(), null);
  assert.equal(A.isFree(), true);
});

test('daysLeft and the header badge', () => {
  assert.equal(A.daysLeft(at(7), NOW), 7);
  assert.equal(A.daysLeft(at(6.2), NOW), 7, 'a started day counts');
  assert.equal(A.daysLeft(at(-1), NOW), 0);
  assert.equal(A.daysLeft('nonsense', NOW), 0);
  assert.equal(A.daysLeft(at(7) , NOW - 120000), 7, 'a device clock two minutes slow does not add a day');
  assert.equal(A.daysLeft(new Date(NOW + 60000).toISOString(), NOW), 1, 'a minute left is still the last day');
  // The server says 7 days and 3 hours (this device's clock is 3 hours slow): a 7-day trial never reads 8.
  assert.equal(A.trialDaysLeft(me({ tier: 'premium', reason: 'trial', until: at(7.125) }), NOW), 7);
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'trial', until: at(7.125) }), NOW).label, 'Trial · 7 Days Left');
  assert.deepEqual(A.planBadge(me({ tier: 'premium', reason: 'trial', until: at(6), trialUsed: true }), NOW), { label: 'Trial · 6 Days Left', tone: 'trial' });
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'trial', until: at(0.4) }), NOW).label, 'Trial · Last Day');
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'subscription', sub: { status: 'active', renewsAt: at(20), cancelAtPeriodEnd: false } }), NOW).label, 'Premium');
  assert.deepEqual(A.planBadge(me({ tier: 'premium', reason: 'subscription', sub: { status: 'past_due', renewsAt: null, cancelAtPeriodEnd: false } }), NOW), { label: 'Payment Issue', tone: 'warn' });
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'promo', until: at(5), compUntil: at(5) }), NOW).label, 'Premium · 5 Days Left');
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'promo', until: at(60) }), NOW).label, 'Premium');
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'promo', lifetime: true }), NOW).label, 'Premium');
  assert.equal(A.planBadge(me({ tier: 'premium', reason: 'admin' }), NOW).label, 'Premium');
  assert.deepEqual(A.planBadge(me({ trialUsed: true }), NOW), { label: 'Free', tone: 'free' });
});

test('the call to action: a signed-in user is never told to start a trial', () => {
  assert.equal(A.cta(visitor()).label, 'Start Free Trial');
  assert.equal(A.cta(visitor()).kind, 'trial');
  assert.equal(A.cta(null).kind, 'join', 'no plan known: no trial promised');
  const noTrial = visitor(); noTrial.plan.trialDays = 0;
  assert.equal(A.cta(noTrial).label, 'Create Account');
  for (const m of [me({ trialUsed: true }), me({ trialUsed: false })]) {
    assert.equal(A.cta(m).kind, 'upgrade');
    assert.doesNotMatch(A.cta(m).label, /trial/i);
  }
});

test('hasSubscription follows the access rule', () => {
  for (const status of ['active', 'trialing', 'past_due']) assert.equal(A.hasSubscription(me({ sub: { status } })), true);
  for (const status of ['canceled', 'incomplete', 'unpaid']) assert.equal(A.hasSubscription(me({ sub: { status } })), false);
  assert.equal(A.hasSubscription(me()), false);
  assert.equal(A.hasSubscription(null), false);
});

test('lockedGames and freeGames read the access block of a live file', () => {
  const slate = [{ id: '1', date: '2026-12-21T18:00Z', state: 'post' }, { id: '2', date: '2026-12-22T00:00Z', state: 'in' }, { id: '3', date: '2026-12-22T01:00Z', state: 'pre' }, { id: '4', date: '2026-12-22T03:00Z', state: 'pre' }, { id: '5', date: '2026-12-23T00:00Z', state: 'pre' }];
  assert.equal(A.lockedGames({ slate }).size, 0, 'static mode file: nothing locked');
  assert.equal(A.lockedGames({ slate, access: { tier: 'premium' } }).size, 0);
  const live = { slate, access: { tier: 'free', freeGameIds: ['1', '2', '5'], lockedGameIds: ['3'] } };
  // 4 has no lines posted yet, so the server did not list it, but it is not a free game either.
  assert.deepEqual([...A.lockedGames(live)].sort(), ['3', '4']);
  assert.deepEqual(A.freeGames(live).map((g) => g.id), ['2', '5'], 'finished free games are left out, soonest first');
  assert.deepEqual([...A.lockedGames({ slate, access: { tier: 'free', freeGameIds: [], lockedGameIds: [] } })].sort(), ['2', '3', '4', '5'], 'no free game: every open game is locked');
  assert.equal(A.lockedGames(null).size, 0);
});

test('money: dollars to cents and back', () => {
  assert.equal(A.dollarsToCents('4.99'), 499);
  assert.equal(A.dollarsToCents('$5'), 500);
  assert.equal(A.dollarsToCents(' 5.5 '), 550);
  assert.equal(A.dollarsToCents('0.07'), 7);
  assert.equal(A.dollarsToCents('19.99'), 1999);
  for (const bad of ['', 'abc', '4.999', '-1', '1,50', '1e3', null]) assert.equal(A.dollarsToCents(bad), null);
  assert.equal(A.centsToDollars(499), '4.99');
  assert.equal(A.centsToDollars(500), '5.00');
});

test('safeUrl only passes web addresses', () => {
  assert.equal(A.safeUrl('https://checkout.stripe.com/c/pay/x', 'https://site.test/'), 'https://checkout.stripe.com/c/pay/x');
  assert.equal(A.safeUrl('/api/x.php', 'https://site.test/'), 'https://site.test/api/x.php');
  assert.equal(A.safeUrl('javascript:alert(1)', 'https://site.test/'), null);
  assert.equal(A.safeUrl('data:text/html,hi', 'https://site.test/'), null);
  assert.equal(A.safeUrl(undefined, 'https://site.test/'), 'https://site.test/undefined');
});

test('data paths: files from data/ in static mode, from api/data.php with the backend', () => {
  useBackend(false);
  assert.equal(dataUrl('meta'), 'data/meta.json');
  assert.equal(dataUrl('nba-live'), 'data/nba-live.json');
  useBackend(true);
  assert.equal(dataUrl('meta'), 'api/data.php?f=meta');
  assert.equal(dataUrl('nba-live'), 'api/data.php?f=nba-live');
  useBackend(false);
});

test('planSummary says what the plan is and when it ends', () => {
  const fmt = (iso) => iso.slice(0, 10), text = (m) => planSummary(m, NOW, fmt).lines.join(' ');
  assert.match(text(me({ tier: 'premium', reason: 'trial', until: at(6), trialUsed: true })), /6 days left, until 2026-12-28.*nothing is charged/);
  assert.equal(planSummary(me({ tier: 'premium', reason: 'trial', until: at(6) }), NOW, fmt).title, 'Premium Trial');
  assert.match(text(me({ tier: 'premium', reason: 'trial', until: at(0.5) })), /^1 day left/);
  assert.match(text(me({ tier: 'premium', reason: 'subscription', sub: { status: 'active', renewsAt: at(20), cancelAtPeriodEnd: false } })), /\$4\.99 a month\. Renews 2027-01-11\./);
  assert.match(text(me({ tier: 'premium', reason: 'subscription', until: at(20), sub: { status: 'active', renewsAt: at(20), cancelAtPeriodEnd: true } })), /will not renew\. Premium stays on until 2027-01-11/);
  // What the server really sends for a canceled subscription: no renewal date, the end of the paid period in `until` and `sub.periodEnd`.
  assert.match(text(me({ tier: 'premium', reason: 'subscription', until: at(12), sub: { status: 'active', renewsAt: null, periodEnd: at(12), cancelAtPeriodEnd: true } })), /will not renew\. Premium stays on until 2027-01-03/);
  assert.match(text(me({ tier: 'premium', reason: 'subscription', until: null, sub: { status: 'active', renewsAt: null, periodEnd: at(12), cancelAtPeriodEnd: true } })), /stays on until 2027-01-03/);
  assert.match(text(me({ tier: 'premium', reason: 'subscription', sub: { status: 'past_due', renewsAt: null, cancelAtPeriodEnd: false } })), /payment did not go through/);
  assert.match(text(me({ tier: 'premium', reason: 'promo', until: at(30), compUntil: at(30) })), /promo code\. 30 days left, until 2027-01-21/);
  assert.match(text(me({ tier: 'premium', reason: 'promo', lifetime: true })), /Lifetime/);
  assert.match(text(me({ tier: 'premium', reason: 'admin' })), /Owner access/);
  assert.match(text(me({ trialUsed: true })), /trial has ended/);
  assert.doesNotMatch(text(me({ trialUsed: false })), /trial/i);
});
