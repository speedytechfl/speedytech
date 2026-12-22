<?php
declare(strict_types=1);
// Rate limits (stored in SQLite) and the free trial.

/** A browser on another connection: the server sees this address instead of 127.0.0.1. */
function client_from(string $ip): Client
{
    $c = Env::client();
    $c->from = $ip;
    return $c;
}

T::test('login: 10 failures per email from one connection; the owner on another connection is not locked out', function () {
    Env::resetRates();
    [, $email] = Env::signup('lim');
    $c = Env::client();
    for ($i = 1; $i <= 10; $i++) {
        T::fails($c->post('/api/login.php', ['email' => $email, 'password' => "wrong $i"]), 401, 'bad_credentials', "failure $i");
    }
    $r = $c->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']);
    T::fails($r, 429, 'rate_limited', 'the 11th attempt from that connection is refused even with the right password');
    T::ok((int) ($r['headers']['retry-after'][0] ?? 0) > 0, 'Retry-After is sent');
    T::fails($c->post('/api/login.php', ['email' => ' ' . strtoupper($email), 'password' => 'correct horse 1']), 429, 'rate_limited', 'same email written differently');
    T::eq((int) Env::val("SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'login_pair' GROUP BY subject)"), 10, 'the count per email and connection stops at 10');
    T::eq((int) Env::val("SELECT COUNT(*) FROM rate_events WHERE subject LIKE '%' || ? || '%'", [$email]), 0, 'the email itself is not stored with the attempts');
    // The point of counting per connection: somebody else's wrong guesses do not lock the owner out.
    $owner = client_from('127.0.0.2');
    T::passes($owner->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'the owner signs in from another connection');
    T::eq($owner->get('/api/me.php')['json']['user']['email'] ?? null, $email, 'and is signed in');
    T::fails($c->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 429, 'rate_limited', 'the owner\'s sign-in did not reopen the door for the guessing connection');
    [, $other] = Env::signup('lim');
    T::passes(Env::client()->post('/api/login.php', ['email' => $other, 'password' => 'correct horse 1']), 'another email is not affected');
    Env::clock(901);
    T::passes($c->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'allowed again after 15 minutes');
    Env::clock(0);
    Env::resetRates();
});

T::test('login: a correct sign-in clears the count for that email on that connection', function () {
    Env::resetRates();
    [, $email] = Env::signup('lim');
    $c = Env::client();
    for ($round = 0; $round < 2; $round++) {
        for ($i = 0; $i < 6; $i++) {
            T::fails($c->post('/api/login.php', ['email' => $email, 'password' => 'wrong']), 401, 'bad_credentials', 'failure');
        }
        T::passes($c->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'success in between');
    }
    Env::resetRates();
});

