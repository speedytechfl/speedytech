<?php
declare(strict_types=1);
/**
 * Stripe, without the SDK: a small curl client, connecting an account, Checkout, the Billing
 * Portal, the webhook, and keeping each user's subscription state in step with Stripe.
 *
 * Access only ever changes from a signed webhook or from a direct read of Stripe's API with
 * the stored secret key. The browser coming back from Checkout proves nothing and changes nothing.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

const SSP_STRIPE_VERSION = '2024-06-20';
const SSP_STRIPE_PRODUCT = 'Speedy Sports Props Premium';
const SSP_STRIPE_EVENTS = [
    'checkout.session.completed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.paid',
    'invoice.payment_failed',
];
const SSP_SUB_REFRESH_SECONDS = 6 * 3600;

/** Stripe said no, or could not be reached ($http = 0). */
final class SspStripeError extends RuntimeException
{
    public function __construct(string $message, public int $http = 0, public ?string $stripeCode = null, public ?string $param = null)
    {
        parent::__construct($message);
    }

    public function isMissing(): bool
    {
        return $this->stripeCode === 'resource_missing' || $this->http === 404;
    }
}

/**
 * Stripe's address. Tests point it at a fake on this machine with SSP_STRIPE_API_BASE; that is
 * honoured only for a loopback http address, read from the real process environment of the
 * command-line / built-in server, so a mis-set variable can never send the secret key elsewhere.
 */
function ssp_stripe_base(): string
{
    $env = getenv('SSP_STRIPE_API_BASE', true);
    if (is_string($env) && in_array(PHP_SAPI, ['cli', 'cli-server'], true) && preg_match('#^http://(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$#', $env)) {
        return $env;
    }
    return 'https://api.stripe.com';
}

/** PHP-style nested form encoding, with true/false written the way Stripe reads them. */
function ssp_stripe_encode(array $params): string
{
    $flat = [];
    $walk = static function (mixed $v, string $k) use (&$flat, &$walk): void {
        if (is_array($v)) {
            foreach ($v as $kk => $vv) {
                $walk($vv, $k . '[' . $kk . ']');
            }
        } elseif (is_bool($v)) {
            $flat[] = rawurlencode($k) . '=' . ($v ? 'true' : 'false');
        } elseif ($v !== null) {
            $flat[] = rawurlencode($k) . '=' . rawurlencode((string) $v);
        }
    };
    foreach ($params as $k => $v) {
        $walk($v, (string) $k);
    }
    return implode('&', $flat);
}

/**
 * One call to Stripe. Returns the decoded JSON object; throws SspStripeError otherwise.
 * POSTs carry an Idempotency-Key, so the single retry after a network failure cannot create twice.
 */
function ssp_stripe(string $method, string $path, array $params = [], ?string $key = null, int $timeout = 20): array
{
    $key ??= ssp_setting('stripe_secret_key');
    if ($key === null || $key === '') {
        throw new SspStripeError('Stripe is not connected.');
    }
    $base = ssp_stripe_base();
    $url = $base . $path;
    $body = ssp_stripe_encode($params);
    $headers = ['Authorization: Bearer ' . $key, 'Stripe-Version: ' . SSP_STRIPE_VERSION, 'Accept: application/json'];
    if ($method === 'GET' || $method === 'DELETE') {
        if ($body !== '') {
            $url .= '?' . $body;
        }
    } else {
        $headers[] = 'Content-Type: application/x-www-form-urlencoded';
        $headers[] = 'Idempotency-Key: ssp-' . bin2hex(random_bytes(16));
    }
    $local = $base !== 'https://api.stripe.com';
    $last = 'no response';
    for ($attempt = 0; $attempt < 2; $attempt++) {
        $ch = curl_init($url);
        $opt = [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => min(5, $timeout),
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_USERAGENT => 'SpeedySportsProps/1.0',
            CURLOPT_PROTOCOLS => $local ? CURLPROTO_HTTP : CURLPROTO_HTTPS,
        ];
        if ($method !== 'GET' && $method !== 'DELETE') {
            $opt[CURLOPT_POSTFIELDS] = $body;
        }
        if ($local) {
            $opt[CURLOPT_PROXY] = ''; // the fake on this machine is never reached through a proxy
        }
        curl_setopt_array($ch, $opt);
        $res = curl_exec($ch);
        $http = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $errno = curl_errno($ch);
        curl_close($ch);
        if ($res === false || $errno !== 0 || $http === 0) {
            $last = 'network error ' . $errno;
            continue; // one retry; the same Idempotency-Key makes it safe
        }
        $json = json_decode((string) $res, true);
        if ($http >= 200 && $http < 300 && is_array($json)) {
            return $json;
        }
        $err = is_array($json) && is_array($json['error'] ?? null) ? $json['error'] : [];
        $msg = is_string($err['message'] ?? null) ? $err['message'] : "HTTP $http";
        throw new SspStripeError(
            $msg,
            $http === 0 ? 500 : $http,
            is_string($err['code'] ?? null) ? $err['code'] : null,
            is_string($err['param'] ?? null) ? $err['param'] : null
        );
    }
    throw new SspStripeError("Stripe could not be reached ($last).");
}

function ssp_stripe_connected(): bool
{
    $s = ssp_settings();
    return !empty($s['stripe_secret_key']) && !empty($s['stripe_price_id']) && !empty($s['stripe_webhook_secret']);
}

