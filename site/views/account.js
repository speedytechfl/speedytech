// Account pages: sign in / create account, the signed-in account page, pricing, password reset.
// Only reached with the accounts backend. Everything the server or the user typed goes through
// ctx.esc before it is put in markup; messages are set with textContent.
import * as A from '../lib/account.js';
import { themePicker } from './theme.js';

// Survives re-renders: the page is redrawn whenever the session changes.
const st = { email: '', flash: null, paid: null, promo: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const date = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' }); };
const cap = (s) => String(s || '').replace(/^./, (c) => c.toUpperCase());
/** "$4.99 / Month" */
const price = (pl) => `${pl?.priceLabel || ''} / ${cap(pl?.interval || 'month')}`;
const dayWord = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;

/**
 * Wire a form: Enter submits, the button is off while the request is out, and the server's own
 * message is shown under it. `run(fields)` returns a success line (or nothing) and throws to fail.
 */
export function bindForm(form, run) {
  if (!form) return;
  const btn = form.querySelector('button[type=submit]'), msg = form.querySelector('.fmsg');
  const say = (text, cls) => { if (!msg) return; msg.textContent = text; msg.className = `fmsg${cls ? ` ${cls}` : ''}`; };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    const was = btn.textContent;
    btn.disabled = true; btn.setAttribute('aria-busy', 'true'); say('', '');
    try {
      const ok = await run(Object.fromEntries(new FormData(form)), btn);
      if (ok && form.isConnected) say(ok, 'ok');
    } catch (err) {
      say(err?.message || 'Something went wrong. Try again.', 'err');
    } finally {
      if (form.isConnected) { btn.removeAttribute('aria-busy'); btn.textContent = was; btn.disabled = form.dataset.locked === '1'; }
    }
  });
}
const need = (cond, message) => { if (!cond) throw new Error(message); };
const field = (id, label, attrs, hint = '') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" ${attrs}>${hint ? `<small class="hint">${hint}</small>` : ''}</div>`;

/** What the Plan section says: { title, lines[], tone }. Pure, so it can be tested. */
export function planSummary(m, now = Date.now(), fmt = date) {
  const a = m?.access || {}, pl = m?.plan || {}, freeLine = (m?.free?.gamesPerLeague ?? 1) > 0 ? 'The free plan keeps one game per league each day, plus Track Record, Injuries and Games.' : 'The free plan keeps Track Record, Injuries and Games.';
  if (a.tier !== 'premium') return { title: 'Free', tone: 'free', lines: [a.trialUsed ? 'Your free trial has ended.' : 'You are on the free plan.', freeLine] };
  if (a.reason === 'admin') return { title: 'Premium', tone: 'premium', lines: ['Owner access. Admin accounts always have Premium.'] };
  if (a.reason === 'subscription') {
    const s = a.sub || {}, on = s.renewsAt ? fmt(s.renewsAt) : '';
    if (s.status === 'past_due') return { title: 'Premium', tone: 'warn', lines: ['The last payment did not go through. Update your card in Manage Billing to keep Premium.'] };
    // A canceled subscription has no renewal date: the server gives the end of the paid period instead.
    const end = a.until || s.periodEnd || s.renewsAt;
    if (s.cancelAtPeriodEnd) return { title: 'Premium', tone: 'premium', lines: [`Your subscription is canceled and will not renew.${end ? ` Premium stays on until ${fmt(end)}.` : ''}`] };
    return { title: 'Premium', tone: 'premium', lines: [`${pl.priceLabel || ''} a ${pl.interval || 'month'}.${on ? ` Renews ${on}.` : ''} Cancel any time in Manage Billing.`] };
  }
  if (a.reason === 'promo') {
    if (a.lifetime) return { title: 'Premium', tone: 'premium', lines: ['Lifetime access from a promo code. Nothing to pay.'] };
    const end = a.until || a.compUntil, n = A.daysLeft(end, now);
    return { title: 'Premium', tone: 'premium', lines: [`From a promo code. ${cap(dayWord(n))} left${end ? `, until ${fmt(end)}` : ''}.`, 'No card on file, so nothing is charged when it ends.'] };
  }
  const end = a.until || a.trialEndsAt, n = A.trialDaysLeft(m, now);
  return { title: 'Premium Trial', tone: 'trial', lines: [`${cap(dayWord(n))} left${end ? `, until ${fmt(end)}` : ''}.`, 'No card on file, so nothing is charged when it ends. The account then moves to the free plan.'] };
}

