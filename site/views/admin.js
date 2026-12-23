// Owner admin page (#/admin). An operator screen: plain, dense, no decoration.
// Loaded only for admin accounts. The server checks every request again; this page hides nothing
// that matters. Every server string goes through ctx.esc before it reaches the page.
import * as A from '../lib/account.js';
import { bindForm } from './account.js';

const st = { overview: null, codes: null, users: null, q: '', page: 1, link: null, kind: 'days', errors: {} };
let root = null, cx = null;

const get = (action, extra = '') => A.api(`api/admin.php?action=${action}${extra}`);
const post = (action, body = {}) => A.api('api/admin.php', { action, ...body });
const d = (iso) => { if (!iso) return '–'; const t = new Date(iso); return Number.isNaN(t.getTime()) ? '–' : t.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }); };
const dt = (iso) => { if (!iso) return '–'; const t = new Date(iso); return Number.isNaN(t.getTime()) ? '–' : t.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const money = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const $ = (sel) => root?.querySelector(sel);
const intOrNull = (v) => { const s = String(v ?? '').trim(); return s === '' ? null : Number(s); };
const whole = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const need = (cond, message) => { if (!cond) throw new Error(message); };

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through to the old way */ }
  const t = document.createElement('textarea');
  t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(t); t.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  t.remove();
  return ok;
}
async function copyFrom(btn, text) {
  const ok = await copyText(text), was = btn.dataset.label || btn.textContent;
  btn.dataset.label = was; btn.textContent = ok ? 'Copied' : 'Copy Failed';
  setTimeout(() => { if (btn.isConnected) btn.textContent = was; }, 1500);
}
const fail = (key, err) => { st.errors[key] = err?.message || 'Could not load. Reload the page.'; };
const errLine = (key) => (st.errors[key] ? `<p class="fmsg err" role="alert">${cx.esc(st.errors[key])}</p>` : '');
const field = (id, label, attrs, hint = '') => `<div class="field sm"><label for="${id}">${label}</label><input id="${id}" ${attrs}>${hint ? `<small class="hint">${hint}</small>` : ''}</div>`;

// ---------- loading ----------
async function loadOverview() { try { st.overview = await get('overview'); delete st.errors.overview; } catch (e) { fail('overview', e); } drawOverview(); drawSettings(); drawStripe(); }
async function loadCodes() { try { st.codes = (await get('codes')).codes || []; delete st.errors.codes; } catch (e) { fail('codes', e); } drawCodes(); }
async function loadUsers() {
  try { const r = await get('users', `&q=${encodeURIComponent(st.q)}&page=${st.page}`); st.users = r; st.page = r.page || st.page; delete st.errors.users; } catch (e) { fail('users', e); }
  drawUsers();
}

// ---------- overview ----------
function drawOverview() {
  const el = $('#adm-overview'); if (!el) return;
  const s = st.overview?.stats;
  const tile = (label, value, small = '') => `<div class="tile"><label>${label}</label><b>${value}</b>${small ? `<small>${small}</small>` : ''}</div>`;
  el.innerHTML = `${errLine('overview')}${s ? `<div class="tiles">${tile('Users', Number(s.users) || 0)}${tile('Signups', Number(s.signups7d) || 0, 'Last 7 days')}${tile('Trials Active', Number(s.trialsActive) || 0)}${tile('Promo Access', Number(s.compActive) || 0, 'Active now')}${tile('Subscribers', Number(s.subsActive) || 0)}${tile('Monthly Revenue', money(s.mrrCents), 'From active subscriptions')}</div>` : st.errors.overview ? '' : '<p class="muted">Loading…</p>'}`;
}

