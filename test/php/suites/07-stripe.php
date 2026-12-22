<?php
declare(strict_types=1);
// Stripe: connect, checkout, webhook, subscription state, portal, account deletion.
// The Stripe API is the fake in test/php/fake-stripe.php; webhooks are signed by the test with
// the secret the fake handed out when the endpoint was created.

// The fake keys are put together from pieces, so secret scanners on the public repository never
// mistake them for real Stripe keys.
const SK_TEST = 'sk_' . 'test_';
const SK_LIVE = 'sk_' . 'live_';
const RK_TEST = 'rk_' . 'test_';
const KEY_ONE = SK_TEST . 'validONEXabcdefgh1234';
const KEY_TWO = SK_TEST . 'validTWOXabcdefgh5678';

function stripe_connect(string $key = KEY_ONE, array $headers = []): array
{
    return Env::admin()->post('/api/admin.php', ['action' => 'stripe_connect', 'secretKey' => $key], $headers);
}

/** A signed-in account with no trial left and no Stripe history. Returns [client, email, id]. */
function buyer(string $tag = 'buyer'): array
{
    [$c, $email] = Env::signup($tag);
    Env::db()->prepare('UPDATE users SET trial_until = ? WHERE email = ?')->execute([time() - 3600, $email]);
    return [$c, $email, (int) Env::userRow($email)['id']];
}

/** What Stripe does when the customer pays on the Checkout page: customer, subscription, completed session. */
function complete_at_stripe(string $sessionId, int $userId, string $suffix, array $subOver = []): array
{
    $sub = Env::subscription("sub_$suffix", "cus_$suffix", $userId, $subOver);
    $session = ['status' => 'complete', 'payment_status' => 'paid', 'customer' => "cus_$suffix", 'subscription' => "sub_$suffix"] + Env::stripeState()['checkout_sessions'][$sessionId];
    Env::stripeSet(['checkout_sessions', $sessionId], $session);
    unset($session['params']);
    return [$session, $sub];
}

/** Start a checkout as this user, then pay it at Stripe. No webhook is sent. Returns [session, subscription]. */
function pay_at_stripe(Client $c, int $userId, string $suffix, array $subOver = []): array
{
    $r = $c->post('/api/checkout.php');
    if ($r['status'] !== 200) {
        throw new RuntimeException('checkout failed: ' . $r['body']);
    }
    return complete_at_stripe(basename((string) $r['json']['url']), $userId, $suffix, $subOver);
}

/** A subscriber whose webhook has arrived. Returns [client, email, id, subscription]. */
function subscriber(string $suffix, array $subOver = []): array
{
    Env::resetRates();
    [$c, $email, $id] = buyer('sub');
    [$session, $sub] = pay_at_stripe($c, $id, $suffix, $subOver);
    $r = Env::webhook('checkout.session.completed', $session);
    if ($r['status'] !== 200) {
        throw new RuntimeException('webhook failed: ' . $r['body']);
    }
    return [$c, $email, $id, $sub];
}

T::test('payments off: checkout, portal and webhook say so', function () {
    Env::resetRates();
    [$c] = buyer();
    T::fails(Env::client()->post('/api/checkout.php'), 401, 'not_signed_in', 'checkout signed out');
    T::fails(Env::client()->post('/api/portal.php'), 401, 'not_signed_in', 'portal signed out');
    T::fails($c->post('/api/checkout.php'), 503, 'payments_off', 'checkout before Stripe is connected');
    T::fails($c->post('/api/portal.php'), 503, 'payments_off', 'portal before Stripe is connected');
    T::fails(Env::client()->request('POST', '/api/webhook.php', '{}', ['Stripe-Signature' => 't=1,v1=' . str_repeat('a', 64)]), 503, 'payments_off', 'webhook before Stripe is connected');
    T::eq(count(Env::stripeRequests()), 0, 'Stripe was not called');
});

