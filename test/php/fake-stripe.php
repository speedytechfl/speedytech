<?php
declare(strict_types=1);
/**
 * A tiny stand-in for the Stripe API, for the tests only.
 *   php -S 127.0.0.1:<port> test/php/fake-stripe.php      (FAKE_STRIPE_DIR = where its state file lives)
 *
 * It implements just the endpoints server/stripe.php calls, records every request, and keeps
 * the objects in one JSON file so the test can read and change them:
 *   GET  /__state            the whole state
 *   POST /__set  {path:[...], value:...}   set one value inside the state
 *
 * Keys it accepts: sk_test_valid<ACCT>X..., sk_live_valid<ACCT>X... (account acct_<ACCT>);
 * rk_test_valid<ACCT>X... is a restricted key that may not read /v1/account. Anything else: 401.
 */
if (PHP_SAPI !== 'cli-server') {
    exit(1);
}

$dir = getenv('FAKE_STRIPE_DIR', true);
if (!is_string($dir) || !is_dir($dir)) {
    http_response_code(500);
    exit;
}
$file = $dir . '/state.json';
$lock = fopen($dir . '/state.lock', 'c');
flock($lock, LOCK_EX);
$state = is_file($file) ? json_decode((string) file_get_contents($file), true) : null;
if (!is_array($state)) {
    $state = ['seq' => 0, 'requests' => [], 'flags' => ['fail' => [], 'missing_customers' => []],
        'products' => [], 'prices' => [], 'webhooks' => [], 'portal_configs' => [], 'portal_sessions' => [],
        'checkout_sessions' => [], 'subscriptions' => [], 'coupons' => []];
}
$save = static function () use (&$state, $file): void {
    file_put_contents($file . '.tmp', json_encode($state));
    rename($file . '.tmp', $file);
};
$send = static function (int $status, array $body) use ($save): void {
    $save();
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($body);
};
$error = static function (int $status, string $message, ?string $code = null, ?string $param = null) use ($send): void {
    $send($status, ['error' => array_filter(['type' => $status >= 500 ? 'api_error' : 'invalid_request_error', 'message' => $message, 'code' => $code, 'param' => $param])]);
};
$id = static function (string $prefix) use (&$state): string {
    $state['seq']++;
    return $prefix . '_fake' . $state['seq'];
};
$list = static fn (array $items): array => ['object' => 'list', 'data' => array_values($items), 'has_more' => false];

$method = $_SERVER['REQUEST_METHOD'];
$path = (string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$params = $method === 'POST' ? $_POST : $_GET;

if ($path === '/__state') {
    $send(200, $state);
    return;
}
if ($path === '/__set') {
    $in = json_decode((string) file_get_contents('php://input'), true);
    $ref = &$state;
    foreach ($in['path'] as $k) {
        if (!is_array($ref)) {
            $ref = [];
        }
        $ref = &$ref[$k];
    }
    $ref = $in['value'];
    unset($ref);
    $send(200, ['ok' => true]);
    return;
}

$auth = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? '');
$key = str_starts_with($auth, 'Bearer ') ? substr($auth, 7) : '';
$state['requests'][] = [
    'method' => $method, 'path' => $path, 'params' => $params, 'key' => $key,
    'idem' => $_SERVER['HTTP_IDEMPOTENCY_KEY'] ?? null, 'version' => $_SERVER['HTTP_STRIPE_VERSION'] ?? null,
];
if (!preg_match('/^(sk|rk)_(test|live)_valid([A-Z]+)X[A-Za-z0-9]+$/', $key, $km)) {
    $error(401, 'Invalid API Key provided: ' . substr($key, 0, 8) . '****');
    return;
}
$restricted = $km[1] === 'rk';
$account = 'acct_' . $km[3];
$live = $km[2] === 'live';

foreach ($state['flags']['fail'] ?? [] as $prefix => $status) {
    if (str_starts_with("$method $path", (string) $prefix)) {
        $error((int) $status, 'Injected failure for the tests.');
        return;
    }
}