// ---------- after Stripe Checkout: #/account?paid=1 ----------
async function finishPaid(ctx) {
  st.paid = 'wait';
  // Drop ?paid=1 from the address so a reload does not start this again.
  try { history.replaceState(null, '', '#/account'); } catch { /* not allowed here */ }
  const done = () => A.hasSubscription(A.me());
  try { await A.refresh({ sync: true }); } catch { /* keep trying below */ }
  // Every 2 seconds for up to 30: the webhook from Stripe usually lands within a few.
  for (let i = 0; i < 15 && !done(); i++) { await sleep(2000); try { await A.refresh(); } catch { /* next round */ } }
  st.paid = done() ? 'ok' : 'slow';
  ctx.rerender();
}
const paidNote = () => (st.paid === 'wait' ? '<div class="notice wait" role="status"><i class="spin"></i><div><b>Finishing your subscription…</b><span>This takes a few seconds. Keep this page open.</span></div></div>'
  : st.paid === 'ok' ? '<div class="notice ok" role="status"><div><b>You are subscribed.</b><span>Premium is on for every league. Manage or cancel it any time under Plan.</span></div></div>'
  : st.paid === 'slow' ? '<div class="notice warn" role="status"><div><b>Still processing.</b><span>Stripe has not confirmed the subscription to us yet. Refresh this page in a minute.</span></div></div>' : '');

// ---------- #/account ----------
export function renderAccount(el, ctx) {
  const { query } = ctx, u = A.user();
  if (ctx.fresh && st.paid !== 'wait') st.paid = null; // a new visit starts clean; a redraw keeps what the last check found
  if (query.get('paid') === '1' && u && !st.paid) finishPaid(ctx);
  if (u) signedIn(el, ctx); else signedOut(el, ctx);
}