T::test('stripe_connect: key checks, https, product, price, webhook endpoint, portal configuration', function () {
    Env::resetRates();
    Env::stripeClearRequests();
    foreach (['', 'pk_' . 'test_validONEXabcdefgh', SK_TEST . 'short', 'sk_' . 'prod_validONEXabcdefgh', SK_TEST . 'valid ONEX', null, [SK_TEST . 'validONEXabcdefgh']] as $bad) {
        T::fails(Env::admin()->post('/api/admin.php', ['action' => 'stripe_connect', 'secretKey' => $bad]), 400, 'stripe_key_invalid', 'key ' . T::show($bad));
    }
    T::eq(count(Env::stripeRequests()), 0, 'badly shaped keys never reach Stripe');
    T::fails(stripe_connect(SK_TEST . 'rejectedByStripe0000'), 400, 'stripe_key_invalid', 'a key Stripe rejects');
    // No site address is stored yet (the admin was made without the claim): the first connect
    // takes it from its own request, and that request must be https.
    $siteOrigin = static fn () => Env::val("SELECT value FROM settings WHERE key = 'site_origin'");
    Env::db()->exec("DELETE FROM settings WHERE key = 'site_origin'");
    T::fails(stripe_connect(KEY_ONE, ['Host' => 'www.example.com']), 400, 'https_required', 'plain http on a public host');
    T::eq(Env::admin()->get('/api/admin.php?action=overview')['json']['settings']['stripe']['connected'], false, 'not connected after the refusals');
    T::eq(Env::stripeState()['webhooks'], [], 'nothing was created at Stripe');
    T::eq($siteOrigin(), null, 'and no site address was stored');

    // Behind https the webhook is registered on the public https address, which becomes the site address.
    $r = stripe_connect(KEY_ONE, ['Host' => 'www.example.com', 'X-Forwarded-Proto' => 'https']);
    T::passes($r, 'connect over https');
    $hooks = array_values(Env::stripeState()['webhooks']);
    T::eq($hooks[0]['url'] ?? null, 'https://www.example.com/api/webhook.php', 'webhook URL is <origin>/api/webhook.php');
    T::eq($siteOrigin(), 'https://www.example.com', 'the first connect stores the site address');
    T::eq(Env::admin()->get('/api/admin.php?action=overview')['json']['settings']['siteOrigin'], 'https://www.example.com', 'shown as settings.siteOrigin');

    // From now on the stored address decides, not the Host of whoever connects.
    T::passes(stripe_connect(KEY_ONE, ['Host' => 'evil.example', 'X-Forwarded-Proto' => 'https']), 'connect again with another Host');
    T::eq(array_values(array_unique(array_column(Env::stripeState()['webhooks'], 'url'))), ['https://www.example.com/api/webhook.php'], 'the webhook stays on the stored address');
    T::eq($siteOrigin(), 'https://www.example.com', 'and the stored address is unchanged');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => Env::$base]), 'the admin moves the site address to the test server');

    Env::stripeClearRequests();
    $r = stripe_connect();
    T::passes($r, 'connect');
    T::eq(array_keys($r['json']), ['ok', 'stripe', 'warning'], 'response keys');
    T::eq($r['json']['warning'], null, 'no warning');
    $s = $r['json']['stripe'];
    T::eq([$s['connected'], $s['mode'], $s['keyLast4'], $s['webhookOk']], [true, 'test', '1234', true], 'connected in test mode, last 4 shown');
    T::ok(!str_contains($r['body'], KEY_ONE) && !str_contains($r['body'], 'whsec_'), 'neither the key nor the signing secret is returned');
    $st = Env::stripeState();
    T::eq(array_column($st['products'], 'name'), [SSP_STRIPE_PRODUCT], 'one product, reused on the second connect');
    $prices = array_values($st['prices']);
    T::eq([count($prices), $prices[0]['currency'], $prices[0]['unit_amount'], $prices[0]['recurring']['interval'], $prices[0]['id']], [1, 'usd', 499, 'month', $s['priceId']], 'one monthly USD price of 499, reused');
    $hooks = array_values($st['webhooks']);
    T::eq(count($hooks), 2, 'one endpoint per URL');
    $hook = end($hooks);
    T::eq($hook['url'], Env::$base . '/api/webhook.php', 'webhook URL');
    T::eq($hook['enabled_events'], ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'], 'subscribed events');
    T::eq($hook['api_version'], SSP_STRIPE_VERSION, 'endpoint API version pinned');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'stripe_webhook_secret'"), $hook['secret'], 'signing secret stored');
    $cfg = array_values($st['portal_configs']);
    $cfg = end($cfg);
    T::eq([$cfg['features']['subscription_cancel']['enabled'], $cfg['features']['subscription_cancel']['mode'], $cfg['features']['payment_method_update']['enabled'], $cfg['default_return_url']], ['true', 'at_period_end', 'true', Env::$base . '/#/account'], 'portal: cancel at period end and update card');
    foreach ($st['requests'] as $q) {
        T::ok($q['version'] === SSP_STRIPE_VERSION && $q['key'] === KEY_ONE, "{$q['method']} {$q['path']} carries the key and the API version");
        T::ok($q['method'] !== 'POST' || (is_string($q['idem']) && strlen($q['idem']) >= 20), "{$q['method']} {$q['path']} Idempotency-Key");
    }
    $idem = array_filter(array_column($st['requests'], 'idem'));
    T::eq(count($idem), count(array_unique($idem)), 'each create has its own Idempotency-Key');

    // Connecting again replaces the endpoint for the same URL (its secret can only be read at creation).
    $oldId = $hook['id'];
    $oldSecret = $hook['secret'];
    T::passes(stripe_connect(), 'connect again');
    $hooks = array_values(array_filter(Env::stripeState()['webhooks'], static fn ($h) => $h['url'] === Env::$base . '/api/webhook.php'));
    T::eq(count($hooks), 1, 'still one endpoint for our URL');
    T::ok($hooks[0]['id'] !== $oldId && $hooks[0]['secret'] !== $oldSecret, 'it is a fresh endpoint with a fresh secret');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'stripe_webhook_secret'"), $hooks[0]['secret'], 'the new secret is the stored one');
    T::eq([count(Env::stripeState()['products']), count(Env::stripeState()['prices'])], [1, 1], 'product and price were reused');

    $me = Env::client()->get('/api/me.php');
    T::eq($me['json']['plan']['paymentsOn'], true, 'paymentsOn for visitors');
    foreach ([$me, Env::admin()->get('/api/admin.php?action=overview'), Env::admin()->get('/api/me.php')] as $res) {
        T::ok(!str_contains($res['body'], 'sk_test') && !str_contains($res['body'], 'whsec_'), 'no endpoint returns the key or the signing secret');
    }
    $ov = Env::admin()->get('/api/admin.php?action=overview')['json']['settings']['stripe'];
    T::eq([$ov['connected'], $ov['mode'], $ov['keyLast4'], $ov['priceId'], $ov['webhookOk']], [true, 'test', '1234', $s['priceId'], true], 'overview shows the connection');
});

T::test('stripe_connect: portal failure is a warning; restricted keys; price changes', function () {
    Env::stripeSet(['flags', 'portal_needs_plain_profile'], true);
    $r = stripe_connect();
    T::ok($r['status'] === 200 && array_key_exists('warning', $r['json']) && $r['json']['warning'] === null, 'portal settings retried without the policy links: ' . $r['body']);
    Env::stripeSet(['flags', 'portal_needs_plain_profile'], false);
    Env::stripeSet(['flags', 'fail'], ['POST /v1/billing_portal/configurations' => 400]);
    $r = stripe_connect();
    T::passes($r, 'connect still succeeds when the portal configuration cannot be created');
    T::ok(is_string($r['json']['warning']) && stripos($r['json']['warning'], 'portal') !== false, 'and says so in a warning: ' . T::show($r['json']['warning'] ?? null));
    T::eq($r['json']['stripe']['connected'], true, 'connected');
    Env::stripeSet(['flags', 'fail'], []);

    Env::stripeSet(['flags', 'fail'], ['POST /v1/webhook_endpoints' => 500]);
    $before = Env::val("SELECT value FROM settings WHERE key = 'stripe_webhook_secret'");
    $r = stripe_connect();
    T::fails($r, 502, 'stripe_error', 'connect fails when the webhook endpoint cannot be created');
    Env::stripeSet(['flags', 'fail'], []);

    T::passes(stripe_connect(RK_TEST . 'validONEXrestricted99'), 'a restricted key that cannot read the account is checked against the balance');
    T::passes(stripe_connect(), 'back to the normal key');

    // A new price for new subscribers when the owner changes the price.
    $admin = Env::admin();
    $old = $admin->get('/api/admin.php?action=overview')['json']['settings']['stripe']['priceId'];
    $r = $admin->post('/api/admin.php', ['action' => 'settings', 'priceCents' => 599]);
    T::passes($r, 'change the price');
    $new = $r['json']['settings']['stripe']['priceId'];
    T::ok($new !== $old, 'a new Stripe price is in use');
    $p = Env::stripeState()['prices'][$new];
    T::eq([$p['unit_amount'], $p['currency'], $p['recurring']['interval']], [599, 'usd', 'month'], 'the new price is $5.99 a month');
    T::eq(Env::client()->get('/api/me.php')['json']['plan']['priceLabel'], '$5.99', 'visitors see the new price');
    Env::stripeSet(['flags', 'fail'], ['POST /v1/prices' => 500, 'GET /v1/prices' => 500]);
    T::fails($admin->post('/api/admin.php', ['action' => 'settings', 'priceCents' => 699]), 502, 'stripe_error', 'Stripe refuses the new price');
    T::eq(Env::client()->get('/api/me.php')['json']['plan']['priceCents'], 599, 'so the price here did not change either');
    Env::stripeSet(['flags', 'fail'], []);
    $r = $admin->post('/api/admin.php', ['action' => 'settings', 'priceCents' => 499]);
    T::eq($r['json']['settings']['stripe']['priceId'], $old, 'going back reuses the earlier price');
    T::eq(count(Env::stripeState()['prices']), 2, 'no third price was made');
});