// ----- account -----
if ($method === 'GET' && $path === '/v1/account') {
    if ($restricted) {
        $error(403, 'The provided key does not have the required permissions for this endpoint.');
        return;
    }
    $send(200, ['id' => $account, 'object' => 'account', 'charges_enabled' => true]);
    return;
}
if ($method === 'GET' && $path === '/v1/balance') {
    $send(200, ['object' => 'balance', 'livemode' => $live]);
    return;
}

// ----- products and prices -----
if ($path === '/v1/products') {
    if ($method === 'GET') {
        $send(200, $list(array_filter($state['products'], static fn ($p) => $p['account'] === $account && $p['active'])));
        return;
    }
    $pid = $id('prod');
    $state['products'][$pid] = ['id' => $pid, 'object' => 'product', 'name' => (string) ($params['name'] ?? ''), 'active' => true, 'account' => $account];
    $send(200, $state['products'][$pid]);
    return;
}
if ($path === '/v1/prices') {
    if ($method === 'GET') {
        $send(200, $list(array_filter($state['prices'], static fn ($p) => $p['product'] === ($params['product'] ?? '') && $p['active'])));
        return;
    }
    if (!isset($state['products'][$params['product'] ?? ''])) {
        $error(400, 'No such product', 'resource_missing', 'product');
        return;
    }
    $pid = $id('price');
    $state['prices'][$pid] = [
        'id' => $pid, 'object' => 'price', 'active' => true, 'product' => $params['product'], 'currency' => $params['currency'] ?? null,
        'unit_amount' => (int) ($params['unit_amount'] ?? 0), 'type' => 'recurring',
        'recurring' => ['interval' => $params['recurring']['interval'] ?? null, 'interval_count' => 1, 'usage_type' => 'licensed'],
    ];
    $send(200, $state['prices'][$pid]);
    return;
}

// ----- webhook endpoints -----
if ($path === '/v1/webhook_endpoints') {
    if ($method === 'GET') {
        $send(200, $list(array_map(static function ($w) {
            unset($w['secret']); // like Stripe: the secret is only shown at creation
            return $w;
        }, array_filter($state['webhooks'], static fn ($w) => $w['account'] === $account))));
        return;
    }
    $wid = $id('we');
    $state['webhooks'][$wid] = [
        'id' => $wid, 'object' => 'webhook_endpoint', 'url' => (string) ($params['url'] ?? ''), 'enabled_events' => array_values($params['enabled_events'] ?? []),
        'api_version' => $params['api_version'] ?? null, 'secret' => 'whsec_' . bin2hex(random_bytes(16)), 'account' => $account, 'livemode' => $live,
    ];
    $send(200, $state['webhooks'][$wid]);
    return;
}
if ($method === 'DELETE' && preg_match('#^/v1/webhook_endpoints/(\w+)$#', $path, $m)) {
    if (!isset($state['webhooks'][$m[1]])) {
        $error(404, 'No such webhook endpoint', 'resource_missing');
        return;
    }
    unset($state['webhooks'][$m[1]]);
    $send(200, ['id' => $m[1], 'deleted' => true]);
    return;
}

// ----- billing portal -----
if ($method === 'POST' && $path === '/v1/billing_portal/configurations') {
    if (!empty($state['flags']['portal_needs_plain_profile']) && isset($params['business_profile']['privacy_policy_url'])) {
        $error(400, 'Invalid URL', 'url_invalid', 'business_profile[privacy_policy_url]');
        return;
    }
    $cid = $id('bpc');
    $state['portal_configs'][$cid] = ['id' => $cid, 'object' => 'billing_portal.configuration', 'features' => $params['features'] ?? [], 'business_profile' => $params['business_profile'] ?? [], 'default_return_url' => $params['default_return_url'] ?? null];
    $send(200, $state['portal_configs'][$cid]);
    return;
}
if ($method === 'POST' && $path === '/v1/billing_portal/sessions') {
    if (in_array($params['customer'] ?? '', $state['flags']['missing_customers'] ?? [], true)) {
        $error(400, 'No such customer: ' . $params['customer'], 'resource_missing', 'customer');
        return;
    }
    if (isset($params['configuration']) && !isset($state['portal_configs'][$params['configuration']])) {
        $error(400, 'No such configuration: ' . $params['configuration'], 'resource_missing', 'configuration');
        return;
    }
    $sid = $id('bps');
    $state['portal_sessions'][$sid] = ['id' => $sid, 'object' => 'billing_portal.session', 'url' => 'https://billing.stripe.test/p/' . $sid] + $params;
    $send(200, $state['portal_sessions'][$sid]);
    return;
}