// ---------- settings ----------
function drawSettings() {
  const el = $('#adm-settings'); if (!el) return;
  const s = st.overview?.settings;
  if (!s) { el.innerHTML = st.errors.overview ? '' : '<p class="muted">Loading…</p>'; return; }
  const { esc } = cx;
  el.innerHTML = `<form id="f-settings" class="adm-form" novalidate>
    ${field('set-trial', 'Trial Days', `name="trialDays" type="number" min="0" max="365" step="1" inputmode="numeric" value="${esc(s.trialDays)}"`, '0 turns the trial off.')}
    ${field('set-price', 'Monthly Price ($)', `name="price" type="text" inputmode="decimal" autocomplete="off" value="${esc(A.centsToDollars(s.priceCents))}"`, s.stripe?.connected ? 'A new price applies to new subscribers.' : '')}
    ${field('set-free', 'Free Games per League', `name="freeGamesPerLeague" type="number" min="0" max="10" step="1" inputmode="numeric" value="${esc(s.freeGamesPerLeague)}"`, 'Per day. 0 means none.')}
    ${field('set-mail', 'Support Email', `name="supportEmail" type="email" autocomplete="off" spellcheck="false" value="${esc(s.supportEmail || '')}"`, 'Shown on the Terms and Privacy pages. Leave empty to show none.')}
    <button type="submit" class="btn">Save Settings</button>
    <p class="fmsg" role="alert"></p>
  </form>`;
  bindForm($('#f-settings'), async (f) => {
    const trialDays = Number(f.trialDays), cents = A.dollarsToCents(f.price), free = Number(f.freeGamesPerLeague);
    need(whole(trialDays, 0, 365), 'Trial days must be a whole number from 0 to 365.');
    need(cents !== null && cents >= 50, 'Enter the monthly price in dollars, such as 4.99. Stripe needs at least $0.50.');
    need(whole(free, 0, 10), 'Free games per league must be a whole number from 0 to 10.');
    await post('settings', { trialDays, priceCents: cents, freeGamesPerLeague: free, supportEmail: String(f.supportEmail || '').trim() });
    await loadOverview();
    A.refresh().catch(() => {});
    const m = $('#f-settings .fmsg'); if (m) { m.textContent = 'Saved.'; m.className = 'fmsg ok'; }
  });
}

// ---------- stripe ----------
function drawStripe(warning = '') {
  const el = $('#adm-stripe'); if (!el) return;
  const s = st.overview?.settings?.stripe;
  if (!s) { el.innerHTML = st.errors.overview ? '' : '<p class="muted">Loading…</p>'; return; }
  const { esc } = cx, warn = warning ? `<p class="fmsg warn" role="alert">${esc(warning)}</p>` : '';
  if (s.connected) {
    el.innerHTML = `<div class="kv">
      <div><label>Status</label><b>Connected</b></div>
      <div><label>Mode</label><b class="${s.mode === 'live' ? '' : 'warn'}">${s.mode === 'live' ? 'Live' : 'Test'}</b></div>
      <div><label>Secret Key</label><b>•••• ${esc(s.keyLast4 || '')}</b></div>
      <div><label>Webhook</label><b class="${s.webhookOk ? '' : 'warn'}">${s.webhookOk ? 'Working' : 'Not Confirmed'}</b></div>
      <div><label>Price ID</label><b class="mono">${esc(s.priceId || '–')}</b></div>
    </div>
    ${s.mode === 'live' ? '' : '<p class="note">Test mode. No real card is charged. Connect the live Secret key before you take payments.</p>'}
    ${s.webhookOk ? '' : '<p class="note">The webhook has not been confirmed. Subscriptions may be slow to show up until Stripe can reach this server.</p>'}
    ${warn}
    <div class="adm-acts"><button type="button" class="btn del" id="stripe-off">Disconnect Stripe</button><p class="fmsg" role="alert" id="stripe-msg"></p></div>`;
    $('#stripe-off').onclick = async (e) => {
      if (!window.confirm('Disconnect Stripe? New subscriptions stop until a key is connected again. Existing subscribers keep paying in Stripe.')) return;
      e.target.disabled = true;
      try { await post('stripe_disconnect'); await loadOverview(); A.refresh().catch(() => {}); }
      catch (err) { const m = $('#stripe-msg'); if (m) { m.textContent = err.message; m.className = 'fmsg err'; } e.target.disabled = false; }
    };
    return;
  }
  el.innerHTML = `<ol class="adm-steps">
      <li>Create a Stripe account at stripe.com, or sign in to yours.</li>
      <li>In Stripe, open Developers, then API keys.</li>
      <li>Copy the <b>Secret key</b> (it starts with sk_) and paste it here.</li>
    </ol>
    <p class="note above">The key is sent once, over HTTPS, to this server and stored there. It is never shown again, here or anywhere else. Connecting sets up the product, the monthly price, the webhook and the billing portal for you.</p>
    <form id="f-stripe" class="adm-form" novalidate>
      ${field('stripe-key', 'Stripe Secret Key', 'name="secretKey" type="password" autocomplete="off" spellcheck="false" autocapitalize="none" maxlength="300"')}
      <button type="submit" class="btn primary">Connect Stripe</button>
      <p class="fmsg" role="alert"></p>
    </form>${warn}`;
  bindForm($('#f-stripe'), async (f) => {
    const key = String(f.secretKey || '').trim();
    need(key, 'Paste the Secret key from Stripe.');
    need(!/^pk_/.test(key), 'That is the Publishable key. Paste the Secret key, which starts with sk_.');
    const input = $('#stripe-key');
    let res;
    try { res = await post('stripe_connect', { secretKey: key }); } finally { if (input) input.value = ''; }
    const w = [res.warning, res.stripe?.warning, ...(Array.isArray(res.warnings) ? res.warnings : [])].filter((x) => typeof x === 'string' && x).join(' ');
    if (st.overview?.settings && res.stripe) st.overview.settings.stripe = res.stripe;
    drawStripe(w);
    loadOverview().then(() => { if (w) drawStripe(w); });
    A.refresh().catch(() => {});
  });
}