T::test('checkout: creates the right Checkout Session; coming back from it proves nothing', function () {
    Env::resetRates();
    Env::stripeClearRequests();
    [$c, $email, $id] = buyer();
    $r = $c->post('/api/checkout.php');
    T::passes($r, 'checkout');
    T::eq(array_keys($r['json']), ['ok', 'url'], 'response keys');
    T::ok(str_starts_with($r['json']['url'], 'https://checkout.stripe.test/c/cs_test_'), 'the URL is the one Stripe returned');
    $q = Env::stripeRequests('POST /v1/checkout/sessions');
    T::eq(count($q), 1, 'one session created');
    $p = $q[0]['params'];
    $priceId = Env::val("SELECT value FROM settings WHERE key = 'stripe_price_id'");
    T::eq($p['mode'], 'subscription', 'mode');
    T::eq($p['line_items'], [['price' => $priceId, 'quantity' => '1']], 'the stored price, quantity 1');
    T::eq($p['client_reference_id'], (string) $id, 'client_reference_id is the user id');
    T::eq($p['customer_email'] ?? null, $email, 'customer_email for a first purchase');
    T::ok(!isset($p['customer']), 'no customer id yet');
    T::eq($p['metadata'], ['user_id' => (string) $id], 'metadata on the session');
    T::eq($p['subscription_data'], ['metadata' => ['user_id' => (string) $id]], 'metadata on the subscription, and no Stripe-side trial');
    T::eq($p['success_url'], Env::$base . '/#/account?paid=1', 'success_url');
    T::eq($p['cancel_url'], Env::$base . '/#/pricing?canceled=1', 'cancel_url');
    T::eq($p['allow_promotion_codes'] ?? null, 'true', 'promotion codes allowed when no discount is pending');
    T::ok(!isset($p['discounts']), 'no discount');
    T::ok(is_string($q[0]['idem']) && $q[0]['idem'] !== '', 'Idempotency-Key');
    T::eq(Env::userRow($email)['stripe_checkout_id'], basename($r['json']['url']), 'the session id is remembered');

    foreach (['/api/me.php', '/api/me.php?paid=1', '/api/me.php?sync=1'] as $url) {
        T::eq($c->get($url)['json']['access']['tier'], 'free', "$url: still free, nobody paid");
    }
    Env::stripeSet(['flags', 'fail'], ['POST /v1/checkout/sessions' => 500]);
    $r = $c->post('/api/checkout.php');
    T::fails($r, 502, 'stripe_error', 'Stripe is having trouble');
    T::ok(!str_contains($r['body'], 'Injected'), 'Stripe\'s own words are not shown to visitors');
    Env::stripeSet(['flags', 'fail'], []);
});

T::test('site address: Stripe return URLs come from the stored address, not from the request Host', function () {
    Env::resetRates();
    $admin = Env::admin();
    $forged = [['Host' => 'evil.example'], ['Host' => 'evil.example', 'X-Forwarded-Proto' => 'https'], ['Host' => 'evil.example:444', 'X-Forwarded-Host' => 'evil.example', 'X-Forwarded-Proto' => 'https']];
    foreach ($forged as $i => $h) {
        [$c] = buyer();
        Env::stripeClearRequests();
        $r = $c->post('/api/checkout.php', [], $h);
        T::passes($r, "checkout sent with another Host still works ($i)");
        $p = Env::stripeRequests('POST /v1/checkout/sessions')[0]['params'];
        T::eq([$p['success_url'], $p['cancel_url']], [Env::$base . '/#/account?paid=1', Env::$base . '/#/pricing?canceled=1'], "success and cancel URLs use the stored address ($i)");
        T::ok(!str_contains(json_encode(Env::stripeRequests()), 'evil.example'), "the forged host reached Stripe nowhere ($i)");
    }
    [$s] = subscriber('origin');
    Env::stripeClearRequests();
    T::passes($s->post('/api/portal.php', [], $forged[1]), 'portal sent with another Host still works');
    T::eq(Env::stripeRequests('POST /v1/billing_portal/sessions')[0]['params']['return_url'], Env::$base . '/#/account', 'the portal return URL uses the stored address');

    // The setting is what moves the links.
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => 'https://www.example.com']), 'change the site address');
    [$c] = buyer();
    Env::stripeClearRequests();
    T::passes($c->post('/api/checkout.php'), 'checkout');
    T::eq(Env::stripeRequests('POST /v1/checkout/sessions')[0]['params']['success_url'], 'https://www.example.com/#/account?paid=1', 'checkout follows the setting');
    T::passes($s->post('/api/portal.php'), 'portal');
    T::eq(Env::stripeRequests('POST /v1/billing_portal/sessions')[0]['params']['return_url'], 'https://www.example.com/#/account', 'portal follows the setting');
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => Env::$base]), 'back to the test address');
});