T::test('login: 100 failures per email across all connections', function () {
    Env::resetRates();
    [, $email] = Env::signup('lim');
    // Ten connections, ten wrong guesses each: every one is inside its own limit.
    $handles = [];
    for ($ip = 2; $ip <= 11; $ip++) {
        for ($i = 0; $i < 10; $i++) {
            $handles[] = client_from("127.0.0.$ip")->handle('POST', '/api/login.php', ['email' => $email, 'password' => "guess $ip-$i"], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
        }
    }
    $codes = array_count_values(array_map(static fn ($r) => $r['status'], parallel($handles)));
    T::eq($codes, [401 => 100], 'the first 100 guesses were all checked');
    $fresh = client_from('127.0.0.12');
    $r = $fresh->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']);
    T::fails($r, 429, 'rate_limited', 'after 100 failures the email is closed to every connection, right password or not');
    T::ok((int) ($r['headers']['retry-after'][0] ?? 0) > 0, 'Retry-After is sent');
    [, $other] = Env::signup('lim');
    T::passes($fresh->post('/api/login.php', ['email' => $other, 'password' => 'correct horse 1']), 'other accounts are not affected');
    Env::clock(901);
    T::passes($fresh->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'open again after 15 minutes');
    Env::clock(0);
    Env::resetRates();
});

T::test('login: 30 failures per address per 15 minutes', function () {
    Env::resetRates();
    $c = Env::client();
    for ($i = 0; $i < 30; $i++) {
        T::fails($c->post('/api/login.php', ['email' => 'spray' . ($i % 15) . '@example.com', 'password' => 'guess']), 401, 'bad_credentials', "spray $i");
    }
    T::fails($c->post('/api/login.php', ['email' => 'fresh-target@example.com', 'password' => 'guess']), 429, 'rate_limited', 'attempt 31 from the same address');
    // Forwarded headers do not change who the server thinks is calling.
    T::fails($c->post('/api/login.php', ['email' => 'fresh2@example.com', 'password' => 'guess'], ['X-Forwarded-For' => '203.0.113.9', 'X-Real-IP' => '203.0.113.9', 'Forwarded' => 'for=203.0.113.9', 'Client-IP' => '203.0.113.9']), 429, 'rate_limited', 'forged forwarding headers are ignored');
    Env::resetRates();
});

T::test('login: parallel guesses cannot outrun the limit', function () {
    Env::resetRates();
    [, $email] = Env::signup('race');
    $handles = [];
    for ($i = 0; $i < 24; $i++) {
        $handles[] = Env::client()->handle('POST', '/api/login.php', ['email' => $email, 'password' => "guess $i"], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $codes = array_count_values(array_map(static fn ($r) => $r['status'], parallel($handles)));
    T::eq($codes[401] ?? 0, 10, 'exactly 10 guesses were checked');
    T::eq($codes[429] ?? 0, 14, 'the other 14 were refused');
    Env::resetRates();
});

T::test('register: 5 per address per hour', function () {
    Env::resetRates();
    for ($i = 1; $i <= 5; $i++) {
        T::passes(Env::client()->post('/api/register.php', ['email' => Env::email('reg'), 'password' => 'correct horse 1']), "registration $i");
    }
    $email = Env::email('reg');
    T::fails(Env::client()->post('/api/register.php', ['email' => $email, 'password' => 'correct horse 1']), 429, 'rate_limited', 'the 6th is refused');
    T::eq(Env::userRow($email), null, 'no account was made');
    Env::clock(3601);
    T::passes(Env::client()->post('/api/register.php', ['email' => $email, 'password' => 'correct horse 1']), 'allowed again after an hour');
    Env::clock(0);
    Env::resetRates();
});

T::test('redeem: 10 per account and 30 per address per hour', function () {
    Env::resetRates();
    [$c] = Env::signup('redeemlim');
    for ($i = 1; $i <= 10; $i++) {
        T::fails($c->post('/api/redeem.php', ['code' => "NOPE-$i"]), 404, 'bad_code', "guess $i");
    }
    T::fails($c->post('/api/redeem.php', ['code' => 'NOPE-11']), 429, 'rate_limited', 'the 11th guess by one account');
    // Two more accounts use up the address allowance (30).
    [$d] = Env::signup('redeemlim');
    [$e] = Env::signup('redeemlim');
    for ($i = 0; $i < 10; $i++) {
        $d->post('/api/redeem.php', ['code' => "NOPE-D$i"]);
        $e->post('/api/redeem.php', ['code' => "NOPE-E$i"]);
    }
    [$f] = Env::signup('redeemlim');
    T::fails($f->post('/api/redeem.php', ['code' => 'NOPE-F']), 429, 'rate_limited', 'a fresh account from the same address after 30 guesses');
    Env::resetRates();
});

T::test('trial: starts once, is capped at 3 per address per 30 days, ends after trialDays', function () {
    Env::resetRates();
    $clients = [];
    for ($i = 1; $i <= 3; $i++) {
        $c = Env::client();
        $r = $c->post('/api/register.php', ['email' => Env::email('trial'), 'password' => 'correct horse 1']);
        T::eq([$r['json']['trialStarted'] ?? null, $r['json']['access']['tier'] ?? null, $r['json']['access']['reason'] ?? null], [true, 'premium', 'trial'], "account $i gets the trial");
        $clients[] = $c;
    }
    $fourth = Env::client();
    $r = $fourth->post('/api/register.php', ['email' => Env::email('trial'), 'password' => 'correct horse 1']);
    T::passes($r, 'the 4th account is still created');
    T::eq([$r['json']['trialStarted'], $r['json']['access']['tier'], $r['json']['access']['reason'], $r['json']['access']['trialUsed'], $r['json']['access']['trialEndsAt']], [false, 'free', 'none', false, null], 'but without a trial');

    // 29 days later the cap still holds; after 30 days it does not.
    Env::db()->exec("DELETE FROM rate_events WHERE bucket = 'register_ip'");
    Env::clock(29 * 86400);
    $r = Env::client()->post('/api/register.php', ['email' => Env::email('trial'), 'password' => 'correct horse 1']);
    T::eq($r['json']['trialStarted'] ?? null, false, 'day 29: still capped');
    Env::db()->exec("DELETE FROM rate_events WHERE bucket = 'register_ip'");
    Env::clock(30 * 86400 + 60);
    $r = Env::client()->post('/api/register.php', ['email' => Env::email('trial'), 'password' => 'correct horse 1']);
    T::eq($r['json']['trialStarted'] ?? null, true, 'day 30: trials are available again');
    Env::clock(0);

    // Expiry.
    $c = $clients[0];
    Env::clock(7 * 86400 - 60);
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'premium', 'premium one minute before the trial ends');
    Env::clock(7 * 86400 + 60);
    $a = $c->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason'], $a['until'], $a['trialUsed']], ['free', 'none', null, true], 'free once the trial is over');
    T::ok($a['trialEndsAt'] !== null, 'the trial end date is still reported');
    Env::clock(0);
    Env::resetRates();
});

T::test('trial length follows the trialDays setting; 0 switches trials off', function () {
    Env::resetRates();
    $admin = Env::admin();
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 3]), 'set trialDays 3');
    [, , $r] = Env::signup('t3');
    T::eq($r['json']['plan']['trialDays'], 3, 'plan shows 3 days');
    T::ok(abs(strtotime($r['json']['access']['trialEndsAt']) - (time() + 3 * 86400)) < 5, '3-day trial');
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 0]), 'set trialDays 0');
    [, , $r] = Env::signup('t0');
    T::eq([$r['json']['trialStarted'], $r['json']['access']['tier']], [false, 'free'], 'no trial when trialDays is 0');
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7]), 'back to 7');
});