/** What the admin page may know about the connection. The secret key itself never leaves the server. */
function ssp_stripe_public(): array
{
    $s = ssp_settings();
    $connected = ssp_stripe_connected();
    $key = (string) ($s['stripe_secret_key'] ?? '');
    $last = $s['stripe_webhook_last_at'] ?? null;
    return [
        'connected' => $connected,
        'mode' => $connected ? ($s['stripe_mode'] ?? null) : null,
        'keyLast4' => $connected && strlen($key) >= 12 ? substr($key, -4) : null,
        'priceId' => $connected ? ($s['stripe_price_id'] ?? null) : null,
        'webhookOk' => $connected && !empty($s['stripe_webhook_id']),
        'webhookLastEventAt' => $connected ? ssp_iso($last) : null, // extra to the contract: proof the webhook really arrives
    ];
}

function ssp_stripe_api_error(SspStripeError $e, bool $detail = false): SspApiError
{
    ssp_log('stripe: ' . $e->getMessage() . ' (http ' . $e->http . ')');
    $msg = 'Our payment processor could not be reached. Please try again in a minute.';
    if ($detail) {
        // Admin only: Stripe's own words help fix the setup. http 0 means the call never got there.
        $msg = $e->http === 0 ? $e->getMessage() : 'Stripe did not accept that: ' . $e->getMessage();
    }
    return new SspApiError('stripe_error', $msg, 502);
}

// ---------- connect / disconnect (admin) ----------

/** Find or create the monthly USD price for $cents on the stored product. */
function ssp_stripe_price(string $key, string $productId, int $cents): string
{
    $list = ssp_stripe('GET', '/v1/prices', ['product' => $productId, 'active' => true, 'type' => 'recurring', 'limit' => 100], $key);
    foreach ($list['data'] ?? [] as $p) {
        $r = $p['recurring'] ?? [];
        if (($p['currency'] ?? '') === 'usd' && (int) ($p['unit_amount'] ?? -1) === $cents
            && ($r['interval'] ?? '') === 'month' && (int) ($r['interval_count'] ?? 1) === 1 && ($r['usage_type'] ?? 'licensed') === 'licensed') {
            return (string) $p['id'];
        }
    }
    $p = ssp_stripe('POST', '/v1/prices', [
        'product' => $productId,
        'currency' => 'usd',
        'unit_amount' => $cents,
        'recurring' => ['interval' => 'month'],
    ], $key);
    return (string) $p['id'];
}

/**
 * Connect a Stripe account: check the key, make sure the product, price, webhook endpoint and
 * portal configuration exist, then store everything in one go. Returns a warning string or null.
 */