function signedOut(el, ctx) {
  const { esc, query } = ctx, pl = A.plan() || {}, trial = (pl.trialDays ?? 0) > 0;
  const tab = query.get('tab') === 'signin' ? 'signin' : 'create';
  const flash = st.flash; st.flash = null;
  const fine = `<p class="fine">By creating an account you agree to the <a class="link" href="#/terms">Terms</a> and the <a class="link" href="#/privacy">Privacy</a> page. You must be 21 or older. This is a research tool, not betting advice.</p>`;
  el.innerHTML = `<div class="auth">
    ${flash ? `<div class="notice ok" role="status"><div><b>${esc(flash)}</b></div></div>` : ''}
    ${query.get('paid') === '1' ? '<div class="notice warn" role="status"><div><b>Sign in to see your subscription.</b></div></div>' : ''}
    <div class="acard">
      <div class="atabs" role="tablist" aria-label="Account"><button type="button" role="tab" id="tab-create" aria-controls="pane" aria-selected="${tab === 'create'}" data-tab="create">Create Account</button><button type="button" role="tab" id="tab-signin" aria-controls="pane" aria-selected="${tab === 'signin'}" data-tab="signin">Sign In</button></div>
      <div id="pane" role="tabpanel" aria-labelledby="tab-${tab}">
      ${tab === 'create' ? `<form class="form" id="f-create" novalidate>
        <div><h1>${trial ? 'Start Your Free Trial' : 'Create Your Account'}</h1><p class="lead">${trial ? `${dayWord(pl.trialDays)} of Premium, free. No card needed. When it ends the account stays open on the free plan.` : 'An account is free. No card needed.'}</p></div>
        ${field('c-email', 'Email', `name="email" type="email" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required value="${esc(st.email)}"`)}
        ${field('c-pass', 'Password', 'name="password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required', 'At least 8 characters.')}
        <button type="submit" class="btn primary big">${trial ? 'Start Free Trial' : 'Create Account'}</button>
        <p class="fmsg" role="alert"></p>
        ${fine}
      </form>` : `<form class="form" id="f-signin" novalidate>
        <div><h1>Sign In</h1><p class="lead">Welcome back.</p></div>
        ${field('s-email', 'Email', `name="email" type="email" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required value="${esc(st.email)}"`)}
        ${field('s-pass', 'Password', 'name="password" type="password" autocomplete="current-password" maxlength="200" required')}
        <button type="submit" class="btn primary big">Sign In</button>
        <p class="fmsg" role="alert"></p>
        <p class="fine">Forgot your password? ${pl && A.me()?.supportEmail ? `Write to <a class="link" href="mailto:${esc(A.me().supportEmail)}">${esc(A.me().supportEmail)}</a> from the address on your account and we will send a reset link.` : 'Contact support from the address on your account for a reset link.'}</p>
      </form>`}
      </div>
    </div>
    <p class="auth-foot"><a class="link" href="#/pricing">Compare Free and Premium</a></p>
  </div>`;
  el.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { if (b.dataset.tab !== tab) { location.replace(b.dataset.tab === 'signin' ? '#/account?tab=signin' : '#/account'); st.focus = true; } }; });
  el.querySelectorAll('input[type=email]').forEach((i) => { i.oninput = () => { st.email = i.value; }; });
  if (st.focus) { st.focus = false; el.querySelector('input[type=email]')?.focus(); }
  bindForm(el.querySelector('#f-create'), async (f) => {
    need(String(f.email).trim(), 'Enter your email.');
    need(String(f.password).length >= 8, 'Use a password of at least 8 characters.');
    const body = await A.api('api/register.php', { email: String(f.email).trim(), password: f.password });
    st.flash = body.trialStarted ? `Your account is open and your ${dayWord(body.plan?.trialDays ?? pl.trialDays)} of Premium have started.` : 'Your account is open.';
    st.email = '';
    A.adopt(body);
  });
  bindForm(el.querySelector('#f-signin'), async (f) => {
    need(String(f.email).trim(), 'Enter your email.');
    need(String(f.password), 'Enter your password.');
    const body = await A.api('api/login.php', { email: String(f.email).trim(), password: f.password });
    st.email = '';
    A.adopt(body);
  });
}

