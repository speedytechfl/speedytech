<?php
declare(strict_types=1);
// The first-admin claim, the admin API, and the reset-link flow.

const ADMIN_POSTS = [
    ['action' => 'code_create', 'kind' => 'lifetime', 'code' => 'HACKED'],
    ['action' => 'code_update', 'id' => 1, 'active' => false],
    ['action' => 'code_delete', 'id' => 1],
    ['action' => 'user_grant', 'id' => 1, 'days' => 3650],
    ['action' => 'user_reset_link', 'id' => 1],
    ['action' => 'user_delete', 'id' => 1],
    ['action' => 'user_admin', 'id' => 2, 'admin' => true],
    ['action' => 'settings', 'trialDays' => 365, 'priceCents' => 50, 'freeGamesPerLeague' => 20, 'supportEmail' => 'x@example.com'],
    ['action' => 'stripe_connect', 'secretKey' => 'sk_' . 'test_validONEXabcdefgh'],
    ['action' => 'stripe_disconnect'],
    ['action' => 'nonsense'],
    [],
];

function set_claim(string $code, ?string $viaArg = null): array
{
    $cmd = 'SSP_PRIVATE_DIR=' . escapeshellarg(Env::$priv) . ' ' . escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg(Env::$root . '/deploy/set-claim.php');
    $cmd .= $viaArg !== null ? ' ' . escapeshellarg($viaArg) . ' </dev/null' : '';
    $spec = [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
    $p = proc_open($cmd, $spec, $pipes);
    fwrite($pipes[0], $code);
    fclose($pipes[0]);
    $out = stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]);
    return [proc_close($p), $out];
}

T::test('first admin: claim code installed from the command line, used once', function () {
    Env::resetRates();
    Env::db()->exec('UPDATE users SET is_admin = 0');
    [$a, $emailA] = Env::signup('claimer');
    [$b] = Env::signup('claimer');
    T::eq($a->get('/api/me.php')['json']['adminClaimOpen'], false, 'no claim code installed yet');
    T::fails($a->post('/api/claim.php', ['code' => 'anything']), 409, 'claim_closed', 'claim without an installed code');

    [$code, $out] = set_claim('short');
    T::ok($code !== 0, 'a short claim code is refused');
    $secret = 'claim-' . bin2hex(random_bytes(12));
    [$code, $out] = set_claim($secret . "\n");
    T::eq($code, 0, "set-claim.php succeeds: $out");
    T::ok(!str_contains($out, $secret), 'the script does not echo the code');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'claim_hash'"), hash('sha256', $secret), 'only the SHA-256 of the code is stored');
    T::eq((int) Env::val('SELECT COUNT(*) FROM settings WHERE value LIKE ?', ["%$secret%"]), 0, 'the code itself is nowhere in the database');

    T::eq(Env::client()->get('/api/me.php')['json']['adminClaimOpen'], true, 'claim is open');
    T::fails(Env::client()->post('/api/claim.php', ['code' => $secret]), 401, 'not_signed_in', 'signed out');
    T::fails($a->post('/api/claim.php', ['code' => 'wrong-code-wrong-code']), 403, 'bad_code', 'wrong code');
    T::fails($a->post('/api/claim.php', ['code' => hash('sha256', $secret)]), 403, 'bad_code', 'the stored hash is not the code');
    T::fails($a->post('/api/claim.php', []), 403, 'bad_code', 'no code');
    T::eq($a->get('/api/me.php')['json']['user']['admin'], false, 'not admin after wrong codes');

    $r = $a->post('/api/claim.php', ['code' => " $secret "]);
    T::passes($r, 'claim with the right code');
    T::eq(array_keys($r['json']), ME_KEYS, 'me body');
    T::eq([$r['json']['user']['admin'], $r['json']['access']['tier'], $r['json']['access']['reason'], $r['json']['access']['until'], $r['json']['adminClaimOpen']], [true, 'premium', 'admin', null, false], 'admin now');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'claim_hash'"), null, 'the code hash is deleted after use');
    T::fails($b->post('/api/claim.php', ['code' => $secret]), 409, 'claim_closed', 'the code cannot be used again');
    T::eq((int) Env::val('SELECT COUNT(*) FROM users WHERE is_admin = 1'), 1, 'exactly one admin');

    [$code, $out] = set_claim('another-long-claim-code');
    T::eq($code, 0, 'set-claim.php exits cleanly when an admin exists');
    T::ok(stripos($out, 'already') !== false, "and says so: $out");
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'claim_hash'"), null, 'and installs nothing');
    T::fails($b->post('/api/claim.php', ['code' => 'another-long-claim-code']), 409, 'claim_closed', 'still closed');

    // The code can also be given as an argument.
    Env::db()->exec('UPDATE users SET is_admin = 0');
    [$code] = set_claim('', 'argument-claim-code-123');
    T::eq([$code, Env::val("SELECT value FROM settings WHERE key = 'claim_hash'")], [0, hash('sha256', 'argument-claim-code-123')], 'claim code from argv');
    Env::db()->prepare("DELETE FROM settings WHERE key = 'claim_hash'")->execute();
    Env::db()->prepare('UPDATE users SET is_admin = 1 WHERE email = ?')->execute([$emailA]);
});