// ----- coupons -----
if ($method === 'POST' && $path === '/v1/coupons') {
    $cid = $id('coupon');
    $state['coupons'][$cid] = ['id' => $cid, 'object' => 'coupon'] + $params;
    $send(200, $state['coupons'][$cid]);
    return;
}

// ----- checkout sessions -----
if ($method === 'POST' && $path === '/v1/checkout/sessions') {
    if (isset($params['discounts']) && isset($params['allow_promotion_codes'])) {
        $error(400, 'You may only specify one of these parameters: allow_promotion_codes, discounts.');
        return;
    }
    $coupon = $params['discounts'][0]['coupon'] ?? null;
    if ($coupon !== null && !isset($state['coupons'][$coupon])) {
        $error(400, 'No such coupon: ' . $coupon, 'resource_missing', 'discounts[0][coupon]');
        return;
    }
    if (isset($params['customer']) && in_array($params['customer'], $state['flags']['missing_customers'] ?? [], true)) {
        $error(400, 'No such customer: ' . $params['customer'], 'resource_missing', 'customer');
        return;
    }
    if (!isset($state['prices'][$params['line_items'][0]['price'] ?? ''])) {
        $error(400, 'No such price', 'resource_missing', 'line_items[0][price]');
        return;
    }
    $sid = $id('cs_test');
    $state['checkout_sessions'][$sid] = [
        'id' => $sid, 'object' => 'checkout.session', 'status' => 'open', 'payment_status' => 'unpaid', 'url' => 'https://checkout.stripe.test/c/' . $sid,
        'mode' => $params['mode'] ?? null, 'client_reference_id' => $params['client_reference_id'] ?? null,
        'customer' => $params['customer'] ?? null, 'subscription' => null, 'metadata' => $params['metadata'] ?? [], 'params' => $params,
    ];
    $send(200, $state['checkout_sessions'][$sid]);
    return;
}
if (preg_match('#^/v1/checkout/sessions/(\w+)(/expire)?$#', $path, $m)) {
    if (!isset($state['checkout_sessions'][$m[1]])) {
        $error(404, 'No such checkout.session: ' . $m[1], 'resource_missing', 'session');
        return;
    }
    if (!empty($m[2])) {
        if ($state['checkout_sessions'][$m[1]]['status'] !== 'open') {
            $error(400, 'Only Checkout Sessions with a status in ["open"] can be expired.');
            return;
        }
        $state['checkout_sessions'][$m[1]]['status'] = 'expired';
    }
    $send(200, $state['checkout_sessions'][$m[1]]);
    return;
}

// ----- subscriptions -----
if ($method === 'GET' && $path === '/v1/subscriptions') {
    $all = ($params['status'] ?? '') === 'all';
    $send(200, $list(array_filter($state['subscriptions'], static fn ($s) => $s['customer'] === ($params['customer'] ?? '') && ($all || $s['status'] !== 'canceled'))));
    return;
}
if (preg_match('#^/v1/subscriptions/(\w+)$#', $path, $m)) {
    if (!isset($state['subscriptions'][$m[1]])) {
        $error(404, 'No such subscription: ' . $m[1], 'resource_missing', 'id');
        return;
    }
    if ($method === 'DELETE') {
        $state['subscriptions'][$m[1]]['status'] = 'canceled';
    }
    $send(200, $state['subscriptions'][$m[1]]);
    return;
}

$error(404, "Unrecognized request URL ($method $path).");