function signedIn(el, ctx) {
  const { esc } = ctx, m = A.me(), u = m.user, a = m.access, pl = m.plan || {}, sum = planSummary(m), badge = A.planBadge(m);
  const subbed = A.hasSubscription(m), flash = st.flash; st.flash = null;
  const promo = st.promo; st.promo = null;
  const upgrade = subbed || a.reason === 'admin' || a.lifetime ? '' : pl.paymentsOn
    ? `<button type="button" class="btn primary big" id="upgrade">Upgrade to Premium · ${esc(price(pl))}</button>`
    : `<button type="button" class="btn primary big" disabled>Upgrade to Premium · ${esc(price(pl))}</button><p class="hint">Card payments open soon. Until then a promo code gives you Premium: enter it under Promo Code.</p>`;
  el.innerHTML = `<div class="acct-page">
    <div class="acct-head"><div><h1>Account</h1><p class="sub">${esc(u.email)}</p></div>${u.admin ? '<a class="btn" href="#/admin">Open Admin</a>' : ''}</div>
    ${flash ? `<div class="notice ok" role="status"><div><b>${esc(flash)}</b></div></div>` : ''}
    ${paidNote()}
    <div class="acct-grid">
      <section class="panel pad acct-sec plan-sec t-${sum.tone}" aria-labelledby="h-plan">
        <div class="plan-top"><div><span class="lbl" id="h-plan">Plan</span><h2>${esc(sum.title)}</h2></div>${badge.label !== sum.title ? `<span class="plan-chip t-${badge.tone}">${esc(badge.label)}</span>` : ''}</div>
        ${sum.lines.map((x) => `<p>${esc(x)}</p>`).join('')}
        ${a.pendingDiscount && !subbed ? `<p class="pending"><b>${esc(a.pendingDiscount.code)}</b> ${esc(a.pendingDiscount.label)}. It is applied when you upgrade.</p>` : ''}
        <div class="plan-acts">${upgrade}${subbed ? '<button type="button" class="btn" id="portal">Manage Billing</button>' : ''}<a class="link small" href="#/pricing">Compare Free and Premium</a></div>
        <p class="fmsg" role="alert" id="plan-msg"></p>
      </section>
      <div class="acct-col">
      <section class="panel pad acct-sec" aria-labelledby="h-promo">
        <h2 id="h-promo">Promo Code</h2>
        <form id="f-promo" class="rowform" novalidate>
          ${field('p-code', 'Code', 'name="code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32" required')}
          <button type="submit" class="btn">Redeem</button>
          <p class="fmsg${promo ? ' ok' : ''}" role="alert">${promo ? esc(promo) : ''}</p>
        </form>
      </section>
      <section class="panel pad acct-sec" aria-labelledby="h-theme">
        <h2 id="h-theme">Theme</h2>
        <p class="muted">Auto follows this device's light or dark setting. The choice is saved on this device only.</p>
        ${themePicker('h-theme')}
      </section>
      </div>
      <section class="panel pad acct-sec" aria-labelledby="h-pass">
        <h2 id="h-pass">Password</h2>
        <form id="f-pass" class="stack" novalidate>
          <input type="email" name="username" autocomplete="username" value="${esc(u.email)}" hidden>
          ${field('pw-cur', 'Current Password', 'name="current" type="password" autocomplete="current-password" maxlength="200" required')}
          ${field('pw-new', 'New Password', 'name="password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required', 'At least 8 characters.')}
          <button type="submit" class="btn">Change Password</button>
          <p class="fmsg" role="alert"></p>
        </form>
      </section>
      <section class="panel pad acct-sec" aria-labelledby="h-out">
        <h2 id="h-out">Sign Out</h2>
        <p class="muted">Signs you out on this device. Entries you built stay in this browser.</p>
        <form id="f-out" novalidate><button type="submit" class="btn">Sign Out</button><p class="fmsg" role="alert"></p></form>
      </section>
      <section class="panel pad acct-sec danger" aria-labelledby="h-del">
        <h2 id="h-del">Delete Account</h2>
        <p class="muted">Removes your account, your sessions and your promo history for good.${subbed ? ' Your subscription is canceled first.' : ''} This cannot be undone.</p>
        <details><summary>Delete My Account</summary>
          <form id="f-del" class="stack" novalidate data-locked="1">
            ${field('d-pass', 'Password', 'name="password" type="password" autocomplete="current-password" maxlength="200" required')}
            ${field('d-word', 'Type DELETE to Confirm', 'name="word" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" required')}
            <button type="submit" class="btn del" disabled>Delete Account for Good</button>
            <p class="fmsg" role="alert"></p>
          </form>
        </details>
      </section>
      ${m.adminClaimOpen ? `<section class="panel pad acct-sec owner" aria-labelledby="h-own">
        <details><summary id="h-own">Owner Setup</summary>
          <p class="muted small">For the site owner only. Enter the claim code from the server to make this account the admin.</p>
          <form id="f-claim" class="rowform" novalidate>
            ${field('o-code', 'Claim Code', 'name="code" type="password" autocomplete="off" spellcheck="false" maxlength="200" required')}
            <button type="submit" class="btn">Claim</button>
            <p class="fmsg" role="alert"></p>
          </form>
        </details>
      </section>` : ''}
    </div>
    <p class="note"><a class="link" href="#/terms">Terms</a> · <a class="link" href="#/privacy">Privacy</a></p>
  </div>`;

  const planMsg = el.querySelector('#plan-msg');
  const leave = (id, path) => {
    const b = el.querySelector(id); if (!b) return;
    b.onclick = async () => {
      if (b.disabled) return;
      b.disabled = true; planMsg.textContent = ''; planMsg.className = 'fmsg';
      try {
        const res = await A.api(path, {}), url = A.safeUrl(res.url);
        if (!url) throw new Error('The server did not send a working link. Try again in a minute.');
        location.assign(url);
      } catch (err) {
        planMsg.textContent = err.message; planMsg.className = 'fmsg err'; b.disabled = false;
        if (err.code === 'already_subscribed') A.refresh().catch(() => {});
      }
    };
  };
  leave('#upgrade', 'api/checkout.php');
  leave('#portal', 'api/portal.php');
  bindForm(el.querySelector('#f-promo'), async (f) => {
    const code = String(f.code).trim();
    need(code, 'Enter a promo code.');
    const res = await A.api('api/redeem.php', { code });
    st.promo = `Applied: ${res.applied?.label || 'promo code'}.`;
    if (!A.adopt(res.me)) await A.refresh();
    // Nothing in the session changed (a discount waiting for checkout can look the same): say it here.
    return st.promo;
  });
  bindForm(el.querySelector('#f-pass'), async (f) => {
    need(String(f.current), 'Enter your current password.');
    need(String(f.password).length >= 8, 'Use a new password of at least 8 characters.');
    await A.api('api/password.php', { current: f.current, password: f.password });
    el.querySelector('#f-pass')?.reset();
    return 'Password changed. Your other devices were signed out.';
  });
  bindForm(el.querySelector('#f-out'), async () => { await A.signOut(); });
  const del = el.querySelector('#f-del');
  if (del) {
    const word = del.querySelector('#d-word'), btn = del.querySelector('button');
    word.oninput = () => { const ok = word.value.trim() === 'DELETE'; del.dataset.locked = ok ? '0' : '1'; btn.disabled = !ok; };
    bindForm(del, async (f) => {
      need(String(f.word).trim() === 'DELETE', 'Type DELETE to confirm.');
      need(String(f.password), 'Enter your password.');
      await A.api('api/account.php', { action: 'delete', password: f.password });
      st.flash = 'Your account was deleted.';
      try { await A.refresh(); } catch { location.reload(); }
    });
  }
  bindForm(el.querySelector('#f-claim'), async (f) => {
    need(String(f.code).trim(), 'Enter the claim code.');
    const body = await A.api('api/claim.php', { code: String(f.code).trim() });
    st.flash = 'This account is now the owner. Admin is open.';
    if (!A.adopt(body)) await A.refresh();
  });
}