T::test('first admin: 5 claim attempts per address per hour; two parallel claims make one admin', function () {
    Env::resetRates();
    Env::db()->exec('UPDATE users SET is_admin = 0');
    set_claim('the-real-claim-code-1');
    [$a] = Env::signup('claimlim');
    for ($i = 1; $i <= 5; $i++) {
        T::fails($a->post('/api/claim.php', ['code' => "guess-number-$i"]), 403, 'bad_code', "guess $i");
    }
    T::fails($a->post('/api/claim.php', ['code' => 'the-real-claim-code-1']), 429, 'rate_limited', 'the 6th attempt is refused, right code or not');
    Env::resetRates();
    $handles = [];
    for ($i = 0; $i < 4; $i++) {
        [$u] = Env::signup('claimrace');
        $handles[] = $u->handle('POST', '/api/claim.php', ['code' => 'the-real-claim-code-1'], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $res = parallel($handles);
    T::eq(count(array_filter($res, static fn ($r) => $r['status'] === 200)), 1, 'one winner');
    T::eq((int) Env::val('SELECT COUNT(*) FROM users WHERE is_admin = 1'), 1, 'one admin in the database');
    Env::db()->exec('UPDATE users SET is_admin = 0');
    Env::resetRates();
});

T::test('site address: stored when the first admin claims the site, never replaced by a later request', function () {
    Env::resetRates();
    $claim = static function (array $headers = []): Client {
        Env::db()->exec('UPDATE users SET is_admin = 0');
        $code = 'claim-' . bin2hex(random_bytes(12));
        [$exit, $out] = set_claim($code . "\n");
        if ($exit !== 0) {
            throw new RuntimeException("set-claim failed: $out");
        }
        [$c] = Env::signup('origin');
        T::passes($c->post('/api/claim.php', ['code' => $code], $headers), 'claim');
        return $c;
    };
    $origin = static fn () => Env::val("SELECT value FROM settings WHERE key = 'site_origin'");

    // Plain http on a public name is not an address links may use: nothing is stored.
    Env::db()->exec("DELETE FROM settings WHERE key = 'site_origin'");
    $c = $claim(['Host' => 'www.example.com']);
    T::eq($origin(), null, 'a claim over plain http on a public host stores no address');
    T::eq($c->get('/api/admin.php?action=overview')['json']['settings']['siteOrigin'], null, 'siteOrigin is null in the overview');

    $c = $claim();
    T::eq($origin(), Env::$base, 'the address of the claiming request is stored');
    T::eq($c->get('/api/admin.php?action=overview')['json']['settings']['siteOrigin'], Env::$base, 'and shown as settings.siteOrigin');

    // Once stored, another claim (or any request with another Host) does not change it.
    $claim(['Host' => 'evil.example', 'X-Forwarded-Proto' => 'https']);
    T::eq($origin(), Env::$base, 'a later claim sent with another Host leaves it alone');
    Env::admin();
});

T::test('site address: reset links use the stored address, whatever Host the request carries', function () {
    $admin = Env::admin();
    [, $email] = Env::signup('originreset');
    $id = (int) Env::userRow($email)['id'];
    Env::db()->prepare("INSERT INTO settings (key, value) VALUES ('site_origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")->execute([Env::$base]);
    foreach ([['Host' => 'evil.example'], ['Host' => 'evil.example', 'X-Forwarded-Proto' => 'https'], ['Host' => 'evil.example:8080', 'X-Forwarded-Host' => 'evil.example']] as $h) {
        $r = $admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id], $h);
        T::passes($r, 'the request itself still works');
        T::ok(str_starts_with($r['json']['url'], Env::$base . '/#/reset/') && !str_contains($r['body'], 'evil.example'), 'the link points at the stored address: ' . substr($r['json']['url'], 0, 60));
    }

    // The admin can change the address; it is validated.
    $bad = ['http://www.example.com', 'ftp://www.example.com', 'https://www.example.com/path', 'https://www.example.com/?x=1', 'https://user@www.example.com', 'https://',
        'https://exa mple.com', 'javascript:alert(1)', 'www.example.com', '//www.example.com', 'https://www.example.com#x', "https://www.example.com\nhttps://evil.example", '', null, 5, ['https://www.example.com'], 'http://127.0.0.1.evil.example', 'http://localhost.evil.example:80'];
    foreach ($bad as $v) {
        T::fails($admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => $v]), 400, 'bad_request', 'siteOrigin ' . T::show($v));
    }
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'site_origin'"), Env::$base, 'refused values change nothing');
    foreach (['https://WWW.Example.com/' => 'https://www.example.com', ' https://shop.example.com:8443 ' => 'https://shop.example.com:8443', 'http://localhost:8094' => 'http://localhost:8094'] as $in => $out) {
        $r = $admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => $in]);
        T::eq([$r['status'], $r['json']['settings']['siteOrigin'] ?? null], [200, $out], "siteOrigin $in is stored as $out");
    }
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => 'https://www.example.com']), 'set a public address');
    $r = $admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id]);
    T::ok(str_starts_with($r['json']['url'] ?? '', 'https://www.example.com/#/reset/'), 'reset links follow the setting');
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7]), 'saving other settings');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'site_origin'"), 'https://www.example.com', 'leaves the address alone');
    T::passes($admin->post('/api/admin.php', ['action' => 'settings', 'siteOrigin' => Env::$base]), 'back to the test address');
    T::eq(Env::client()->get('/api/me.php')['json']['siteOrigin'] ?? 'absent', 'absent', 'visitors are not told the setting');
});