T::test('checkout: requests of one account at the same moment leave exactly one open Checkout Session', function () {
    Env::resetRates();
    [$c, $email, $id] = buyer('twice');
    T::passes($c->post('/api/checkout.php'), 'an earlier checkout that was never paid');
    $handles = [];
    for ($i = 0; $i < 6; $i++) {
        $handles[] = $c->handle('POST', '/api/checkout.php', '{}', ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $res = parallel($handles);
    $ok = array_values(array_filter($res, static fn ($r) => $r['status'] === 200));
    // Requests that truly overlap lose (429); one that starts after another has finished replaces
    // that one's session, as two clicks in a row always did. Either way one session is left open.
    T::ok(count($ok) >= 1, 'at least one request gets a checkout URL: ' . implode(' ', array_column($res, 'status')));
    foreach ($res as $r) {
        if ($r['status'] !== 200) {
            T::fails($r, 429, 'rate_limited', 'the others are asked to try again');
        }
    }
    $open = array_keys(array_filter(Env::stripeState()['checkout_sessions'], static fn ($s) => ($s['params']['client_reference_id'] ?? null) === (string) $id && $s['status'] === 'open'));
    T::eq(count($open), 1, 'only one session of this account can still be paid');
    T::eq(Env::userRow($email)['stripe_checkout_id'], $open[0] ?? null, 'and it is the one the account remembers');
    T::ok(in_array($open[0] ?? null, array_map(static fn ($r) => basename((string) ($r['json']['url'] ?? '')), $ok), true), 'and its URL was handed out');
    // One after the other still works: the newer checkout replaces the older one.
    $r = $c->post('/api/checkout.php');
    T::passes($r, 'a later checkout');
    $open = array_keys(array_filter(Env::stripeState()['checkout_sessions'], static fn ($s) => ($s['params']['client_reference_id'] ?? null) === (string) $id && $s['status'] === 'open'));
    T::eq($open, [basename($r['json']['url'])], 'again exactly one open session');
});

T::test('checkout with a pending discount: coupon created once at Stripe and applied', function () {
    Env::resetRates();
    $half = mkcode(['code' => 'PAY-HALF3', 'kind' => 'discount', 'percentOff' => 50, 'months' => 3]);
    mkcode(['code' => 'PAY-TEN', 'kind' => 'discount', 'percentOff' => 10, 'months' => 0]);
    [$a, , $idA] = buyer();
    [$b] = buyer();
    T::passes($a->post('/api/redeem.php', ['code' => 'pay-half3']), 'redeem the discount');
    T::passes($b->post('/api/redeem.php', ['code' => 'PAY-HALF3']), 'second account redeems it too');
    Env::stripeClearRequests();
    T::passes($a->post('/api/checkout.php'), 'checkout');
    $coupons = Env::stripeRequests('POST /v1/coupons');
    T::eq(count($coupons), 1, 'the coupon is created at Stripe on first use');
    T::eq([$coupons[0]['params']['percent_off'], $coupons[0]['params']['duration'], $coupons[0]['params']['duration_in_months']], ['50', 'repeating', '3'], '50% off, repeating for 3 months');
    $couponId = Env::val('SELECT stripe_coupon_id FROM promo_codes WHERE id = ?', [$half['id']]);
    T::ok(isset(Env::stripeState()['coupons'][$couponId]), 'the coupon id is stored on the code');
    $p = Env::stripeRequests('POST /v1/checkout/sessions')[0]['params'];
    T::eq($p['discounts'], [['coupon' => $couponId]], 'the coupon is applied to the session');
    T::ok(!isset($p['allow_promotion_codes']), 'and the promotion-code box is off (Stripe allows one or the other)');
    T::passes($b->post('/api/checkout.php'), 'second account checks out');
    T::eq(count(Env::stripeRequests('POST /v1/coupons')), 1, 'the coupon is reused, not created again');
    T::eq($a->get('/api/me.php')['json']['access']['pendingDiscount']['code'] ?? null, 'PAY-HALF3', 'the discount stays pending until payment');

    // Paying clears the pending discount.
    [$session] = complete_at_stripe(Env::sql('SELECT stripe_checkout_id FROM users WHERE id = ?', [$idA])[0]['stripe_checkout_id'], $idA, 'disc');
    T::passes(Env::webhook('checkout.session.completed', $session), 'checkout completed');
    $acc = $a->get('/api/me.php')['json']['access'];
    T::eq([$acc['tier'], $acc['reason'], $acc['pendingDiscount']], ['premium', 'subscription', null], 'subscribed, pending discount cleared');

    // A forever discount, and a coupon someone deleted in the Stripe dashboard.
    [$c] = buyer();
    $c->post('/api/redeem.php', ['code' => 'PAY-TEN']);
    Env::stripeClearRequests();
    T::passes($c->post('/api/checkout.php'), 'checkout with the forever discount');
    $q = Env::stripeRequests('POST /v1/coupons')[0]['params'];
    T::eq([$q['percent_off'], $q['duration'], $q['duration_in_months'] ?? null], ['10', 'forever', null], '10% off forever');
    $tenCoupon = Env::val("SELECT stripe_coupon_id FROM promo_codes WHERE code = 'PAY-TEN'");
    $coupons = Env::stripeState()['coupons'];
    unset($coupons[$tenCoupon]);
    Env::stripeSet(['coupons'], $coupons);
    [$d] = buyer();
    $d->post('/api/redeem.php', ['code' => 'PAY-TEN']);
    T::passes($d->post('/api/checkout.php'), 'checkout after the coupon was deleted at Stripe');
    $again = Env::val("SELECT stripe_coupon_id FROM promo_codes WHERE code = 'PAY-TEN'");
    T::ok($again !== $tenCoupon && isset(Env::stripeState()['coupons'][$again]), 'the coupon was made again');
});

T::test('webhook: signature is checked (wrong secret, tampering, stale or missing timestamp)', function () {
    Env::resetRates();
    [$c, , $id] = buyer();
    [$session] = pay_at_stripe($c, $id, 'sig');
    $t = time();
    $eventsBefore = (int) Env::val('SELECT COUNT(*) FROM stripe_events');
    $bad = [
        'wrong secret' => ['secret' => 'whsec_' . 'not_the_secret'],
        'timestamp 301 s old' => ['t' => $t - 301],
        'timestamp 301 s ahead' => ['t' => $t + 301],
        'no v1' => ['header' => 't={t}'],
        'no timestamp' => ['header' => 'v1={sig}'],
        'empty header' => ['header' => ''],
        'v0 only' => ['header' => 't={t},v0={sig}'],
        'signature of other content' => ['header' => "t=$t,v1=" . hash_hmac('sha256', "$t.{}", Env::webhookSecret())],
        'timestamp changed after signing' => ['header' => 't=' . ($t - 5) . ',v1={sig}'],
        'garbage' => ['header' => 'lol=,,=,t=abc,v1=zz'],
    ];
    foreach ($bad as $what => $opt) {
        $r = Env::webhook('checkout.session.completed', $session, $opt);
        T::fails($r, 400, 'bad_signature', $what);
    }
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'none of them changed anything');
    T::eq((int) Env::val('SELECT COUNT(*) FROM stripe_events'), $eventsBefore, 'and none was recorded as handled');
    // Signed correctly but not an event.
    $t = time();
    $sig = hash_hmac('sha256', "$t.not json", Env::webhookSecret());
    T::fails(Env::client()->request('POST', '/api/webhook.php', 'not json', ['Stripe-Signature' => "t=$t,v1=$sig"]), 400, 'bad_request', 'valid signature, body is not an event');

    // Valid: 299 seconds old, two v1 signatures (a rolled secret), no X-SSP header, a foreign Origin.
    $r = Env::webhook('checkout.session.completed', $session, ['t' => time() - 299, 'header' => 't={t},v1=' . str_repeat('0', 64) . ',v1={sig},v0=abc']);
    T::eq([$r['status'], $r['json']], [200, ['ok' => true]], 'a valid event is accepted');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['until']], ['premium', 'subscription', null], 'premium by subscription, renewing (no end date)');
    T::eq([$a['sub']['status'], $a['sub']['cancelAtPeriodEnd']], ['active', false], 'sub status');
    T::ok(abs(strtotime($a['sub']['renewsAt']) - (time() + 30 * 86400)) < 5, 'renewsAt is the period end');
    $row = Env::sql('SELECT * FROM users WHERE id = ?', [$id])[0];
    T::eq([$row['stripe_customer_id'], $row['stripe_subscription_id'], $row['sub_status'], $row['stripe_checkout_id']], ['cus_sig', 'sub_sig', 'active', null], 'customer and subscription ids stored');
    T::fails($c->post('/api/checkout.php'), 409, 'already_subscribed', 'no second subscription');
});

