<?php
declare(strict_types=1);
// Method checks, the CSRF guard, body limits, garbage input.

const POST_ENDPOINTS = ['register', 'login', 'logout', 'password', 'reset', 'account', 'redeem', 'checkout', 'portal', 'claim'];

T::test('POSTs need the X-SSP header, and an Origin header must match the host', function () {
    Env::resetRates();
    $c = Env::client();
    $host = substr(Env::$base, 7);
    foreach (array_merge(POST_ENDPOINTS, ['admin']) as $ep) {
        $r = $c->request('POST', "/api/$ep.php", '{}', ['Content-Type' => 'application/json']);
        T::fails($r, 403, 'csrf', "$ep without X-SSP");
        $r = $c->request('POST', "/api/$ep.php", '{}', ['Content-Type' => 'application/json', 'X-SSP' => '0']);
        T::fails($r, 403, 'csrf', "$ep with X-SSP: 0");
        $r = $c->post("/api/$ep.php", [], ['Origin' => 'https://evil.example']);
        T::fails($r, 403, 'csrf', "$ep from another origin");
        $r = $c->post("/api/$ep.php", [], ['Origin' => 'null']);
        T::fails($r, 403, 'csrf', "$ep from an opaque origin");
        $r = $c->post("/api/$ep.php", [], ['Origin' => "http://$host.evil.example"]);
        T::fails($r, 403, 'csrf', "$ep from a look-alike origin");
        $r = $c->post("/api/$ep.php", [], ['Origin' => "http://$host"]);
        T::ok(($r['json']['error']['code'] ?? '') !== 'csrf' && $r['status'] < 500, "$ep from the site's own origin passes the guard ({$r['status']})");
    }
    T::eq((int) Env::val('SELECT COUNT(*) FROM users WHERE email = ?', ['csrf@example.com']), 0, 'nothing was created');
});

T::test('every endpoint checks the method', function () {
    $c = Env::client();
    foreach (array_merge(POST_ENDPOINTS, ['webhook']) as $ep) {
        foreach (['GET', 'PUT', 'DELETE'] as $m) {
            T::fails($c->request($m, "/api/$ep.php", null, ['X-SSP' => '1']), 405, 'method_not_allowed', "$m $ep");
        }
    }
    foreach (['me', 'data'] as $ep) {
        foreach (['POST', 'PUT', 'DELETE', 'PATCH'] as $m) {
            T::fails($c->request($m, "/api/$ep.php?f=meta", '{}', ['X-SSP' => '1', 'Content-Type' => 'application/json']), 405, 'method_not_allowed', "$m $ep");
        }
    }
    T::fails($c->request('PUT', '/api/admin.php', '{}', ['X-SSP' => '1', 'Content-Type' => 'application/json']), 405, 'method_not_allowed', 'PUT admin');
    T::eq($c->request('HEAD', '/api/me.php')['status'], 200, 'HEAD me');
});

T::test('body limits and malformed bodies', function () {
    Env::resetRates();
    $c = Env::client();
    $big = json_encode(['email' => 'big@example.com', 'password' => str_repeat('x', 70000)]);
    T::fails($c->post('/api/register.php', $big), 413, 'too_large', '70 KB body');
    $ok = json_encode(['email' => 'big@example.com', 'password' => 'correct horse 1', 'pad' => str_repeat('x', 60000)]);
    T::passes($c->post('/api/register.php', $ok), '60 KB body is accepted');
    foreach (['{', 'not json', '[1,2]', '"str"', '12', 'null', "\xff\xfe", '{"a":' . str_repeat('[', 40) . str_repeat(']', 40) . '}'] as $raw) {
        T::fails($c->post('/api/login.php', $raw), 400, 'bad_request', 'body ' . substr(T::show($raw), 0, 20));
    }
    T::fails($c->request('POST', '/api/login.php', 'email=a&password=b', ['X-SSP' => '1', 'Content-Type' => 'application/x-www-form-urlencoded']), 400, 'bad_request', 'form-encoded body');
    T::fails($c->request('POST', '/api/webhook.php', str_repeat('x', 600000), ['Content-Type' => 'application/json']), 413, 'too_large', 'webhook over 512 KB');
});