T::test('admin overview shows the visitor address PHP sees (settings.clientIp), to admins only', function () {
    $admin = Env::admin();
    T::eq($admin->get('/api/admin.php?action=overview')['json']['settings']['clientIp'] ?? null, '127.0.0.1', 'the address of this connection');
    $forged = ['X-Forwarded-For' => '203.0.113.9', 'X-Real-IP' => '203.0.113.9', 'CF-Connecting-IP' => '203.0.113.9', 'Forwarded' => 'for=203.0.113.9', 'Client-IP' => '203.0.113.9', 'True-Client-IP' => '203.0.113.9'];
    $r = $admin->get('/api/admin.php?action=overview', $forged);
    T::eq($r['json']['settings']['clientIp'] ?? null, '127.0.0.1', 'headers a visitor can forge do not change it (only nginx can, by setting REMOTE_ADDR)');
    T::ok(!str_contains($r['body'], '203.0.113.9'), 'the forged address appears nowhere');
    $admin->from = '127.0.0.7';
    T::eq($admin->get('/api/admin.php?action=overview')['json']['settings']['clientIp'] ?? null, '127.0.0.7', 'another connection, another address');
    $admin->from = null;
    [$user] = Env::signup('noip');
    foreach ([$user, Env::client()] as $c) {
        $r = $c->get('/api/admin.php?action=overview');
        T::ok(in_array($r['status'], [401, 403], true) && !str_contains($r['body'], 'clientIp') && !str_contains($r['body'], '127.0.0.1'), "not for non-admins ({$r['status']})");
    }
    $me = $user->get('/api/me.php');
    T::ok(!str_contains($me['body'], 'clientIp') && !str_contains($me['body'], '127.0.0.1'), 'me.php does not carry it');
    $r = $admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7]);
    T::ok(!array_key_exists('clientIp', $r['json']['settings']), 'it is part of the overview only');
});