T::test('webhook: duplicates are ignored; unknown users, other modes and unknown types change nothing', function () {
    [$c, , $id, $sub] = subscriber('dup');
    $ev = 'evt_fixed_' . bin2hex(random_bytes(4));
    $r = Env::webhook('customer.subscription.updated', ['cancel_at_period_end' => true] + $sub, ['id' => $ev, 'created' => time() + 10]);
    T::eq($r['json'], ['ok' => true], 'first delivery');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['cancelAtPeriodEnd'], true, 'applied');
    $r = Env::webhook('customer.subscription.updated', ['status' => 'canceled'] + $sub, ['id' => $ev, 'created' => time() + 20]);
    T::eq([$r['status'], $r['json']['ok'], $r['json']['duplicate'] ?? null], [200, true, true], 'the same event id again is acknowledged');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['sub']['status']], ['premium', 'active'], 'and not applied a second time');
    T::eq((int) Env::val('SELECT COUNT(*) FROM stripe_events WHERE id = ?', [$ev]), 1, 'recorded once');

    $before = Env::sql('SELECT * FROM users ORDER BY id');
    T::passes(Env::webhook('customer.subscription.updated', ['id' => 'sub_ghost', 'customer' => 'cus_ghost', 'status' => 'active', 'metadata' => ['user_id' => '99999999']]), 'event for an account that does not exist');
    T::passes(Env::webhook('checkout.session.completed', ['id' => 'cs_ghost', 'mode' => 'subscription', 'customer' => 'cus_ghost', 'subscription' => 'sub_ghost', 'client_reference_id' => '99999999']), 'checkout for an account that does not exist');
    T::passes(Env::webhook('customer.subscription.updated', ['id' => 'sub_x', 'customer' => 'cus_x', 'status' => 'active', 'metadata' => ['user_id' => "$id; DROP TABLE users"]]), 'metadata that is not a number');
    T::passes(Env::webhook('charge.succeeded', ['id' => 'ch_1', 'customer' => 'cus_dup']), 'an event type we do not handle');
    T::passes(Env::webhook('customer.subscription.updated', []), 'an empty object');
    $r = Env::webhook('customer.subscription.updated', ['status' => 'unpaid'] + $sub, ['livemode' => true, 'created' => time() + 30]);
    T::eq([$r['status'], $r['json']['ignored'] ?? null], [200, true], 'a live-mode event is ignored while a test key is connected');
    T::ok(Env::sql('SELECT * FROM users ORDER BY id') === $before, 'none of those changed any account');
    // With neither metadata nor customer, the stored subscription id still finds the account.
    T::passes(Env::webhook('customer.subscription.deleted', ['id' => 'sub_dup', 'status' => 'canceled'], ['created' => time() + 40]), 'deleted, identified by the subscription id alone');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'a deleted subscription gives no access');
});

T::test('webhook: cancel at period end, payment failed, unpaid, paid again, deleted', function () {
    [$c, , $id, $sub] = subscriber('life');
    $t = time();
    $end = $sub['current_period_end'];

    T::passes(Env::webhook('customer.subscription.updated', Env::subscription('sub_life', 'cus_life', $id, ['cancel_at_period_end' => true, 'current_period_end' => $end]), ['created' => $t + 1]), 'cancel at period end');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['until'], $a['sub']['cancelAtPeriodEnd'], $a['sub']['renewsAt']], ['premium', 'subscription', gmdate('Y-m-d\TH:i:s\Z', $end), true, null], 'still premium until the period end, not renewing');

    T::passes(Env::webhook('customer.subscription.updated', Env::subscription('sub_life', 'cus_life', $id, ['cancel_at_period_end' => false, 'current_period_end' => $end]), ['created' => $t + 2]), 'cancellation undone');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['until'], $a['sub']['cancelAtPeriodEnd']], [null, false], 'renewing again');

    // The invoice events carry no subscription object: the subscription is read from Stripe.
    Env::subscription('sub_life', 'cus_life', $id, ['status' => 'past_due', 'current_period_end' => $end]);
    T::passes(Env::webhook('invoice.payment_failed', ['id' => 'in_1', 'customer' => 'cus_life', 'subscription' => 'sub_life'], ['created' => $t + 3]), 'payment failed');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['sub']['status']], ['premium', 'subscription', 'past_due'], 'past_due keeps access while Stripe retries the card');

    T::passes(Env::webhook('customer.subscription.updated', Env::subscription('sub_life', 'cus_life', $id, ['status' => 'unpaid', 'current_period_end' => $end]), ['created' => $t + 4]), 'retries exhausted: unpaid');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['sub']['status']], ['free', 'none', 'unpaid'], 'unpaid gives no access');
    T::fails($c->post('/api/checkout.php'), 409, 'already_subscribed', 'an unpaid subscription is fixed in the portal, not by buying a second one');

    Env::subscription('sub_life', 'cus_life', $id, ['status' => 'active', 'current_period_end' => $end + 30 * 86400]);
    T::passes(Env::webhook('invoice.paid', ['id' => 'in_2', 'customer' => 'cus_life', 'parent' => ['subscription_details' => ['subscription' => 'sub_life', 'metadata' => ['user_id' => (string) $id]]]], ['created' => $t + 5]), 'invoice paid (newer API shape)');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['sub']['status'], $a['sub']['renewsAt']], ['premium', 'active', gmdate('Y-m-d\TH:i:s\Z', $end + 30 * 86400)], 'active again, next period');

    // Found by customer id when the metadata is missing; period end read from the item (newer API shape).
    $noMeta = Env::subscription('sub_life', 'cus_life', $id, ['metadata' => [], 'items' => ['data' => [['current_period_end' => $end + 60 * 86400, 'price' => ['unit_amount' => 499]]]]]);
    unset($noMeta['current_period_end']);
    Env::stripeSet(['subscriptions', 'sub_life'], $noMeta);
    T::passes(Env::webhook('customer.subscription.updated', $noMeta, ['created' => $t + 6]), 'event without metadata');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['renewsAt'], gmdate('Y-m-d\TH:i:s\Z', $end + 60 * 86400), 'matched by customer id; period end taken from the subscription item');

    T::passes(Env::webhook('customer.subscription.deleted', Env::subscription('sub_life', 'cus_life', $id, ['status' => 'canceled']), ['created' => $t + 7]), 'subscription deleted');
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['until'], $a['sub']['status'], $a['sub']['renewsAt']], ['free', 'none', null, 'canceled', null], 'free after the subscription ended');

    // After it ended the customer can subscribe again, and the same Stripe customer is reused.
    Env::stripeClearRequests();
    T::passes($c->post('/api/checkout.php'), 'checkout again');
    $p = Env::stripeRequests('POST /v1/checkout/sessions')[0]['params'];
    T::eq([$p['customer'] ?? null, isset($p['customer_email'])], ['cus_life', false], 'known customer id is reused instead of the email');
});

T::test('webhook: events that arrive out of order cannot roll the state back', function () {
    [$c, , $id, $sub] = subscriber('order');
    $t = time();
    $truth = Env::subscription('sub_order', 'cus_order', $id, ['cancel_at_period_end' => true]);
    T::passes(Env::webhook('customer.subscription.updated', $truth, ['created' => $t + 100]), 'the newer event arrives first');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['cancelAtPeriodEnd'], true, 'applied');
    // An older event (before the cancellation) shows up late.
    T::passes(Env::webhook('customer.subscription.updated', ['cancel_at_period_end' => false] + $truth, ['created' => $t + 50]), 'the older event arrives second');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['cancelAtPeriodEnd'], true, 'Stripe was asked for the truth; the stale payload was not applied');
    // Same second as the stored event: also settled by asking Stripe.
    T::passes(Env::webhook('customer.subscription.created', ['status' => 'incomplete'] + $truth, ['created' => $t + 100]), 'an event from the same second');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['status'], 'active', 'the "incomplete" snapshot did not overwrite "active"');
    // When Stripe cannot be asked: the older one is dropped, the same-second one is retried later.
    Env::stripeSet(['flags', 'fail'], ['GET /v1/subscriptions' => 500]);
    T::passes(Env::webhook('customer.subscription.updated', ['status' => 'unpaid'] + $truth, ['created' => $t + 60]), 'older event while Stripe is unreachable');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['status'], 'active', 'dropped');
    $r = Env::webhook('customer.subscription.updated', ['status' => 'unpaid'] + $truth, ['created' => $t + 100]);
    T::eq($r['status'], 503, 'same-second event while Stripe is unreachable: answered 503 so Stripe sends it again');
    T::eq($c->get('/api/me.php')['json']['access']['sub']['status'], 'active', 'and nothing changed');
    Env::stripeSet(['flags', 'fail'], []);
    // A deleted subscription is final even if an "updated" event comes after it.
    T::passes(Env::webhook('customer.subscription.deleted', Env::subscription('sub_order', 'cus_order', $id, ['status' => 'canceled']), ['created' => $t + 200]), 'deleted');
    T::passes(Env::webhook('customer.subscription.updated', ['status' => 'active'] + $truth, ['created' => $t + 150]), 'late update after the deletion');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'still ended');
    // An event for another, ended subscription of the same customer does not touch the active one.
    [$d, , $id2, $sub2] = subscriber('two');
    T::passes(Env::webhook('customer.subscription.deleted', ['id' => 'sub_old_one', 'customer' => 'cus_two', 'status' => 'canceled', 'metadata' => ['user_id' => (string) $id2]], ['created' => $t + 300]), 'another subscription of the same customer ends');
    T::eq($d->get('/api/me.php')['json']['access']['tier'], 'premium', 'the active one is untouched');
});