T::test('the clock override is honoured only with SSP_TEST_MODE=1 in the server environment', function () {
    $priv = Env::$tmp . '/noclock';
    mkdir($priv, 0700);
    file_put_contents("$priv/test-clock", (string) (400 * 86400));
    $base = Env::serve(['-t', Env::$root . '/site', Env::$root . '/scripts/dev-router.php'], ['SSP_PRIVATE_DIR' => $priv], Env::$tmp . '/noclock.log');
    $c = Env::client($base);
    $r = $c->post('/api/register.php', ['email' => 'clock@example.com', 'password' => 'correct horse 1']);
    T::passes($r, 'register on a server without test mode');
    T::ok(abs(strtotime($r['json']['user']['createdAt']) - time()) < 10, 'the clock file is ignored: created now, not in 400 days');
    foreach (['?SSP_TEST_MODE=1', '?clock=99999999&now=99999999'] as $q) {
        $r = $c->request('GET', "/api/me.php$q", null, ['SSP-Test-Mode' => '1', 'X-SSP-Test-Mode' => '1', 'X-Test-Clock' => '99999999', 'Cookie' => "ssp_s={$c->cookie}; SSP_TEST_MODE=1; test-clock=99999999"]);
        T::eq($r['json']['access']['tier'] ?? null, 'premium', "request input cannot move the clock ($q)");
    }
    Env::stop($base);
});