T::test('admin API: 401 signed out, 403 for a normal account, on every action', function () {
    Env::resetRates();
    $admin = Env::admin();
    [$user, $email] = Env::signup('normal');
    $before = [Env::sql('SELECT * FROM settings ORDER BY key'), Env::sql('SELECT id, email, is_admin, comp_until, lifetime FROM users ORDER BY id'), Env::sql('SELECT * FROM promo_codes ORDER BY id')];
    $anon = Env::client();
    foreach (['overview', 'users', 'codes', 'nonsense', ''] as $action) {
        T::fails($anon->get("/api/admin.php?action=$action"), 401, 'not_signed_in', "GET $action signed out");
        T::fails($user->get("/api/admin.php?action=$action"), 403, 'forbidden', "GET $action as a normal account");
    }
    foreach (ADMIN_POSTS as $body) {
        $name = $body['action'] ?? '(none)';
        T::fails($anon->post('/api/admin.php', $body), 401, 'not_signed_in', "POST $name signed out");
        $r = $user->post('/api/admin.php', $body);
        T::fails($r, 403, 'forbidden', "POST $name as a normal account");
        T::ok(!str_contains($r['body'], 'sk_test') && !isset($r['json']['url']) && !isset($r['json']['code']), "POST $name gives nothing away");
    }
    $after = [Env::sql('SELECT * FROM settings ORDER BY key'), Env::sql('SELECT id, email, is_admin, comp_until, lifetime FROM users ORDER BY id'), Env::sql('SELECT * FROM promo_codes ORDER BY id')];
    T::ok($before === $after, 'nothing in the database changed');
    T::eq(count(Env::stripeRequests()), 0, 'Stripe was never called');
    T::eq($user->get('/api/me.php')['json']['user']['admin'], false, 'still not an admin');
    T::passes($admin->get('/api/admin.php?action=overview'), 'the admin is let in');
});