// ---------- #/reset/<token> ----------
export function renderReset(el, ctx) {
  const token = ctx.parts[1] || '';
  el.innerHTML = `<div class="auth"><div class="acard">
    <form class="form" id="f-reset" novalidate>
      <div><h1>Set a New Password</h1><p class="lead">This link works once and expires 24 hours after it was made.</p></div>
      ${field('r-pass', 'New Password', 'name="password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required', 'At least 8 characters.')}
      <button type="submit" class="btn primary big">Save Password</button>
      <p class="fmsg${token ? '' : ' err'}" role="alert">${token ? '' : 'This reset link is incomplete. Ask for a new one.'}</p>
    </form>
  </div></div>`;
  bindForm(el.querySelector('#f-reset'), async (f) => {
    need(token, 'This reset link is incomplete. Ask for a new one.');
    need(String(f.password).length >= 8, 'Use a password of at least 8 characters.');
    const body = await A.api('api/reset.php', { token, password: f.password });
    st.flash = 'Password changed. You are signed in.';
    if (!A.adopt(body)) await A.refresh();
    location.replace('#/account');
  });
}

// ---------- #/pricing ----------
// The two plans, from the product's tier list. [feature, what Free gets (false = not included), detail]
const FEATURES = (n) => [
  ['Track Record', true, 'Every past lean, graded after the game'],
  ['Injuries', true, 'By game or by team'],
  ['Games &amp; Odds', true, 'Spreads, totals, weather and warning checks'],
  ['Player History Charts', true, 'Game logs and hit rates against any line you type'],
  ['Calculators, How It Works and Search', true, ''],
  ['Props Board and Player Pages', n > 0 ? `${n === 1 ? 'One game' : `${n} games`} per league each day` : false, 'Posted lines, leans and the reasons behind them', 'Every game'],
  ['Strongest Cases', false, 'The props with the most reasons pointing one way'],
  ["Pick'em Edge and My Entries", false, "App lines against sportsbook lines, and an entry builder"],
  ['Defense vs Position', false, 'What each defense allows, ranked'],
  ['Game-Window Filters', false, 'Early, afternoon and night slates'],
];