T::test('only this site\'s product counts: other subscriptions in the same Stripe account are ignored', function () {
    Env::resetRates();
    [$c, $email, $id] = buyer();
    $t = time();
    $foreign = ['id' => 'sub_other', 'object' => 'subscription', 'customer' => 'cus_other', 'status' => 'active', 'created' => $t,
        'current_period_end' => $t + 30 * 86400, 'metadata' => ['user_id' => (string) $id],
        'items' => ['data' => [['price' => ['unit_amount' => 9900, 'currency' => 'usd', 'product' => 'prod_something_else']]]]];
    Env::stripeSet(['subscriptions', 'sub_other'], $foreign);
    $before = Env::userRow($email);

    // Another shop in the same Stripe account whose metadata happens to carry the same user id.
    T::passes(Env::webhook('customer.subscription.created', $foreign, ['created' => $t + 1]), 'foreign subscription created');
    T::passes(Env::webhook('customer.subscription.updated', $foreign, ['created' => $t + 2]), 'foreign subscription updated');
    T::passes(Env::webhook('invoice.paid', ['id' => 'in_other', 'customer' => 'cus_other', 'subscription' => 'sub_other', 'subscription_details' => ['metadata' => ['user_id' => (string) $id]]], ['created' => $t + 3]), 'foreign invoice paid');
    T::passes(Env::webhook('checkout.session.completed', ['id' => 'cs_other_shop', 'mode' => 'subscription', 'status' => 'complete', 'customer' => 'cus_other', 'subscription' => 'sub_other', 'client_reference_id' => (string) $id, 'metadata' => ['user_id' => (string) $id]], ['created' => $t + 4]), 'foreign checkout completed');
    T::ok(Env::userRow($email) === $before, 'the account row is untouched (no customer id, no subscription)');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'and it gives no access');
    foreach ([['items' => ['data' => []]], ['items' => null], ['items' => ['data' => [['price' => ['product' => ['id' => 'prod_something_else']]]]]], ['items' => ['data' => ['x']]]] as $i => $shape) {
        T::passes(Env::webhook('customer.subscription.updated', $shape + $foreign, ['created' => $t + 10 + $i]), "odd shape $i");
    }
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'a subscription without our product never counts');

    // A pending discount survives the foreign checkout, too.
    mkcode(['code' => 'OURS-ONLY', 'kind' => 'discount', 'percentOff' => 20, 'months' => 1]);
    $c->post('/api/redeem.php', ['code' => 'OURS-ONLY']);
    T::passes(Env::webhook('checkout.session.completed', ['id' => 'cs_other_shop_2', 'mode' => 'subscription', 'status' => 'complete', 'customer' => 'cus_other', 'subscription' => 'sub_other', 'client_reference_id' => (string) $id]), 'another foreign checkout');
    T::eq($c->get('/api/me.php')['json']['access']['pendingDiscount']['code'] ?? null, 'OURS-ONLY', 'the pending discount is still there');

    // Our product, expanded form and the older "plan" form, made by hand in the dashboard (no metadata, known customer).
    [$session] = pay_at_stripe($c, $id, 'mine');
    T::passes(Env::webhook('checkout.session.completed', $session), 'our own checkout');
    T::eq($c->get('/api/me.php')['json']['access']['reason'], 'subscription', 'our own subscription counts');
    // With our subscription active, the customer also holds a foreign one: deleting the account leaves that one alone.
    Env::stripeSet(['subscriptions', 'sub_other_same_customer'], ['id' => 'sub_other_same_customer', 'customer' => 'cus_mine'] + $foreign);
    T::passes($c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 'delete the account');
    $subs = Env::stripeState()['subscriptions'];
    T::eq([$subs['sub_mine']['status'], $subs['sub_other_same_customer']['status']], ['canceled', 'active'], 'our subscription was cancelled; the other product\'s was not touched');

    [$d, $emailD, $idD] = buyer();
    Env::db()->prepare("UPDATE users SET stripe_customer_id = 'cus_hand' WHERE id = ?")->execute([$idD]);
    $hand = ['id' => 'sub_hand', 'object' => 'subscription', 'customer' => 'cus_hand', 'status' => 'active', 'created' => $t, 'current_period_end' => $t + 86400 * 365, 'metadata' => [],
        'plan' => ['amount' => 4999, 'product' => Env::productId()], 'items' => ['data' => [['price' => ['unit_amount' => 4999, 'product' => ['id' => Env::productId(), 'object' => 'product']]]]]];
    Env::stripeSet(['subscriptions', 'sub_hand'], $hand);
    T::passes(Env::webhook('customer.subscription.created', $hand, ['created' => $t + 20]), 'a subscription to our product made in the dashboard');
    $a = $d->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason']], ['premium', 'subscription'], 'counts, found by the customer id');
});