T::test('admin: overview, settings and their validation', function () {
    $admin = Env::admin();
    $r = $admin->get('/api/admin.php?action=overview');
    T::passes($r, 'overview');
    T::eq(array_keys($r['json']), ['ok', 'stats', 'settings'], 'overview keys');
    T::eq(array_keys($r['json']['stats']), ['users', 'trialsActive', 'compActive', 'subsActive', 'mrrCents', 'signups7d'], 'stats keys');
    T::eq($r['json']['stats']['users'], (int) Env::val('SELECT COUNT(*) FROM users'), 'user count');
    T::eq(array_keys($r['json']['settings']), ['trialDays', 'priceCents', 'freeGamesPerLeague', 'supportEmail', 'siteOrigin', 'stripe', 'clientIp'], 'settings keys');
    T::eq(array_slice($r['json']['settings']['stripe'], 0, 5), ['connected' => false, 'mode' => null, 'keyLast4' => null, 'priceId' => null, 'webhookOk' => false], 'stripe not connected');
    T::eq($r['headers']['cache-control'][0] ?? '', 'no-store', 'no-store');

    $r = $admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 14, 'priceCents' => 799, 'freeGamesPerLeague' => 2, 'supportEmail' => ' Help@Example.com ']);
    T::passes($r, 'save settings');
    T::eq(array_slice($r['json']['settings'], 0, 4), ['trialDays' => 14, 'priceCents' => 799, 'freeGamesPerLeague' => 2, 'supportEmail' => 'help@example.com'], 'settings echoed');
    $me = Env::client()->get('/api/me.php')['json'];
    T::eq([$me['plan']['trialDays'], $me['plan']['priceCents'], $me['plan']['priceLabel'], $me['free']['gamesPerLeague'], $me['supportEmail']], [14, 799, '$7.99', 2, 'help@example.com'], 'visitors see the new settings');
    foreach ([['trialDays' => -1], ['trialDays' => 366], ['trialDays' => 'soon'], ['trialDays' => 1.5], ['priceCents' => 49], ['priceCents' => 100001], ['priceCents' => null],
        ['freeGamesPerLeague' => -1], ['freeGamesPerLeague' => 21], ['supportEmail' => 'not-an-email']] as $bad) {
        $r = $admin->post('/api/admin.php', ['action' => 'settings'] + $bad);
        T::ok($r['status'] === 400 && $r['json']['ok'] === false, 'refused: ' . T::show($bad) . " -> {$r['status']}");
    }
    $r = $admin->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7, 'priceCents' => 499, 'freeGamesPerLeague' => 1, 'supportEmail' => null]);
    T::eq(array_slice($r['json']['settings'], 0, 4), ['trialDays' => 7, 'priceCents' => 499, 'freeGamesPerLeague' => 1, 'supportEmail' => null], 'defaults restored, support email cleared');
});

