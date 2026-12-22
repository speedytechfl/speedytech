// Terms and Privacy. Plain-language drafts. The price and the contact address come from the
// server (me.php); no address or name is written into this file.
import * as A from '../lib/account.js';

const DRAFT = '<p class="draft-note">Draft: have this reviewed before launch.</p>';

function parts(ctx) {
  const m = A.me() || {}, pl = m.plan || {}, mail = typeof m.supportEmail === 'string' && m.supportEmail ? m.supportEmail : null;
  const price = `${ctx.esc(pl.priceLabel || '')} a ${ctx.esc(pl.interval || 'month')}`;
  const contact = mail ? `<h2>Contact</h2><p>Questions about these pages or your account: <a class="link" href="mailto:${ctx.esc(mail)}">${ctx.esc(mail)}</a>.</p>` : '';
  return { pl, price, contact, mail, trial: pl.trialDays > 0 ? pl.trialDays : 0 };
}

export function renderTerms(el, ctx) {
  const { price, contact, trial } = parts(ctx);
  el.innerHTML = `<div class="prose legal">${DRAFT}<h1>Terms</h1>
  <p class="sub">The short version: this is a research tool. You make your own decisions and you are responsible for them.</p>
  <h2>What This Is</h2>
  <ul>
    <li>Speedy Sports Props is a research and entertainment tool. It shows how players have done against a line and what could change that.</li>
    <li>It is not betting advice or financial advice. A lean is a summary of past numbers, not a recommendation to place a bet.</li>
    <li>Nothing here is guaranteed to be accurate, complete or up to date, and nothing here guarantees a profit. Lines move, players sit, and data sources make mistakes. Check the line in your own app before you act on anything.</li>
  </ul>
  <h2>Who Can Use It</h2>
  <ul>
    <li>You must be 21 or older.</li>
    <li>You are responsible for knowing and following the laws where you live. Do not use this site for anything that is illegal for you.</li>
    <li>One account per person. Keep your password to yourself.</li>
  </ul>
  <h2>Free and Premium</h2>
  <ul>
    <li>Some pages are free. Premium opens the rest.</li>
    <li>Premium costs ${price}, billed through Stripe. It renews each month until you cancel.</li>
    <li>You can cancel any time from your account page. Premium stays on until the end of the period you already paid for.</li>
    <li>There are no refunds for part of a period.</li>
    <li>The price can change. A new price applies to new subscriptions.</li>
  </ul>
  <h2>Trials and Promo Codes</h2>
  <ul>
    ${trial ? `<li>A new account starts with a ${trial}-day Premium trial. No card is needed and nothing is charged when it ends.</li>` : ''}
    <li>Trials and promo codes are one per person.</li>
    <li>A trial or a promo code can be withdrawn if it is abused, for example by opening several accounts to repeat it.</li>
  </ul>
  <h2>Changes</h2>
  <ul>
    <li>The service can change, pause or stop at any time. If it stops for good, subscriptions stop renewing.</li>
    <li>These terms can be updated. The current version is always on this page.</li>
  </ul>
  <h2>Responsibility</h2>
  <p>The service is provided as it is. To the extent the law allows, the operator is not liable for losses that come from using it, including betting losses.</p>
  <p>If gambling stops being fun, call <a class="link" href="tel:18004262537">1-800-GAMBLER</a>.</p>
  ${contact}
  <p class="note">See also the <a class="link" href="#/privacy">Privacy</a> page.</p></div>`;
}

export function renderPrivacy(el, ctx) {
  const { contact } = parts(ctx);
  el.innerHTML = `<div class="prose legal">${DRAFT}<h1>Privacy</h1>
  <p class="sub">The short version: an account stores an email and a password hash. Cards are handled by Stripe. There are no ads and no trackers.</p>
  <h2>What Is Stored</h2>
  <ul>
    <li><b>Your email address</b>, to sign you in.</li>
    <li><b>A hash of your password.</b> The password itself is never stored and cannot be read back.</li>
    <li><b>Your session</b>, so you stay signed in, and when you last used the site.</li>
    <li><b>Your plan:</b> trial dates, promo codes you redeemed and whether a subscription is active.</li>
    <li><b>Your network (IP) address</b>, for a limited time, to limit repeated sign-in attempts and repeated trials.</li>
  </ul>
  <h2>Card Details</h2>
  <p>Payments run through Stripe. Your card details are entered on Stripe's pages and held by Stripe. They never touch this site, and this site never sees your card number. Stripe handles them under its own privacy policy.</p>
  <h2>Cookies</h2>
  <ul>
    <li>One essential cookie keeps you signed in. It holds a random session token and nothing else.</li>
    <li>There are no advertising cookies and no advertising or analytics trackers.</li>
    <li>Your display settings and the entries you build are saved in your own browser. They are not sent to the server.</li>
    <li>Your browser also keeps a copy of your account email and plan, so the site opens correctly when the connection is slow or missing. Signing out replaces it.</li>
  </ul>
  <h2>Who Sees It</h2>
  <p>Your information is not sold or shared for advertising. Stripe receives your email when you subscribe. Player photos and team logos load from ESPN and MLB servers, which see the request the way any website does.</p>
  <h2>Deleting Your Account</h2>
  <p>Open your <a class="link" href="#/account">account page</a> and choose Delete Account. That cancels any subscription and removes your account, your sessions and your promo history. Stripe keeps its own payment records as the law requires.</p>
  ${contact || ''}
  <p class="note">See also the <a class="link" href="#/terms">Terms</a> page.</p></div>`;
}