// ---------- promo codes ----------
const codeValue = (c) => (c.kind === 'days' ? `${c.days} ${c.days === 1 ? 'Day' : 'Days'}` : c.kind === 'lifetime' ? 'Lifetime' : `${c.percentOff}% Off · ${c.months ? `${c.months} ${c.months === 1 ? 'Month' : 'Months'}` : 'Forever'}`);
function drawCodes() {
  const el = $('#adm-codes'); if (!el) return;
  const { esc } = cx, list = st.codes, k = st.kind;
  const table = !list ? (st.errors.codes ? '' : '<p class="muted">Loading…</p>') : !list.length ? '<p class="muted">No promo codes yet. Make the first one below.</p>'
    : `<div class="table-wrap adm-table"><table><thead><tr><th>Code</th><th>Gives</th><th class="n">Redeemed</th><th>Expires</th><th>Note</th><th>Made</th><th class="c">Status</th><th><span class="sr">Delete</span></th></tr></thead><tbody>${list.map((c) => `<tr class="${c.active ? '' : 'off'}">
      <td class="adm-main" data-label="Code"><b class="mono">${esc(c.code)}</b> <button type="button" class="btn xs" data-copy="${esc(c.code)}">Copy</button></td>
      <td data-label="Gives">${esc(codeValue(c))}</td>
      <td class="n" data-label="Redeemed">${Number(c.redeemed) || 0} / ${c.maxRedemptions === null || c.maxRedemptions === undefined ? 'No Limit' : esc(c.maxRedemptions)}</td>
      <td data-label="Expires">${c.expiresAt ? esc(d(c.expiresAt)) : 'Never'}</td>
      <td class="adm-note${c.note ? '' : ' none'}" data-label="Note">${esc(c.note || '')}</td>
      <td data-label="Made">${esc(d(c.createdAt))}</td>
      <td class="c adm-acts-cell" data-label="Status"><button type="button" class="btn xs ${c.active ? 'on' : ''}" data-toggle="${esc(c.id)}" data-active="${c.active ? '1' : '0'}" aria-pressed="${c.active ? 'true' : 'false'}">${c.active ? 'Active' : 'Off'}</button></td>
      <td class="n adm-acts-cell"><button type="button" class="btn xs del" data-del="${esc(c.id)}" data-code="${esc(c.code)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`;
  el.innerHTML = `${errLine('codes')}${table}<p class="fmsg" role="alert" id="codes-msg"></p>
  <h3>New Code</h3>
  <form id="f-code" class="adm-form" novalidate>
    <div class="field sm"><label for="code-kind">Kind</label><select id="code-kind" name="kind"><option value="days" ${k === 'days' ? 'selected' : ''}>Days of Premium</option><option value="lifetime" ${k === 'lifetime' ? 'selected' : ''}>Lifetime Premium</option><option value="discount" ${k === 'discount' ? 'selected' : ''}>Discount at Checkout</option></select></div>
    ${k === 'days' ? field('code-days', 'Days', 'name="days" type="number" min="1" max="3650" step="1" inputmode="numeric" value="30"') : ''}
    ${k === 'discount' ? `${field('code-pct', 'Percent Off', 'name="percentOff" type="number" min="1" max="100" step="1" inputmode="numeric" value="50"')}${field('code-months', 'Months', 'name="months" type="number" min="0" max="12" step="1" inputmode="numeric" value="1"', '0 means forever.')}` : ''}
    ${field('code-code', 'Custom Code', 'name="code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32"', 'Optional. Letters, numbers and dashes, 4 to 32.')}
    ${field('code-max', 'Max Redemptions', 'name="maxRedemptions" type="number" min="1" step="1" inputmode="numeric"', 'Empty means no limit.')}
    ${field('code-exp', 'Expires', 'name="expires" type="date"', 'Optional.')}
    ${field('code-note', 'Note', 'name="note" type="text" autocomplete="off" maxlength="200"', 'Only you see this.')}
    <button type="submit" class="btn">Create Code</button>
    <p class="fmsg" role="alert"></p>
  </form>`;
  $('#code-kind').onchange = (e) => { st.kind = e.target.value; drawCodes(); $('#code-kind')?.focus(); };
  bindForm($('#f-code'), async (f) => {
    const body = { kind: f.kind };
    if (f.kind === 'days') { body.days = Number(f.days); need(whole(body.days, 1, 3650), 'Days must be a whole number from 1 to 3650.'); }
    if (f.kind === 'discount') {
      body.percentOff = Number(f.percentOff); body.months = Number(f.months);
      need(whole(body.percentOff, 1, 100), 'Percent off must be a whole number from 1 to 100.');
      need(whole(body.months, 0, 12), 'Months must be a whole number from 0 to 12. 0 means forever.');
    }
    const code = String(f.code || '').trim().toUpperCase();
    if (code) { need(/^[A-Z0-9-]{4,32}$/.test(code), 'A custom code is 4 to 32 letters, numbers and dashes.'); body.code = code; }
    const max = intOrNull(f.maxRedemptions);
    if (max !== null) { need(whole(max, 1, 1e9), 'Max redemptions must be a whole number, or empty for no limit.'); body.maxRedemptions = max; }
    if (f.expires) body.expiresAt = new Date(`${f.expires}T23:59:59`).toISOString(); // through the end of that day, your time
    const note = String(f.note || '').trim();
    if (note) body.note = note;
    const res = await post('code_create', body);
    await loadCodes();
    const m = $('#f-code .fmsg'); if (m) { m.textContent = `Created ${res.code?.code || 'the code'}.`; m.className = 'fmsg ok'; }
  });
  el.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    const say = (t) => { const m = $('#codes-msg'); if (m) { m.textContent = t; m.className = `fmsg${t ? ' err' : ''}`; } };
    if (b.dataset.copy) { copyFrom(b, b.dataset.copy); return; }
    try {
      if (b.dataset.toggle) { b.disabled = true; await post('code_update', { id: idOf(b.dataset.toggle), active: b.dataset.active !== '1' }); await loadCodes(); }
      else if (b.dataset.del) { if (!window.confirm(`Delete the code ${b.dataset.code}? People who already redeemed it keep what they got.`)) return; b.disabled = true; await post('code_delete', { id: idOf(b.dataset.del) }); await loadCodes(); }
    } catch (err) { say(err.message); b.disabled = false; }
  };
}
/** Ids go back to the server the way they came: a number stays a number. */
const idOf = (v) => (/^\d+$/.test(String(v)) ? Number(v) : v);