T::test('admin: codes (create, auto-generate, validate, update, delete)', function () {
    $admin = Env::admin();
    $auto = $admin->post('/api/admin.php', ['action' => 'code_create', 'kind' => 'days', 'days' => 14])['json']['code'] ?? [];
    T::ok(preg_match('/^[A-Z0-9-]{4,32}$/', $auto['code'] ?? '') === 1 && strlen($auto['code']) >= 10, 'auto-generated code: ' . ($auto['code'] ?? ''));
    T::eq(array_keys($auto), ['id', 'code', 'kind', 'days', 'percentOff', 'months', 'maxRedemptions', 'redeemed', 'expiresAt', 'active', 'note', 'createdAt'], 'code keys');
    T::fails($admin->post('/api/admin.php', ['action' => 'code_create', 'kind' => 'lifetime', 'code' => strtolower($auto['code'])]), 409, 'code_exists', 'duplicate code');
    foreach ([
        ['kind' => 'weekly'], ['kind' => 'days'], ['kind' => 'days', 'days' => 0], ['kind' => 'days', 'days' => 3651], ['kind' => 'days', 'days' => '7 days'],
        ['kind' => 'discount', 'percentOff' => 0, 'months' => 1], ['kind' => 'discount', 'percentOff' => 101, 'months' => 1], ['kind' => 'discount', 'percentOff' => 50, 'months' => 13],
        ['kind' => 'discount', 'percentOff' => 50], ['kind' => 'discount', 'percentOff' => 50, 'months' => -1],
        ['kind' => 'lifetime', 'code' => 'abc'], ['kind' => 'lifetime', 'code' => 'has space'], ['kind' => 'lifetime', 'code' => str_repeat('A', 33)], ['kind' => 'lifetime', 'code' => 'ünïcode'],
        ['kind' => 'lifetime', 'maxRedemptions' => 0], ['kind' => 'lifetime', 'maxRedemptions' => 'many'], ['kind' => 'lifetime', 'expiresAt' => 'tomorrow'], ['kind' => 'lifetime', 'note' => str_repeat('n', 201)],
    ] as $bad) {
        $r = $admin->post('/api/admin.php', ['action' => 'code_create'] + $bad);
        T::ok($r['status'] === 400 && $r['json']['ok'] === false, 'refused: ' . substr(T::show($bad), 0, 70) . " -> {$r['status']}");
    }
    $c = $admin->post('/api/admin.php', ['action' => 'code_create', 'kind' => 'discount', 'code' => 'Launch-25', 'percentOff' => 25, 'months' => 12, 'maxRedemptions' => 100, 'expiresAt' => '2030-01-01T00:00:00Z', 'note' => 'ads'])['json']['code'];
    T::eq([$c['code'], $c['kind'], $c['days'], $c['percentOff'], $c['months'], $c['maxRedemptions'], $c['expiresAt'], $c['note']], ['LAUNCH-25', 'discount', null, 25, 12, 100, '2030-01-01T00:00:00Z', 'ads'], 'discount code stored');
    $u = $admin->post('/api/admin.php', ['action' => 'code_update', 'id' => $c['id'], 'active' => false, 'maxRedemptions' => null, 'expiresAt' => null, 'note' => 'paused'])['json']['code'] ?? [];
    T::eq([$u['active'], $u['maxRedemptions'], $u['expiresAt'], $u['note']], [false, null, null, 'paused'], 'updated');
    $u = $admin->post('/api/admin.php', ['action' => 'code_update', 'id' => $c['id'], 'note' => null])['json']['code'] ?? [];
    T::eq([$u['active'], $u['note']], [false, null], 'fields that are not sent stay as they are');
    $r = $admin->post('/api/admin.php', ['action' => 'code_update', 'id' => $c['id'], 'active' => true, 'maxRedemptions' => -5]);
    T::eq([$r['status'], (int) Env::val('SELECT active FROM promo_codes WHERE id = ?', [$c['id']])], [400, 0], 'an invalid update changes nothing');
    T::fails($admin->post('/api/admin.php', ['action' => 'code_update', 'id' => 999999, 'active' => true]), 404, 'not_found', 'update unknown code');
    $list = $admin->get('/api/admin.php?action=codes')['json']['codes'];
    T::ok(in_array('LAUNCH-25', array_column($list, 'code'), true), 'listed');
    T::passes($admin->post('/api/admin.php', ['action' => 'code_delete', 'id' => $c['id']]), 'delete');
    T::fails($admin->post('/api/admin.php', ['action' => 'code_delete', 'id' => $c['id']]), 404, 'not_found', 'delete twice');
    T::ok(!in_array('LAUNCH-25', array_column($admin->get('/api/admin.php?action=codes')['json']['codes'], 'code'), true), 'gone from the list');
});