T::test('direct reads: sync after checkout, the 6-hour refresh, and failing soft', function () {
    Env::resetRates();
    // Paid, but the webhook never arrives.
    [$c, $email, $id] = buyer();
    pay_at_stripe($c, $id, 'sync');
    $sid = Env::userRow($email)['stripe_checkout_id'];
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'without the webhook an ordinary page load changes nothing');
    Env::stripeClearRequests();
    $a = $c->get('/api/me.php?sync=1')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['sub']['status'] ?? null], ['premium', 'subscription', 'active'], 'sync=1 reads the Checkout Session and the subscription from Stripe');
    T::eq(array_map(static fn ($q) => $q['method'] . ' ' . $q['path'], Env::stripeRequests()), ["GET /v1/checkout/sessions/$sid", 'GET /v1/subscriptions/sub_sync'], 'exactly those two reads');
    T::eq(Env::userRow($email)['stripe_customer_id'], 'cus_sync', 'customer id stored');

    // The session of somebody else is never applied.
    [$x, , $idX] = buyer();
    Env::db()->prepare('UPDATE users SET stripe_checkout_id = ? WHERE id = ?')->execute([$sid, $idX]);
    T::eq($x->get('/api/me.php?sync=1')['json']['access']['tier'], 'free', 'a completed session with another client_reference_id gives nothing');

    // sync is limited so it cannot be used to hammer Stripe.
    Env::stripeClearRequests();
    for ($i = 0; $i < 12; $i++) {
        $c->get('/api/me.php?sync=1');
    }
    T::ok(count(Env::stripeRequests()) <= 6, 'at most 6 sync reads per 5 minutes (' . count(Env::stripeRequests()) . ')');

    // Six hours: the stored state is refreshed on the next me.php.
    Env::subscription('sub_sync', 'cus_sync', $id, ['status' => 'canceled']);
    Env::stripeClearRequests();
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'premium', 'fresh state is trusted');
    T::eq(count(Env::stripeRequests()), 0, 'no Stripe call within six hours');
    Env::clock(6 * 3600 + 60);
    Env::stripeSet(['flags', 'fail'], ['GET /v1/subscriptions' => 500]);
    $r = $c->get('/api/me.php');
    T::eq([$r['status'], $r['json']['access']['tier']], [200, 'premium'], 'Stripe down: me.php still answers, state unchanged');
    $n = count(Env::stripeRequests());
    $c->get('/api/me.php');
    T::eq(count(Env::stripeRequests()), $n, 'and it is not retried on every page load');
    Env::stripeSet(['flags', 'fail'], []);
    Env::clock(6 * 3600 + 60 + 11 * 60);
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['sub']['status']], ['free', 'canceled'], 'ten minutes later the refresh works: the cancellation is picked up');
    Env::clock(0);

    // A subscription Stripe does not know gives no access after the refresh.
    [$g, $emailG, $idG] = buyer();
    Env::db()->prepare("UPDATE users SET stripe_customer_id = 'cus_none', stripe_subscription_id = 'sub_none', sub_status = 'active', sub_synced_at = ? WHERE id = ?")->execute([time() - 7 * 3600, $idG]);
    T::eq($g->get('/api/me.php')['json']['access']['tier'], 'free', 'unknown subscription: access ends');

    // No subscription id and no session, only a customer id: the customer's subscriptions are listed.
    [$h, $emailH, $idH] = buyer();
    Env::db()->prepare("UPDATE users SET stripe_customer_id = 'cus_list' WHERE id = ?")->execute([$idH]);
    Env::subscription('sub_list_old', 'cus_list', $idH, ['status' => 'canceled', 'created' => time() - 500]);
    Env::subscription('sub_list_new', 'cus_list', $idH, ['status' => 'active', 'created' => time() - 100]);
    Env::resetRates();
    $a = $h->get('/api/me.php?sync=1')['json']['access'];
    T::eq([$a['tier'], Env::userRow($emailH)['stripe_subscription_id']], ['premium', 'sub_list_new'], 'the active subscription of the customer is found');
});

T::test('checkout again after paying without a webhook: no second subscription', function () {
    Env::resetRates();
    [$c, , $id] = buyer();
    pay_at_stripe($c, $id, 'twice');
    $before = count(Env::stripeState()['checkout_sessions']);
    $r = $c->post('/api/checkout.php');
    T::fails($r, 409, 'already_subscribed', 'the earlier session turned out to be paid');
    T::eq(count(Env::stripeState()['checkout_sessions']), $before, 'no new session was created');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'premium', 'and the account is premium now');
    // An earlier session that is still open is closed before a new one is made.
    [$d, $emailD] = buyer();
    $first = basename($d->post('/api/checkout.php')['json']['url']);
    $second = basename($d->post('/api/checkout.php')['json']['url']);
    $sessions = Env::stripeState()['checkout_sessions'];
    T::eq([$sessions[$first]['status'], $sessions[$second]['status'], Env::userRow($emailD)['stripe_checkout_id']], ['expired', 'open', $second], 'old session expired, new one open and remembered');
});

T::test('portal: needs a Stripe customer; opens with the return URL and our configuration', function () {
    Env::resetRates();
    [$n] = buyer();
    T::fails($n->post('/api/portal.php'), 404, 'no_subscription', 'an account that never paid');
    [$c] = subscriber('portal');
    Env::stripeClearRequests();
    $r = $c->post('/api/portal.php');
    T::passes($r, 'portal');
    T::eq(array_keys($r['json']), ['ok', 'url'], 'keys');
    T::ok(str_starts_with($r['json']['url'], 'https://billing.stripe.test/p/'), 'the URL Stripe returned');
    $p = Env::stripeRequests('POST /v1/billing_portal/sessions')[0]['params'];
    T::eq([$p['customer'], $p['return_url'], $p['configuration']], ['cus_portal', Env::$base . '/#/account', Env::val("SELECT value FROM settings WHERE key = 'stripe_portal_config_id'")], 'customer, return_url and configuration');
    // Our configuration was deleted at Stripe: the account default is used.
    Env::stripeSet(['portal_configs'], []);
    T::passes($c->post('/api/portal.php'), 'portal without our configuration');
    T::passes(stripe_connect(), 'reconnect restores the configuration');
    // The customer no longer exists at Stripe.
    Env::stripeSet(['flags', 'missing_customers'], ['cus_portal']);
    T::fails($c->post('/api/portal.php'), 404, 'no_subscription', 'customer deleted at Stripe');
    Env::stripeSet(['flags', 'missing_customers'], []);
    Env::stripeSet(['flags', 'fail'], ['POST /v1/billing_portal/sessions' => 500]);
    T::fails($c->post('/api/portal.php'), 502, 'stripe_error', 'Stripe trouble');
    Env::stripeSet(['flags', 'fail'], []);
});

T::test('checkout with a customer Stripe no longer has falls back to the email', function () {
    Env::resetRates();
    [$c, $email, $id] = buyer();
    Env::db()->prepare("UPDATE users SET stripe_customer_id = 'cus_deleted' WHERE id = ?")->execute([$id]);
    Env::stripeSet(['flags', 'missing_customers'], ['cus_deleted']);
    Env::stripeClearRequests();
    T::passes($c->post('/api/checkout.php'), 'checkout');
    $q = Env::stripeRequests('POST /v1/checkout/sessions');
    T::eq([count($q), $q[1]['params']['customer_email'] ?? null, isset($q[1]['params']['customer'])], [2, $email, false], 'second try with the email');
    T::eq(Env::userRow($email)['stripe_customer_id'], null, 'the dead customer id was dropped');
    Env::stripeSet(['flags', 'missing_customers'], []);
});