function ssp_stripe_connect(mixed $rawKey): ?string
{
    $key = is_string($rawKey) ? trim($rawKey) : '';
    if (!preg_match('/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,240}$/', $key, $m)) {
        throw new SspApiError('stripe_key_invalid', 'That does not look like a Stripe secret key. It starts with sk_live_ or sk_test_.', 400);
    }
    $mode = $m[2];
    $origin = ssp_site_origin(true);
    $hookUrl = $origin . '/api/webhook.php';
    $warnings = [];
    try {
        // 1. The key works.
        $accountId = null;
        try {
            $acct = ssp_stripe('GET', '/v1/account', [], $key);
            $accountId = is_string($acct['id'] ?? null) ? $acct['id'] : null;
        } catch (SspStripeError $e) {
            if ($e->http === 401) {
                throw new SspApiError('stripe_key_invalid', 'Stripe did not accept that key. Copy the secret key again from the Stripe dashboard.', 400);
            }
            if ($e->http === 0) {
                throw $e;
            }
            ssp_stripe('GET', '/v1/balance', [], $key); // a restricted key may not read the account
        }

        // 2. Product (reused by name) and price.
        $productId = null;
        $products = ssp_stripe('GET', '/v1/products', ['active' => true, 'limit' => 100], $key);
        foreach ($products['data'] ?? [] as $p) {
            if (($p['name'] ?? '') === SSP_STRIPE_PRODUCT) {
                $productId = (string) $p['id'];
                break;
            }
        }
        if ($productId === null) {
            $p = ssp_stripe('POST', '/v1/products', ['name' => SSP_STRIPE_PRODUCT], $key);
            $productId = (string) $p['id'];
        }
        $cents = ssp_price_cents();
        $priceId = ssp_stripe_price($key, $productId, $cents);

        // 3. Webhook endpoint. The signing secret is only shown when an endpoint is created,
        //    so an endpoint left by an earlier connect is replaced.
        $hooks = ssp_stripe('GET', '/v1/webhook_endpoints', ['limit' => 100], $key);
        foreach ($hooks['data'] ?? [] as $h) {
            if (($h['url'] ?? '') === $hookUrl && is_string($h['id'] ?? null)) {
                ssp_stripe('DELETE', '/v1/webhook_endpoints/' . rawurlencode($h['id']), [], $key);
            }
        }
        $hook = ssp_stripe('POST', '/v1/webhook_endpoints', [
            'url' => $hookUrl,
            'enabled_events' => SSP_STRIPE_EVENTS,
            'api_version' => SSP_STRIPE_VERSION,
            'description' => 'Speedy Sports Props subscriptions',
        ], $key);
        $hookSecret = is_string($hook['secret'] ?? null) ? $hook['secret'] : '';
        if ($hookSecret === '' || !is_string($hook['id'] ?? null)) {
            throw new SspStripeError('Stripe created the webhook endpoint but returned no signing secret.', 500);
        }

        // 4. Billing portal: cancel, and update the card. Not fatal when it cannot be created.
        $portalId = null;
        $portal = [
            'features' => [
                'subscription_cancel' => ['enabled' => true, 'mode' => 'at_period_end'],
                'payment_method_update' => ['enabled' => true],
                'invoice_history' => ['enabled' => true],
            ],
            'default_return_url' => $origin . '/#/account',
        ];
        $profiles = [
            ['headline' => 'Speedy Sports Props', 'privacy_policy_url' => $origin . '/#/privacy', 'terms_of_service_url' => $origin . '/#/terms'],
            ['headline' => 'Speedy Sports Props'],
        ];
        $portalError = null;
        foreach ($profiles as $profile) {
            try {
                $cfg = ssp_stripe('POST', '/v1/billing_portal/configurations', $portal + ['business_profile' => $profile], $key);
                $portalId = is_string($cfg['id'] ?? null) ? $cfg['id'] : null;
                $portalError = null;
                break;
            } catch (SspStripeError $e) {
                $portalError = $e->getMessage();
            }
        }
        if ($portalId === null) {
            $warnings[] = 'The billing portal settings could not be saved (' . ($portalError ?? 'no answer') . '). Payments work; open Settings > Billing > Customer portal in Stripe and save it once so customers can cancel and change cards.';
        }
    } catch (SspStripeError $e) {
        throw ssp_stripe_api_error($e, true);
    }

    $cleared = ssp_tx(static function () use ($key, $mode, $accountId, $productId, $priceId, $cents, $hook, $hookSecret, $hookUrl, $portalId, $origin): int {
        $s = ssp_settings(true);
        $oldMode = $s['stripe_mode'] ?? null;
        $oldAccount = $s['stripe_account_id'] ?? null;
        $changed = ($oldMode !== null && $oldMode !== $mode)
            || ($oldAccount !== null && $accountId !== null && $oldAccount !== $accountId);
        $cleared = 0;
        if ($changed) {
            // Customers, subscriptions and coupons of the other account or mode mean nothing here.
            $cleared = (int) ssp_val('SELECT COUNT(*) FROM users WHERE stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL');
            ssp_q('UPDATE users SET stripe_customer_id = NULL, stripe_subscription_id = NULL, stripe_checkout_id = NULL, sub_status = NULL,
                   sub_period_end = NULL, sub_cancel_at_period_end = 0, sub_price_cents = NULL, sub_event_at = NULL, sub_synced_at = NULL');
            ssp_q('UPDATE promo_codes SET stripe_coupon_id = NULL');
        } else {
            // Events Stripe sent while nothing was connected never arrived here. Have every stored
            // subscription read again from Stripe the next time its owner loads the page, instead
            // of trusting the old state for up to six more hours.
            ssp_q('UPDATE users SET sub_synced_at = NULL WHERE stripe_subscription_id IS NOT NULL');
        }
        foreach ([
            'stripe_secret_key' => $key,
            'stripe_mode' => $mode,
            'stripe_account_id' => $accountId ?? ($changed ? null : $oldAccount),
            'stripe_product_id' => $productId,
            'stripe_price_id' => $priceId,
            'stripe_price_cents' => (string) $cents,
            'stripe_webhook_id' => (string) $hook['id'],
            'stripe_webhook_secret' => $hookSecret,
            'stripe_webhook_url' => $hookUrl,
            'stripe_portal_config_id' => $portalId,
            'stripe_webhook_last_at' => null,
        ] as $k => $v) {
            ssp_set_setting($k, $v);
        }
        if (ssp_clean_origin(ssp_setting('site_origin')) === null) {
            ssp_set_setting('site_origin', ssp_clean_origin($origin)); // first connect: this is the site's address
        }
        return $cleared;
    });
    if ($cleared > 0) {
        $warnings[] = "This is a different Stripe account or mode than before, so the stored Stripe details of $cleared account(s) were cleared.";
    }
    return $warnings ? implode(' ', $warnings) : null;
}

/** Forget the key and the signing secret, and remove our webhook endpoint at Stripe (best effort). */
function ssp_stripe_disconnect(): void
{
    $hookId = ssp_setting('stripe_webhook_id');
    if ($hookId !== null && ssp_setting('stripe_secret_key') !== null) {
        try {
            ssp_stripe('DELETE', '/v1/webhook_endpoints/' . rawurlencode($hookId), [], null, 10);
        } catch (SspStripeError $e) {
            ssp_log('stripe disconnect: webhook endpoint not removed: ' . $e->getMessage());
        }
    }
    ssp_tx(static function (): void {
        // stripe_mode and stripe_account_id stay, so a later connect can tell a different account.
        foreach (['stripe_secret_key', 'stripe_product_id', 'stripe_price_id', 'stripe_price_cents', 'stripe_webhook_id', 'stripe_webhook_secret', 'stripe_webhook_url', 'stripe_portal_config_id', 'stripe_webhook_last_at'] as $k) {
            ssp_set_setting($k, null);
        }
    });
}

/** The price changed in the admin page: new subscribers get a new Stripe price. */
function ssp_stripe_reprice(int $cents): void
{
    if (!ssp_stripe_connected() || (string) ssp_setting('stripe_price_cents') === (string) $cents) {
        return;
    }
    try {
        $priceId = ssp_stripe_price((string) ssp_setting('stripe_secret_key'), (string) ssp_setting('stripe_product_id'), $cents);
    } catch (SspStripeError $e) {
        throw ssp_stripe_api_error($e, true);
    }
    ssp_set_setting('stripe_price_id', $priceId);
    ssp_set_setting('stripe_price_cents', (string) $cents);
}

// ---------- checkout and portal ----------

/** The Stripe coupon for a discount code, created on first use. */
function ssp_stripe_coupon(array $code, bool $fresh = false): string
{
    if (!$fresh && !empty($code['stripe_coupon_id'])) {
        return (string) $code['stripe_coupon_id'];
    }
    $months = (int) $code['months'];
    $params = [
        'percent_off' => (int) $code['percent_off'],
        'duration' => $months === 0 ? 'forever' : 'repeating',
        'name' => substr((string) $code['code'], 0, 40),
        'metadata' => ['ssp_code' => (string) $code['code']],
    ];
    if ($months > 0) {
        $params['duration_in_months'] = $months;
    }
    $coupon = ssp_stripe('POST', '/v1/coupons', $params);
    ssp_q('UPDATE promo_codes SET stripe_coupon_id = ? WHERE id = ?', [(string) $coupon['id'], $code['id']]);
    return (string) $coupon['id'];
}

function ssp_api_checkout(): array
{
    ssp_post_json();
    $user = ssp_require_user();
    if (!ssp_stripe_connected()) {
        throw new SspApiError('payments_off', 'Subscriptions are not open yet. Please check back soon.', 503);
    }
    $origin = ssp_site_origin(true);
    $subscribed = static fn (array $u): bool => $u['sub_status'] !== null && in_array($u['sub_status'], ['active', 'trialing', 'past_due', 'unpaid', 'paused'], true);
    $already = new SspApiError('already_subscribed', 'You already have a subscription. Use Manage billing to change it.', 409);
    if ($subscribed($user)) {
        throw $already;
    }
    ssp_rate_guard(['checkout_user' => (string) $user['id']], 'Too many checkout attempts.');
    try {
        // A checkout this account started earlier may have been paid without the webhook reaching
        // us yet: look before selling a second subscription.
        if ($user['stripe_checkout_id'] !== null) {
            try {
                $old = ssp_stripe('GET', '/v1/checkout/sessions/' . rawurlencode((string) $user['stripe_checkout_id']), [], null, 10);
                if (($old['status'] ?? '') === 'complete') {
                    ssp_stripe_checkout_done($user, $old);
                    $user = ssp_user_by_id((int) $user['id']) ?? $user;
                    if ($subscribed($user)) {
                        throw $already;
                    }
                } elseif (($old['status'] ?? '') === 'open') {
                    ssp_stripe('POST', '/v1/checkout/sessions/' . rawurlencode((string) $old['id']) . '/expire', [], null, 10);
                }
            } catch (SspStripeError $e) {
                if ($e->http === 0) {
                    throw $e; // Stripe unreachable: do not risk a second subscription
                }
            }
        }
        $params = [
            'mode' => 'subscription',
            'line_items' => [['price' => (string) ssp_setting('stripe_price_id'), 'quantity' => 1]],
            'client_reference_id' => (string) $user['id'],
            'metadata' => ['user_id' => (string) $user['id']],
            'subscription_data' => ['metadata' => ['user_id' => (string) $user['id']]],
            'success_url' => $origin . '/#/account?paid=1',
            'cancel_url' => $origin . '/#/pricing?canceled=1',
        ];
        if ($user['stripe_customer_id'] !== null) {
            $params['customer'] = (string) $user['stripe_customer_id'];
        } else {
            $params['customer_email'] = (string) $user['email'];
        }
        $code = $user['pending_code_id'] === null ? null : ssp_row('SELECT * FROM promo_codes WHERE id = ? AND kind = ?', [$user['pending_code_id'], 'discount']);
        if ($code !== null) {
            $params['discounts'] = [['coupon' => ssp_stripe_coupon($code)]];
        } else {
            $params['allow_promotion_codes'] = true; // Stripe allows either a discount or the promo-code box, not both
        }
        $session = null;
        for ($try = 0; $try < 3 && $session === null; $try++) {
            try {
                $session = ssp_stripe('POST', '/v1/checkout/sessions', $params);
            } catch (SspStripeError $e) {
                $param = (string) $e->param;
                if ($try < 2 && $e->isMissing() && isset($params['customer']) && str_contains($param . ' ' . $e->getMessage(), 'customer')) {
                    // The stored customer no longer exists at Stripe: start over with the email.
                    unset($params['customer']);
                    $params['customer_email'] = (string) $user['email'];
                    ssp_q('UPDATE users SET stripe_customer_id = NULL WHERE id = ?', [$user['id']]);
                } elseif ($try < 2 && $e->isMissing() && $code !== null && str_contains($param . ' ' . $e->getMessage(), 'coupon')) {
                    // The coupon was deleted at Stripe: make it again.
                    $params['discounts'] = [['coupon' => ssp_stripe_coupon($code, true)]];
                } else {
                    throw $e;
                }
            }
        }
    } catch (SspStripeError $e) {
        throw ssp_stripe_api_error($e);
    }
    $url = $session['url'] ?? null;
    if (!is_string($url) || !preg_match('#^https?://#', $url) || !is_string($session['id'] ?? null)) {
        ssp_log('stripe: checkout session without url');
        throw new SspApiError('stripe_error', 'Our payment processor could not be reached. Please try again in a minute.', 502);
    }
    // Remembered only when no other request of this account got there first (or the earlier
    // checkout was paid meanwhile). Otherwise several sessions would stay open and payable, with
    // only the last one known here: two subscriptions, or one for an account deleted since.
    $st = ssp_q('UPDATE users SET stripe_checkout_id = ? WHERE id = ? AND stripe_checkout_id IS ?', [$session['id'], $user['id'], $user['stripe_checkout_id']]);
    if ($st->rowCount() !== 1) {
        try {
            ssp_stripe('POST', '/v1/checkout/sessions/' . rawurlencode($session['id']) . '/expire', [], null, 10);
        } catch (SspStripeError $e) {
            ssp_log('stripe: surplus checkout session not expired: ' . $e->getMessage());
        }
        throw new SspApiError('rate_limited', 'A checkout is already being opened for this account. Please try again in a moment.', 429, 2);
    }
    return ['ok' => true, 'url' => $url];
}

function ssp_api_portal(): array
{
    ssp_post_json();
    $user = ssp_require_user();
    if (!ssp_stripe_connected()) {
        throw new SspApiError('payments_off', 'Billing is not available right now. Please check back soon.', 503);
    }
    $none = new SspApiError('no_subscription', 'There is no subscription on this account yet.', 404);
    if ($user['stripe_customer_id'] === null) {
        throw $none;
    }
    $origin = ssp_site_origin(true);
    ssp_rate_guard(['checkout_user' => (string) $user['id']], 'Too many attempts.');
    $params = ['customer' => (string) $user['stripe_customer_id'], 'return_url' => $origin . '/#/account'];
    $config = ssp_setting('stripe_portal_config_id');
    if ($config !== null) {
        $params['configuration'] = $config;
    }
    try {
        try {
            $session = ssp_stripe('POST', '/v1/billing_portal/sessions', $params);
        } catch (SspStripeError $e) {
            if (!$e->isMissing()) {
                throw $e;
            }
            if (str_contains((string) $e->param . ' ' . $e->getMessage(), 'customer')) {
                throw $none;
            }
            unset($params['configuration']); // our configuration is gone: use the account's default
            $session = ssp_stripe('POST', '/v1/billing_portal/sessions', $params);
        }
    } catch (SspStripeError $e) {
        throw ssp_stripe_api_error($e);
    }
    $url = $session['url'] ?? null;
    if (!is_string($url) || !preg_match('#^https?://#', $url)) {
        throw new SspApiError('stripe_error', 'Our payment processor could not be reached. Please try again in a minute.', 502);
    }
    return ['ok' => true, 'url' => $url];
}

// ---------- subscription state ----------

/**
 * Is this a subscription to OUR product? The webhook receives the events of the whole Stripe
 * account, which may also sell other things (another site, something made by hand in the
 * dashboard). Only a subscription that contains the product this site created can give access
 * here or be cancelled from here. Unknown shape: no.
 */
function ssp_stripe_sub_is_ours(array $sub): bool
{
    $ours = ssp_setting('stripe_product_id');
    if ($ours === null || $ours === '') {
        return false;
    }
    $items = is_array($sub['items']['data'] ?? null) ? $sub['items']['data'] : [];
    $items[] = $sub; // older API versions also carry a top-level "plan"
    foreach ($items as $item) {
        if (!is_array($item)) {
            continue;
        }
        foreach ([$item['price']['product'] ?? null, $item['plan']['product'] ?? null] as $product) {
            if (is_array($product)) {
                $product = $product['id'] ?? null; // expanded
            }
            if (is_string($product) && hash_equals($ours, $product)) {
                return true;
            }
        }
    }
    return false;
}

/** End of the paid period, wherever this API version keeps it. */
function ssp_stripe_period_end(array $sub): ?int
{
    $v = $sub['current_period_end'] ?? ($sub['items']['data'][0]['current_period_end'] ?? null);
    return is_int($v) || (is_string($v) && ctype_digit($v)) ? (int) $v : null;
}

/**
 * Copy a Stripe subscription object onto a user row.
 * $eventAt: the webhook event's creation time, or null for a direct read of the API.
 * A subscription other than the stored one only takes over when the stored one gives no access
 * and the new one has not ended. Returns whether the row was written.
 */
function ssp_stripe_apply_sub(array $user, array $sub, ?int $eventAt): bool
{
    $sid = $sub['id'] ?? null;
    $status = $sub['status'] ?? null;
    if (!is_string($sid) || $sid === '' || !is_string($status) || $status === '') {
        return false;
    }
    $stored = $user['stripe_subscription_id'];
    $same = $stored !== null && $stored === $sid;
    // The stored subscription was checked when it was first accepted; anything else must prove itself.
    if (!$same && !ssp_stripe_sub_is_ours($sub)) {
        ssp_log('stripe: subscription ' . substr($sid, 0, 80) . ' is not for this site\'s product; ignored');
        return false;
    }
    if ($stored !== null && !$same) {
        $storedGood = $user['sub_status'] !== null && in_array($user['sub_status'], SSP_SUB_GOOD, true);
        if ($storedGood || in_array($status, SSP_SUB_ENDED, true)) {
            return false;
        }
    }
    $periodEnd = ssp_stripe_period_end($sub);
    $cancelAt = is_int($sub['cancel_at'] ?? null) ? (int) $sub['cancel_at'] : null;
    $cancels = !in_array($status, SSP_SUB_ENDED, true)
        && (!empty($sub['cancel_at_period_end']) || ($cancelAt !== null && ($periodEnd === null || $cancelAt <= $periodEnd + 86400)));
    if ($cancels && $cancelAt !== null && ($periodEnd === null || $cancelAt < $periodEnd)) {
        $periodEnd = $cancelAt;
    }
    $cents = $sub['items']['data'][0]['price']['unit_amount'] ?? ($sub['plan']['amount'] ?? null);
    $customer = is_string($sub['customer'] ?? null) ? $sub['customer'] : (is_string($sub['customer']['id'] ?? null) ? $sub['customer']['id'] : null);
    $newEventAt = $eventAt ?? ($same ? $user['sub_event_at'] : null);
    ssp_q(
        'UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = ?, sub_status = ?, sub_period_end = ?,
                sub_cancel_at_period_end = ?, sub_price_cents = ?, sub_event_at = ?, sub_synced_at = ? WHERE id = ?',
        [$customer, $sid, $status, $periodEnd, $cancels ? 1 : 0, is_int($cents) ? $cents : null, $newEventAt, ssp_now(), $user['id']]
    );
    if (!$same && in_array($status, SSP_SUB_GOOD, true)) {
        // A new paid subscription: the checkout that made it is finished and its discount is spent.
        ssp_q('UPDATE users SET pending_code_id = NULL, stripe_checkout_id = NULL WHERE id = ?', [$user['id']]);
    }
    return true;
}

/** Read one subscription from Stripe and apply it. */
function ssp_stripe_fetch_apply(array $user, string $subId, int $timeout = 10): bool
{
    $sub = ssp_stripe('GET', '/v1/subscriptions/' . rawurlencode($subId), [], null, $timeout);
    return ssp_stripe_apply_sub($user, $sub, null);
}

/**
 * A completed Checkout session (from the webhook or read from the API) for this user.
 * Only the session this site started for the account ($mine) may change the account directly.
 * Any other session (an older one, or one made elsewhere in the same Stripe account that happens
 * to name this user) can only bring in its subscription, which is then checked on its own.
 */
function ssp_stripe_checkout_done(array $user, array $session): void
{
    if (($session['mode'] ?? '') !== 'subscription') {
        return;
    }
    $mine = $user['stripe_checkout_id'] !== null && is_string($session['id'] ?? null) && hash_equals((string) $user['stripe_checkout_id'], $session['id']);
    if ($mine) {
        $customer = is_string($session['customer'] ?? null) ? $session['customer'] : null;
        ssp_q('UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id), pending_code_id = NULL, stripe_checkout_id = NULL WHERE id = ?', [$customer, $user['id']]);
    }
    $subId = is_string($session['subscription'] ?? null) ? $session['subscription'] : (is_string($session['subscription']['id'] ?? null) ? $session['subscription']['id'] : null);
    if ($subId === null) {
        return;
    }
    $user = ssp_user_by_id((int) $user['id']) ?? $user;
    try {
        ssp_stripe_fetch_apply($user, $subId);
    } catch (SspStripeError $e) {
        // Remember the id; the subscription events (or the next refresh) bring the status.
        ssp_log('stripe: subscription not readable after checkout: ' . $e->getMessage());
        $storedGood = $user['sub_status'] !== null && in_array($user['sub_status'], SSP_SUB_GOOD, true);
        if ($mine && !$storedGood && $user['stripe_subscription_id'] !== $subId) {
            ssp_q('UPDATE users SET stripe_subscription_id = ?, sub_status = NULL, sub_period_end = NULL, sub_cancel_at_period_end = 0, sub_event_at = NULL, sub_synced_at = NULL WHERE id = ?', [$subId, $user['id']]);
        }
    }
}

/**
 * Bring a user's subscription up to date straight from Stripe: when the stored state is older
 * than six hours, or ($force) right after Checkout. Network trouble is logged and ignored.
 * Returns true when the row may have changed.
 */
function ssp_stripe_refresh_user(array $u, bool $force): bool
{
    $now = ssp_now();
    $subId = $u['stripe_subscription_id'];
    $live = $subId !== null && ($u['sub_status'] === null || !in_array($u['sub_status'], SSP_SUB_ENDED, true));
    if ($force) {
        if (ssp_rate_hit(['sync_user' => (string) $u['id']]) === null) {
            return false;
        }
    } elseif (!$live || ($u['sub_synced_at'] !== null && $now - (int) $u['sub_synced_at'] < SSP_SUB_REFRESH_SECONDS)) {
        return false;
    }
    try {
        if ($live) {
            try {
                ssp_stripe_fetch_apply($u, (string) $subId, 8);
            } catch (SspStripeError $e) {
                if (!$e->isMissing()) {
                    throw $e;
                }
                // Stripe has no such subscription: it gives no access.
                ssp_q("UPDATE users SET sub_status = 'canceled', sub_cancel_at_period_end = 0, sub_synced_at = ? WHERE id = ? AND stripe_subscription_id = ?", [$now, $u['id'], $subId]);
            }
            return true;
        }
        if ($u['stripe_checkout_id'] !== null) {
            $s = ssp_stripe('GET', '/v1/checkout/sessions/' . rawurlencode((string) $u['stripe_checkout_id']), [], null, 8);
            if (($s['status'] ?? '') === 'complete' && (string) ($s['client_reference_id'] ?? '') === (string) $u['id']) {
                ssp_stripe_checkout_done($u, $s);
                return true;
            }
            return false;
        }
        if ($u['stripe_customer_id'] !== null) {
            $list = ssp_stripe('GET', '/v1/subscriptions', ['customer' => (string) $u['stripe_customer_id'], 'status' => 'all', 'limit' => 20], null, 8);
            $best = null;
            foreach ($list['data'] ?? [] as $sub) {
                $st = (string) ($sub['status'] ?? '');
                if (!is_array($sub) || in_array($st, SSP_SUB_ENDED, true) || !ssp_stripe_sub_is_ours($sub)) {
                    continue;
                }
                $rank = [in_array($st, SSP_SUB_GOOD, true) ? 1 : 0, (int) ($sub['created'] ?? 0)];
                if ($best === null || $rank > $best[0]) {
                    $best = [$rank, $sub];
                }
            }
            if ($best !== null) {
                return ssp_stripe_apply_sub($u, $best[1], null);
            }
        }
        return false;
    } catch (SspStripeError $e) {
        ssp_log('stripe refresh: ' . $e->getMessage());
        if ($live) {
            // Try again in ten minutes rather than on every page load.
            ssp_q('UPDATE users SET sub_synced_at = ? WHERE id = ?', [$now - SSP_SUB_REFRESH_SECONDS + 600, $u['id']]);
        }
        return false;
    }
}

/**
 * Before an account is deleted: stop everything Stripe would keep charging for. Throws (and so
 * blocks the deletion) unless Stripe confirmed each cancellation or said the subscription does
 * not exist.
 */
function ssp_stripe_cancel_for_user(array $u): void
{
    $subId = $u['stripe_subscription_id'];
    $live = $subId !== null && ($u['sub_status'] === null || !in_array($u['sub_status'], SSP_SUB_ENDED, true));
    if (!$live && $u['stripe_customer_id'] === null && $u['stripe_checkout_id'] === null) {
        return; // this account never touched Stripe
    }
    if (ssp_setting('stripe_secret_key') === null) {
        if ($live) {
            throw new SspApiError('payments_off', 'Billing is not connected right now, so the subscription could not be cancelled and the account was not deleted. Please contact support.', 503);
        }
        return;
    }
    try {
        $ids = $live ? [(string) $subId] : [];
        if ($u['stripe_checkout_id'] !== null) {
            try {
                $s = ssp_stripe('GET', '/v1/checkout/sessions/' . rawurlencode((string) $u['stripe_checkout_id']));
                if (($s['status'] ?? '') === 'open') {
                    ssp_stripe('POST', '/v1/checkout/sessions/' . rawurlencode((string) $s['id']) . '/expire'); // nobody can still pay on it
                } elseif (($s['status'] ?? '') === 'complete' && is_string($s['subscription'] ?? null)) {
                    $ids[] = $s['subscription'];
                }
            } catch (SspStripeError $e) {
                if (!$e->isMissing()) {
                    throw $e;
                }
            }
        }
        if ($u['stripe_customer_id'] !== null) {
            try {
                $list = ssp_stripe('GET', '/v1/subscriptions', ['customer' => (string) $u['stripe_customer_id'], 'limit' => 100]);
                foreach ($list['data'] ?? [] as $sub) {
                    // Only what this site sold: the same Stripe customer may hold other products.
                    if (is_array($sub) && is_string($sub['id'] ?? null) && ssp_stripe_sub_is_ours($sub)) {
                        $ids[] = $sub['id'];
                    }
                }
            } catch (SspStripeError $e) {
                if (!$e->isMissing()) {
                    throw $e;
                }
            }
        }
        foreach (array_unique($ids) as $id) {
            try {
                ssp_stripe('DELETE', '/v1/subscriptions/' . rawurlencode($id));
            } catch (SspStripeError $e) {
                if (!$e->isMissing()) {
                    throw $e;
                }
            }
        }
    } catch (SspStripeError $e) {
        ssp_log('stripe: cancel before delete failed: ' . $e->getMessage() . ' (http ' . $e->http . ')');
        throw new SspApiError('stripe_error', 'The subscription could not be cancelled with our payment processor, so the account was not deleted. Please try again in a few minutes.', 502);
    }
}

// ---------- webhook ----------

/** Stripe-Signature: t=<unix>,v1=<hex>[,v1=<hex>...]. HMAC-SHA256 of "<t>.<body>", 5-minute window. */
function ssp_stripe_signature_ok(string $payload, string $header, string $secret, int $now, int $tolerance = 300): bool
{
    if ($secret === '' || $header === '' || strlen($header) > 2000) {
        return false;
    }
    $t = null;
    $sigs = [];
    foreach (explode(',', $header) as $part) {
        $kv = explode('=', trim($part), 2);
        if (count($kv) !== 2) {
            continue;
        }
        if ($kv[0] === 't' && preg_match('/^\d{1,12}$/', $kv[1])) {
            $t = (int) $kv[1];
        } elseif ($kv[0] === 'v1' && preg_match('/^[0-9a-f]{64}$/', $kv[1])) {
            $sigs[] = $kv[1];
        }
    }
    if ($t === null || !$sigs || abs($now - $t) > $tolerance) {
        return false;
    }
    $expected = hash_hmac('sha256', $t . '.' . $payload, $secret);
    $ok = false;
    foreach ($sigs as $sig) {
        $ok = hash_equals($expected, $sig) || $ok;
    }
    return $ok;
}

/** The user an event is about: the user id we put in the metadata first, then the customer, then the subscription. */
function ssp_stripe_find_user(mixed $metaUserId, mixed $customerId, mixed $subId = null): ?array
{
    if ((is_string($metaUserId) || is_int($metaUserId)) && preg_match('/^\d{1,12}$/', (string) $metaUserId)) {
        $u = ssp_user_by_id((int) $metaUserId);
        if ($u !== null) {
            return $u;
        }
    }
    if (is_string($customerId) && $customerId !== '') {
        $u = ssp_row('SELECT * FROM users WHERE stripe_customer_id = ? ORDER BY id LIMIT 1', [$customerId]);
        if ($u !== null) {
            return $u;
        }
    }
    if (is_string($subId) && $subId !== '') {
        return ssp_row('SELECT * FROM users WHERE stripe_subscription_id = ? ORDER BY id LIMIT 1', [$subId]);
    }
    return null;
}

function ssp_stripe_handle_event(array $ev): void
{
    $type = (string) ($ev['type'] ?? '');
    $obj = $ev['data']['object'] ?? null;
    if (!is_array($obj)) {
        return;
    }
    $at = is_int($ev['created'] ?? null) ? (int) $ev['created'] : time();
    if ($type === 'checkout.session.completed') {
        $u = ssp_stripe_find_user($obj['metadata']['user_id'] ?? ($obj['client_reference_id'] ?? null), $obj['customer'] ?? null);
        if ($u === null) {
            ssp_log('stripe: checkout completed for an account that does not exist (session ' . substr((string) ($obj['id'] ?? ''), 0, 80) . ')');
            return;
        }
        ssp_stripe_checkout_done($u, $obj);
        return;
    }
    if (in_array($type, ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'], true)) {
        $u = ssp_stripe_find_user($obj['metadata']['user_id'] ?? null, $obj['customer'] ?? null, $obj['id'] ?? null);
        if ($u === null) {
            return;
        }
        if ($type === 'customer.subscription.deleted') {
            $obj['status'] = 'canceled'; // final, whatever order the events arrive in
            ssp_stripe_apply_sub($u, $obj, max($at, (int) $u['sub_event_at']));
            return;
        }
        $same = $u['stripe_subscription_id'] !== null && $u['stripe_subscription_id'] === ($obj['id'] ?? null);
        if ($same && $u['sub_event_at'] !== null && $at <= (int) $u['sub_event_at']) {
            // Not clearly newer than what is stored (Stripe does not deliver in order, and two
            // events can share a second): ask Stripe for the truth instead of trusting the payload.
            try {
                ssp_stripe_fetch_apply($u, (string) $obj['id']);
            } catch (SspStripeError $e) {
                if ($at === (int) $u['sub_event_at']) {
                    throw $e; // answered 503, so Stripe sends it again
                }
            }
            return;
        }
        ssp_stripe_apply_sub($u, $obj, $at);
        return;
    }
    if ($type === 'invoice.paid' || $type === 'invoice.payment_failed') {
        $details = $obj['subscription_details'] ?? ($obj['parent']['subscription_details'] ?? null);
        $subId = $obj['subscription'] ?? (is_array($details) ? ($details['subscription'] ?? null) : null);
        if (!is_string($subId) || $subId === '') {
            return;
        }
        $u = ssp_stripe_find_user(is_array($details) ? ($details['metadata']['user_id'] ?? null) : null, $obj['customer'] ?? null, $subId);
        if ($u === null) {
            return;
        }
        try {
            ssp_stripe_fetch_apply($u, $subId);
        } catch (SspStripeError $e) {
            // The subscription event that goes with this invoice carries the same change.
            ssp_log('stripe: subscription not readable after ' . $type . ': ' . $e->getMessage());
        }
    }
}

function ssp_api_webhook(): array
{
    ssp_require_method('POST');
    $raw = ssp_raw_body(524288);
    $secret = ssp_setting('stripe_webhook_secret');
    if ($secret === null || $secret === '') {
        throw new SspApiError('payments_off', 'Payments are not connected.', 503);
    }
    // The real clock on purpose: the signature window is about the wire, not about our data.
    if (!ssp_stripe_signature_ok($raw, (string) ($_SERVER['HTTP_STRIPE_SIGNATURE'] ?? ''), $secret, time())) {
        throw new SspApiError('bad_signature', 'The signature is not valid.', 400);
    }
    $ev = json_decode($raw, true, 64);
    $id = is_array($ev) ? ($ev['id'] ?? null) : null;
    if (!is_string($id) || !preg_match('/^[A-Za-z0-9_]{1,255}$/', $id) || !is_string($ev['type'] ?? null)) {
        throw new SspApiError('bad_request', 'The event could not be read.', 400);
    }
    if (ssp_val('SELECT 1 FROM stripe_events WHERE id = ?', [$id]) !== null) {
        return ['ok' => true, 'duplicate' => true];
    }
    // A test-mode event must never change anything while a live key is connected, and the reverse.
    $live = ssp_setting('stripe_mode') === 'live';
    if (array_key_exists('livemode', $ev) && (bool) $ev['livemode'] !== $live) {
        return ['ok' => true, 'ignored' => true];
    }
    try {
        ssp_stripe_handle_event($ev);
    } catch (SspStripeError $e) {
        ssp_log('stripe webhook: ' . $e->getMessage());
        throw new SspApiError('stripe_error', 'Try again later.', 503);
    }
    $now = ssp_now();
    ssp_q('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)', [$id, substr($ev['type'], 0, 100), $now]);
    if ($now - (int) ssp_setting('stripe_webhook_last_at', '0') >= 60) {
        ssp_set_setting('stripe_webhook_last_at', (string) $now);
    }
    return ['ok' => true];
}