T::test('admin: users list, search, paging, grant days, make admin, last admin', function () {
    Env::resetRates();
    $admin = Env::admin();
    $adminId = $admin->get('/api/me.php')['json']['user']['id'];
    for ($i = 0; $i < 3; $i++) {
        Env::signup('findme_x');
    }
    [$target, $email] = Env::signup('grantee');
    $id = (int) Env::userRow($email)['id'];
    Env::db()->prepare('UPDATE users SET trial_until = ? WHERE id = ?')->execute([time() - 60, $id]);

    $r = $admin->get('/api/admin.php?action=users');
    T::eq(array_keys($r['json']), ['ok', 'users', 'total', 'page', 'pages'], 'users keys');
    $total = (int) Env::val('SELECT COUNT(*) FROM users');
    T::eq([$r['json']['total'], $r['json']['page'], $r['json']['pages'], count($r['json']['users'])], [$total, 1, (int) ceil($total / 25), min(25, $total)], '25 per page');
    T::eq(array_keys($r['json']['users'][0]), ['id', 'email', 'admin', 'createdAt', 'lastSeenAt', 'tier', 'reason', 'trialUntil', 'compUntil', 'lifetime', 'subStatus'], 'user row keys');
    T::ok(!str_contains($r['body'], 'pass_hash') && !str_contains($r['body'], '$argon2') && !str_contains($r['body'], '$2y$'), 'no password hashes');
    $p2 = $admin->get('/api/admin.php?action=users&page=2')['json'];
    T::eq($p2['page'], min(2, $p2['pages']), 'page 2');
    T::eq(array_values(array_intersect(array_column($p2['users'], 'id'), array_column($r['json']['users'], 'id'))), $p2['pages'] > 1 ? [] : array_column($p2['users'], 'id'), 'pages do not overlap');
    T::eq($admin->get('/api/admin.php?action=users&page=9999')['json']['page'], $p2['pages'], 'a page past the end is the last page');
    $s = $admin->get('/api/admin.php?action=users&q=FINDME_')['json'];
    T::eq([$s['total'], count($s['users'])], [3, 3], 'search by part of the email (the underscore is not a wildcard)');
    T::eq($admin->get('/api/admin.php?action=users&q=' . rawurlencode('%'))['json']['total'], 0, 'the percent sign is not a wildcard');
    T::eq($admin->get('/api/admin.php?action=users&q=' . rawurlencode("' OR 1=1 --"))['json']['total'], 0, 'quotes are just text');

    $g = $admin->post('/api/admin.php', ['action' => 'user_grant', 'id' => $id, 'days' => 10]);
    T::passes($g, 'grant 10 days');
    $a = $target->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['reason']], ['premium', 'promo'], 'the account is premium');
    T::ok(abs(strtotime($a['compUntil']) - (time() + 10 * 86400)) < 5, '10 days');
    $admin->post('/api/admin.php', ['action' => 'user_grant', 'id' => $id, 'days' => -4]);
    T::ok(abs(strtotime($target->get('/api/me.php')['json']['access']['compUntil']) - (time() + 6 * 86400)) < 5, 'minus 4 days leaves 6');
    $admin->post('/api/admin.php', ['action' => 'user_grant', 'id' => $id, 'days' => -30]);
    $a = $target->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['compUntil']], ['free', null], 'taking more than is left ends the comp time');
    T::fails($admin->post('/api/admin.php', ['action' => 'user_grant', 'id' => 999999, 'days' => 5]), 404, 'not_found', 'unknown account');
    T::eq($admin->post('/api/admin.php', ['action' => 'user_grant', 'id' => $id, 'days' => 99999])['status'], 400, 'absurd number of days');

    T::passes($admin->post('/api/admin.php', ['action' => 'user_admin', 'id' => $id, 'admin' => true]), 'make admin');
    T::eq($target->get('/api/me.php')['json']['access']['reason'], 'admin', 'the account is an admin now');
    T::passes($target->get('/api/admin.php?action=overview'), 'and can open the admin API');
    T::passes($admin->post('/api/admin.php', ['action' => 'user_admin', 'id' => $id, 'admin' => false]), 'remove admin');
    T::fails($target->get('/api/admin.php?action=overview'), 403, 'forbidden', 'locked out again');
    Env::db()->prepare('UPDATE users SET is_admin = 0 WHERE id <> ?')->execute([$adminId]);
    T::fails($admin->post('/api/admin.php', ['action' => 'user_admin', 'id' => $adminId, 'admin' => false]), 409, 'last_admin', 'the last admin cannot be removed');
    T::fails($admin->post('/api/admin.php', ['action' => 'user_delete', 'id' => $adminId]), 409, 'last_admin', 'nor deleted');
    T::fails($admin->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 409, 'last_admin', 'nor delete their own account');
    T::eq((int) Env::val('SELECT is_admin FROM users WHERE id = ?', [$adminId]), 1, 'still admin');
    T::eq($admin->post('/api/admin.php', ['action' => 'user_admin', 'id' => $id, 'admin' => 'yes'])['status'], 400, 'admin must be a boolean');

    T::passes($admin->post('/api/admin.php', ['action' => 'user_delete', 'id' => $id]), 'delete an account');
    T::eq(Env::userRow($email), null, 'gone');
    T::eq($target->get('/api/me.php')['json']['user'], null, 'and signed out');
    T::fails($admin->post('/api/admin.php', ['action' => 'user_delete', 'id' => $id]), 404, 'not_found', 'delete twice');
});