T::test('deleting an account cancels the subscription first, and refuses when Stripe cannot confirm', function () {
    [$c, $email, $id] = subscriber('del');
    Env::stripeSet(['flags', 'fail'], ['DELETE /v1/subscriptions' => 500]);
    $r = $c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']);
    T::fails($r, 502, 'stripe_error', 'Stripe could not cancel');
    T::ok(Env::userRow($email) !== null && $c->get('/api/me.php')['json']['user'] !== null, 'the account is still there and signed in');
    T::eq(Env::stripeState()['subscriptions']['sub_del']['status'], 'active', 'the subscription is still active at Stripe');
    T::fails(Env::admin()->post('/api/admin.php', ['action' => 'user_delete', 'id' => $id]), 502, 'stripe_error', 'the admin cannot delete it either');
    T::ok(Env::userRow($email) !== null, 'still there');
    Env::stripeSet(['flags', 'fail'], []);

    Env::stripeClearRequests();
    T::eq($c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1'])['json'], ['ok' => true], 'deleted once Stripe answers');
    T::eq(Env::stripeState()['subscriptions']['sub_del']['status'], 'canceled', 'the subscription was cancelled at Stripe');
    T::ok(count(Env::stripeRequests('DELETE /v1/subscriptions/sub_del')) === 1, 'by a DELETE on the subscription');
    T::eq(Env::userRow($email), null, 'the account is gone');
    T::passes(Env::webhook('customer.subscription.deleted', ['id' => 'sub_del', 'customer' => 'cus_del', 'status' => 'canceled', 'metadata' => ['user_id' => (string) $id]]), 'the webhook that follows is harmless');

    // Admin deletion cancels too.
    [, $email2, $id2] = subscriber('del2');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'user_delete', 'id' => $id2]), 'admin deletes a subscriber');
    T::eq([Env::stripeState()['subscriptions']['sub_del2']['status'], Env::userRow($email2)], ['canceled', null], 'cancelled at Stripe, account gone');

    // "No such subscription" is not a reason to keep the account.
    Env::resetRates();
    [$g, $emailG, $idG] = buyer();
    Env::db()->prepare("UPDATE users SET stripe_subscription_id = 'sub_vanished', sub_status = 'active', sub_synced_at = ? WHERE id = ?")->execute([time(), $idG]);
    T::passes($g->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 'a subscription Stripe does not know does not block deletion');

    // Paid, webhook never came, account deleted: the subscription found through the session is cancelled.
    [$p, $emailP, $idP] = buyer();
    pay_at_stripe($p, $idP, 'late');
    T::passes($p->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 'delete right after paying');
    T::eq(Env::stripeState()['subscriptions']['sub_late']['status'], 'canceled', 'the just-bought subscription was cancelled');

    // An open checkout is closed so nobody can pay for a deleted account.
    [$o, $emailO] = buyer();
    $sid = basename($o->post('/api/checkout.php')['json']['url']);
    T::passes($o->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 'delete with a checkout page still open');
    T::eq(Env::stripeState()['checkout_sessions'][$sid]['status'], 'expired', 'the open Checkout Session was expired');

    // Every other subscription of the customer goes too.
    [$m, $emailM, $idM] = subscriber('multi');
    Env::subscription('sub_multi_b', 'cus_multi', $idM);
    T::passes($m->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 'delete a customer with two subscriptions');
    T::eq([Env::stripeState()['subscriptions']['sub_multi']['status'], Env::stripeState()['subscriptions']['sub_multi_b']['status']], ['canceled', 'canceled'], 'both cancelled');
});

T::test('reconnecting the same Stripe account re-reads every subscription (events sent while disconnected never arrived)', function () {
    T::passes(stripe_connect(), 'connected');
    [$c, $email, $id] = subscriber('gap');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'premium', 'subscribed');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'stripe_disconnect']), 'disconnect');
    // The subscription ends at Stripe while this site is not listening.
    Env::subscription('sub_gap', 'cus_gap', $id, ['status' => 'canceled']);
    T::passes(stripe_connect(), 'the same account again');
    T::eq(Env::userRow($email)['stripe_subscription_id'], 'sub_gap', 'the subscription is still on the account');
    Env::stripeClearRequests();
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq(array_map(static fn ($q) => $q['method'] . ' ' . $q['path'], Env::stripeRequests()), ['GET /v1/subscriptions/sub_gap'], 'the next ordinary page load asks Stripe, without waiting six hours');
    T::eq([$a['tier'], $a['sub']['status'] ?? null], ['free', 'canceled'], 'and the ended subscription gives no access any more');
});

T::test('stripe_disconnect, and connecting a different account or mode', function () {
    [$c, $email, $id] = subscriber('keep');
    $admin = Env::admin();
    $hookId = Env::val("SELECT value FROM settings WHERE key = 'stripe_webhook_id'");
    $r = $admin->post('/api/admin.php', ['action' => 'stripe_disconnect']);
    T::passes($r, 'disconnect');
    T::eq(array_slice($r['json']['stripe'], 0, 5), ['connected' => false, 'mode' => null, 'keyLast4' => null, 'priceId' => null, 'webhookOk' => false], 'disconnected');
    T::ok(!isset(Env::stripeState()['webhooks'][$hookId]), 'our webhook endpoint was removed at Stripe');
    T::eq((int) Env::val("SELECT COUNT(*) FROM settings WHERE key IN ('stripe_secret_key', 'stripe_webhook_secret')"), 0, 'key and signing secret are gone from the database');
    T::eq(Env::client()->get('/api/me.php')['json']['plan']['paymentsOn'], false, 'payments off');
    T::fails($c->post('/api/checkout.php'), 503, 'payments_off', 'checkout is off');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'premium', 'existing subscribers keep their access');
    T::fails($c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 503, 'payments_off', 'a subscriber cannot be deleted while the subscription cannot be cancelled');
    T::ok(Env::userRow($email) !== null, 'so the account stays');

    $r = stripe_connect();
    T::ok($r['status'] === 200 && array_key_exists('warning', $r['json']) && $r['json']['warning'] === null, 'same account again: no warning: ' . $r['body']);
    T::eq(Env::userRow($email)['sub_status'], 'active', 'subscriptions are kept');

    $r = stripe_connect(KEY_TWO);
    T::passes($r, 'connect another Stripe account');
    T::ok(is_string($r['json']['warning']) && str_contains($r['json']['warning'], 'different Stripe account'), 'warned: ' . T::show($r['json']['warning']));
    $row = Env::userRow($email);
    T::eq([$row['stripe_customer_id'], $row['stripe_subscription_id'], $row['sub_status']], [null, null, null], 'Stripe details of the other account were cleared');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'and give no access');
    T::eq((int) Env::val('SELECT COUNT(*) FROM promo_codes WHERE stripe_coupon_id IS NOT NULL'), 0, 'coupon ids of the other account were cleared');

    [$d, $email2] = subscriber('mode');
    $r = stripe_connect(SK_LIVE . 'validTWOXlivelive7777');
    T::passes($r, 'switch the same account from test to live');
    T::eq([$r['json']['stripe']['mode'], $r['json']['stripe']['keyLast4']], ['live', '7777'], 'live mode');
    T::eq(Env::userRow($email2)['sub_status'], null, 'test-mode subscriptions do not carry over to live');
    // A test-mode event is ignored now that a live key is connected.
    $r = Env::webhook('customer.subscription.updated', ['id' => 'sub_mode', 'customer' => 'cus_mode', 'status' => 'active', 'metadata' => ['user_id' => (string) Env::userRow($email2)['id']]], ['livemode' => false]);
    T::eq([$r['status'], $r['json']['ignored'] ?? null], [200, true], 'test event ignored in live mode');
    T::eq(Env::userRow($email2)['sub_status'], null, 'nothing applied');
    T::passes(stripe_connect(), 'back to the test account for the remaining suites');
});