T::test('garbage input never produces a 500, a warning or a stack trace', function () {
    Env::resetRates();
    [$u] = Env::signup('garbage');
    $bodies = [
        [], ['email' => [], 'password' => []], ['code' => ['x']], ['code' => 12], ['code' => str_repeat('A', 5000)], ['token' => 5, 'password' => null],
        ['action' => ['delete'], 'password' => 1.5], ['current' => true, 'password' => false], ['id' => 'x', 'days' => 'y', 'action' => 'user_grant'],
        ['email' => "a\0b@example.com", 'password' => "pass\0word123"], ['token' => str_repeat('g', 64), 'password' => 'long enough pw'],
    ];
    foreach ([Env::client(), $u] as $who) {
        foreach (array_merge(POST_ENDPOINTS, ['admin']) as $ep) {
            foreach ($bodies as $b) {
                $r = $who->post("/api/$ep.php", $b);
                $expected = in_array($r['status'], [200, 400, 401, 403, 404, 409, 429], true) || ($r['status'] === 503 && ($r['json']['error']['code'] ?? '') === 'payments_off');
                T::ok($expected && is_array($r['json']) && is_bool($r['json']['ok'] ?? null), "$ep " . substr(T::show($b), 0, 60) . " -> {$r['status']} " . substr($r['body'], 0, 80));
                T::ok(!preg_match('/Warning|Notice|Fatal|Stack trace|\.php/i', $r['body']), "$ep leaks nothing");
            }
            Env::resetRates();
            if ($who === $u && $who->cookie === null) {
                [$u2] = Env::signup('garbage');
                $who->cookie = $u2->cookie;
            }
        }
    }
    foreach (['/api/me.php?sync[]=1', '/api/admin.php?action[]=x', '/api/admin.php', '/api/data.php?f[]=meta', '/api/me.php?' . str_repeat('a=1&', 500)] as $url) {
        $r = Env::client()->get($url);
        T::ok($r['status'] < 500 && is_array($r['json']), "GET $url -> {$r['status']}");
    }
    $r = Env::client()->request('GET', '/api/me.php', null, ['Cookie' => 'ssp_s[]=1; ssp_s=' . str_repeat('z', 64)]);
    T::passes($r, 'a nonsense cookie is just "signed out"');
    T::eq($r['json']['user'], null, 'nonsense cookie: no user');
    $r = Env::client()->request('GET', '/api/me.php', null, ['Host' => 'bad host"<script>']);
    T::ok($r['status'] < 500, "odd Host header -> {$r['status']}");
});

T::test('files under server/ do nothing when run directly', function () {
    foreach (glob(Env::$root . '/server/*.php') as $f) {
        $out = [];
        exec('SSP_PRIVATE_DIR=' . escapeshellarg(Env::$tmp . '/unit') . ' ' . escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg($f) . ' 2>&1', $out, $code);
        T::ok($code === 0 && trim(implode('', $out)) === '', basename($f) . ' run from the command line prints nothing');
    }
    // Reached through a web server (as if server/ had been put under the web root): 404, nothing run.
    $docroot = Env::$root;
    $base = Env::serve(['-t', $docroot], ['SSP_PRIVATE_DIR' => Env::$tmp . '/exposed'], Env::$tmp . '/exposed.log');
    foreach (glob(Env::$root . '/server/*.php') as $f) {
        $r = Env::client($base)->get('/server/' . basename($f));
        T::ok($r['status'] === 404 && trim($r['body']) === '', basename($f) . " requested directly -> {$r['status']}");
    }
    T::ok(!is_dir(Env::$tmp . '/exposed') || !is_file(Env::$tmp . '/exposed/ssp.sqlite'), 'no database was created by those requests');
    $r = Env::client($base)->get('/deploy/set-claim.php');
    T::ok(!is_file(Env::$tmp . '/exposed/ssp.sqlite') && !str_contains($r['body'], 'claim code'), 'deploy/set-claim.php refuses to run under a web server');
    Env::stop($base);
});