T::test('admin reset link: one-time, 24 hours, signs the user in and everyone else out', function () {
    Env::resetRates();
    $admin = Env::admin();
    [$old, $email] = Env::signup('forgot');
    $id = (int) Env::userRow($email)['id'];
    $r = $admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id]);
    T::passes($r, 'make a link');
    T::ok(preg_match('~^' . preg_quote(Env::$base, '~') . '/#/reset/([0-9a-f]{64})$~', $r['json']['url'] ?? '', $m) === 1, 'link is <origin>/#/reset/<token>: ' . ($r['json']['url'] ?? ''));
    $token = $m[1] ?? '';
    T::eq((int) Env::val('SELECT COUNT(*) FROM reset_tokens WHERE token_hash = ?', [hash('sha256', $token)]), 1, 'only the hash of the token is stored');
    T::eq((int) Env::val('SELECT COUNT(*) FROM reset_tokens WHERE token_hash = ?', [$token]), 0, 'not the token');

    $visitor = Env::client();
    foreach (['', 'nope', str_repeat('0', 64), strtoupper($token), substr($token, 0, 63), null, [$token]] as $bad) {
        T::fails($visitor->post('/api/reset.php', ['token' => $bad, 'password' => 'brand new pass 9']), 400, 'bad_token', 'token ' . substr(T::show($bad), 0, 24));
    }
    T::fails($visitor->post('/api/reset.php', ['token' => $token, 'password' => 'short']), 400, 'weak_password', 'weak password');
    $r = $visitor->post('/api/reset.php', ['token' => $token, 'password' => 'brand new pass 9']);
    T::passes($r, 'reset (a weak password before did not burn the link)');
    T::eq(array_keys($r['json']), ME_KEYS, 'me body');
    T::eq($r['json']['user']['email'], $email, 'signed in as the account');
    T::ok($visitor->cookie !== null && $visitor->get('/api/me.php')['json']['user']['id'] === $id, 'session works');
    T::eq($old->get('/api/me.php')['json']['user'], null, 'sessions from before the reset are gone');
    T::fails(Env::client()->post('/api/reset.php', ['token' => $token, 'password' => 'again again 123']), 400, 'bad_token', 'the link works once');
    T::fails(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 401, 'bad_credentials', 'old password is dead');
    T::passes(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'brand new pass 9']), 'new password works');

    // 24 hours, and a newer link replaces an older one.
    $t1 = substr($admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id])['json']['url'], -64);
    $t2 = substr($admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id])['json']['url'], -64);
    T::fails(Env::client()->post('/api/reset.php', ['token' => $t1, 'password' => 'whatever 12345']), 400, 'bad_token', 'the older link stopped working');
    Env::clock(86400 + 60);
    T::fails(Env::client()->post('/api/reset.php', ['token' => $t2, 'password' => 'whatever 12345']), 400, 'bad_token', 'expired after 24 hours');
    Env::clock(86400 - 3600);
    Env::resetRates();
    T::passes(Env::client()->post('/api/reset.php', ['token' => $t2, 'password' => 'whatever 12345']), 'fine within 24 hours');
    Env::clock(0);
    T::fails($admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => 999999]), 404, 'not_found', 'unknown account');
    // Two parallel uses of one link: one wins.
    $t3 = substr($admin->post('/api/admin.php', ['action' => 'user_reset_link', 'id' => $id])['json']['url'], -64);
    Env::resetRates();
    $handles = [];
    for ($i = 0; $i < 4; $i++) {
        $handles[] = Env::client()->handle('POST', '/api/reset.php', ['token' => $t3, 'password' => "parallel pass $i"], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    T::eq(count(array_filter(parallel($handles), static fn ($r) => $r['status'] === 200)), 1, 'a link used four times at once works once');
    Env::resetRates();
});