export function renderPricing(el, ctx) {
  const { esc, query } = ctx, m = A.me(), pl = m?.plan || {}, u = m?.user, a = m?.access || {}, premium = a.tier === 'premium';
  const trial = (pl.trialDays ?? 0) > 0, c = A.cta(m), rows = FEATURES(m?.free?.gamesPerLeague ?? 1), freeGames = rows.map((r) => r[1]).find((x) => typeof x === 'string') || '';
  const mark = (v) => (v === true ? '<i class="yes" aria-hidden="true"></i><span class="sr">Included</span>' : v ? `<span class="pr-some">${v}</span>` : '<i class="no" aria-hidden="true"></i><span class="sr">Not included</span>');
  const premiumAct = premium
    ? `<a class="btn big" href="#/account">${a.reason === 'trial' ? 'You Are on the Trial · Manage Plan' : 'You Have Premium · Manage Plan'}</a>`
    // Signed in and free. Card payments on: the account page has the checkout button. Off: a promo code is the way in, so say that.
    : u ? (pl.paymentsOn ? '<a class="btn primary big" href="#/account">Upgrade to Premium</a>' : '<a class="btn primary big" href="#/account">Enter a Promo Code</a>')
      : `<a class="btn primary big" href="#/account">${c.label}</a>`;
  const under = premium ? (a.reason === 'trial' ? 'Upgrade from your account page whenever you like. Nothing is charged when the trial ends.' : '')
    : u ? (pl.paymentsOn ? 'Pay by card through Stripe, from your account page. Have a promo code? Enter it there too.' : 'Card payments open soon. Until then a promo code gives you Premium: enter it on your account page.')
      : trial ? `${cap(dayWord(pl.trialDays))} of Premium, free. No card needed. Nothing is charged when it ends.` : 'An account is free. No card needed.';
  el.innerHTML = `<div class="pricing">
    <h1>Pricing</h1>
    <p class="sub">Two plans. Free covers the research basics and one game a day. Premium opens every game.</p>
    ${query.get('canceled') === '1' ? '<p class="quiet-note" role="status">Checkout was canceled. Nothing was charged.</p>' : ''}
    <div class="pr-grid">
      <section class="panel pr-col" aria-labelledby="pr-free">
        <span class="lbl" id="pr-free">Free</span>
        <div class="pr-price">$0</div>
        <p class="pr-what">No account needed. ${freeGames ? `${freeGames}, with the lines, leans and reasons.` : 'Track Record, Injuries and Games.'}</p>
        <div class="pr-act">${u ? '' : '<a class="btn big" href="#/board">Open the Board</a>'}</div>
      </section>
      <section class="panel pr-col premium" aria-labelledby="pr-prem">
        <span class="lbl" id="pr-prem">Premium</span>
        <div class="pr-price">${esc(pl.priceLabel || '')}<small> / ${esc(pl.interval || 'month')}</small></div>
        <p class="pr-what">Every game, every league. ${trial && !u ? `Free for the first ${dayWord(pl.trialDays)}.` : 'Billed monthly.'} Cancel any time.</p>
        <div class="pr-act">${premiumAct}</div>
        ${under ? `<p class="hint">${esc(under)}</p>` : ''}
      </section>
    </div>
    <div class="table-wrap pr-table"><table><thead><tr><th>What You Get</th><th class="c">Free</th><th class="c">Premium</th></tr></thead><tbody>
      ${rows.map(([name, free, detail, all]) => `<tr><td><b>${name}</b>${detail ? `<span>${detail}</span>` : ''}</td><td class="c">${mark(free)}</td><td class="c">${mark(all || true)}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="note">Speedy Sports Props is a research tool, not betting advice. Nothing here guarantees a result, and past hit rates do not predict future ones. 21 and older only, and only where it is legal for you. See the <a class="link" href="#/terms">Terms</a> and <a class="link" href="#/privacy">Privacy</a> pages.</p>
  </div>`;
}