// ---------- users ----------
function userPlan(u) {
  if (u.tier !== 'premium') return 'Free';
  if (u.reason === 'admin') return 'Premium · Admin';
  if (u.reason === 'subscription') return `Premium · Subscription${u.subStatus && u.subStatus !== 'active' ? ` (${String(u.subStatus).replace('_', ' ')})` : ''}`;
  if (u.reason === 'promo') return u.lifetime ? 'Premium · Lifetime' : `Premium · Promo to ${d(u.compUntil)}`;
  if (u.reason === 'trial') return `Trial to ${d(u.trialUntil)}`;
  return 'Premium';
}
function drawUsers() {
  const el = $('#adm-users'); if (!el) return;
  const { esc } = cx, r = st.users, mine = A.user()?.id;
  const link = st.link ? `<div class="adm-link"><label for="reset-url">One-time password link for ${esc(st.link.email)}. Valid 24 hours. Send it to them yourself.</label><div class="adm-linkrow"><input id="reset-url" type="text" readonly value="${esc(st.link.url)}"><button type="button" class="btn" data-copy="${esc(st.link.url)}">Copy</button><button type="button" class="btn" data-closelink="1">Done</button></div></div>` : '';
  const table = !r ? (st.errors.users ? '' : '<p class="muted">Loading…</p>') : !r.users?.length ? `<p class="muted">${st.q ? 'No user matches that search.' : 'No users yet.'}</p>`
    : `<div class="table-wrap adm-table"><table><thead><tr><th>Email</th><th>Plan</th><th>Joined</th><th>Last Seen</th><th>Actions</th></tr></thead><tbody>${r.users.map((u) => `<tr>
      <td class="adm-main" data-label="Email"><b class="adm-mail" title="${esc(u.email)}">${esc(u.email)}</b>${u.admin ? ' <span class="tag b">Admin</span>' : ''}${u.id === mine ? ' <span class="tag ref">You</span>' : ''}</td>
      <td data-label="Plan">${esc(userPlan(u))}</td><td data-label="Joined">${esc(d(u.createdAt))}</td><td data-label="Last Seen">${esc(dt(u.lastSeenAt))}</td>
      <td class="adm-rowacts" data-id="${esc(u.id)}" data-email="${esc(u.email)}"><button type="button" class="btn xs" data-act="grant">Grant Days</button><button type="button" class="btn xs" data-act="link">Password Reset Link</button><button type="button" class="btn xs" data-act="admin" data-admin="${u.admin ? '1' : '0'}">${u.admin ? 'Remove Admin' : 'Make Admin'}</button><button type="button" class="btn xs del" data-act="delete" ${u.id === mine ? 'disabled title="Delete your own account from the account page"' : ''}>Delete</button></td></tr>`).join('')}</tbody></table></div>
    <div class="adm-pages"><button type="button" class="btn xs" data-page="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>Previous</button><span class="muted small">Page ${Number(r.page) || 1} of ${Math.max(1, Number(r.pages) || 1)} · ${Number(r.total) || 0} ${Number(r.total) === 1 ? 'user' : 'users'}</span><button type="button" class="btn xs" data-page="${r.page + 1}" ${r.page >= r.pages ? 'disabled' : ''}>Next</button></div>`;
  const hadFocus = document.activeElement?.id === 'user-q';
  el.innerHTML = `<form id="f-users" class="adm-search" role="search" novalidate><label class="sr" for="user-q">Search users by email</label><input id="user-q" type="search" placeholder="Search by Email" autocomplete="off" spellcheck="false" value="${esc(st.q)}"><button type="submit" class="btn">Search</button></form>
  ${errLine('users')}${link}<p class="fmsg" role="alert" id="users-msg"></p>${table}`;
  const q = $('#user-q');
  if (hadFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  $('#f-users').onsubmit = (e) => { e.preventDefault(); st.q = q.value.trim(); st.page = 1; loadUsers(); };
  q.oninput = () => { clearTimeout(drawUsers.t); drawUsers.t = setTimeout(() => { if (q.value.trim() !== st.q) { st.q = q.value.trim(); st.page = 1; loadUsers(); } }, 350); };
  el.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled || b.type === 'submit') return;
    const say = (t) => { const m = $('#users-msg'); if (m) { m.textContent = t; m.className = `fmsg${t ? ' err' : ''}`; } };
    if (b.dataset.copy) { copyFrom(b, b.dataset.copy); return; }
    if (b.dataset.closelink) { st.link = null; drawUsers(); return; }
    if (b.dataset.page) { st.page = Number(b.dataset.page); loadUsers(); return; }
    const row = b.closest('[data-id]'); if (!row) return;
    const id = idOf(row.dataset.id), email = row.dataset.email, act = b.dataset.act;
    try {
      if (act === 'grant') {
        const v = window.prompt(`Days of Premium to add for ${email}. A negative number takes days away. Type "lifetime" for access that never ends, or "lifetime off" to end it.`, '30');
        if (v === null) return;
        const word = String(v).trim().toLowerCase(), life = /^lifetime( on| off)?$/.test(word), days = life ? 0 : Number(word);
        if (!life && (word === '' || !Number.isInteger(days) || days === 0 || Math.abs(days) > 3650)) { say('Enter a whole number of days, such as 30 or -7, or the word lifetime.'); return; }
        b.disabled = true; await post('user_grant', life ? { id, days: 0, lifetime: !word.endsWith('off') } : { id, days });
      } else if (act === 'link') {
        b.disabled = true; const res = await post('user_reset_link', { id });
        st.link = { email, url: String(res.url || '') }; b.disabled = false; say(''); drawUsers(); $('#reset-url')?.select(); return;
      } else if (act === 'admin') {
        const make = b.dataset.admin !== '1';
        if (!window.confirm(make ? `Make ${email} an admin? Admins can change settings, codes and users.` : `Remove admin from ${email}?`)) return;
        b.disabled = true; await post('user_admin', { id, admin: make });
        if (id === mine) A.refresh().catch(() => {});
      } else if (act === 'delete') {
        if (!window.confirm(`Delete ${email}? Their subscription is canceled and the account is removed for good.`)) return;
        b.disabled = true; await post('user_delete', { id });
      } else return;
      say(''); await Promise.all([loadUsers(), loadOverview()]);
    } catch (err) { say(err.message); b.disabled = false; }
  };
}

// ---------- page ----------
export function renderAdmin(el, ctx) {
  root = el; cx = ctx;
  el.innerHTML = `<div class="adm">
    <div class="acct-head"><div><h1>Admin</h1><p class="sub">Accounts, plans, promo codes and payments.</p></div><a class="btn" href="#/account">Back to Account</a></div>
    <section aria-labelledby="adm-h1"><h2 id="adm-h1">Overview</h2><div id="adm-overview"></div></section>
    <section class="panel pad" aria-labelledby="adm-h2"><h2 id="adm-h2">Settings</h2><div id="adm-settings"></div></section>
    <section class="panel pad" aria-labelledby="adm-h3"><h2 id="adm-h3">Stripe</h2><div id="adm-stripe"></div></section>
    <section class="panel pad" aria-labelledby="adm-h4"><h2 id="adm-h4">Promo Codes</h2><div id="adm-codes"></div></section>
    <section class="panel pad" aria-labelledby="adm-h5"><h2 id="adm-h5">Users</h2><div id="adm-users"></div></section>
  </div>`;
  drawOverview(); drawSettings(); drawStripe(); drawCodes(); drawUsers();
  loadOverview(); loadCodes(); loadUsers();
}
