<?php
declare(strict_types=1);
// Promo codes: every kind, limits, expiry, double redemption, case, concurrency.

function mkcode(array $params): array
{
    $r = Env::admin()->post('/api/admin.php', ['action' => 'code_create'] + $params);
    if ($r['status'] !== 200) {
        throw new RuntimeException('code_create failed: ' . $r['body']);
    }
    return $r['json']['code'];
}

/** A signed-in account whose trial is over, so only the code under test gives access. */
function free_user(string $tag = 'promo'): array
{
    [$c, $email] = Env::signup($tag);
    Env::db()->prepare('UPDATE users SET trial_until = ? WHERE email = ?')->execute([time() - 3600, $email]);
    return [$c, $email];
}

T::test('redeem needs a signed-in user and a real code', function () {
    Env::resetRates();
    T::fails(Env::client()->post('/api/redeem.php', ['code' => 'ANYTHING']), 401, 'not_signed_in', 'signed out');
    [$c] = free_user();
    foreach (['NOSUCHCODE', '', 'ab', str_repeat('A', 33), 'bad code!', "X' OR '1'='1", null, 5] as $bad) {
        T::fails($c->post('/api/redeem.php', ['code' => $bad]), 404, 'bad_code', 'code ' . T::show($bad));
    }
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'still free');
});

T::test('days code: adds comp time from the later of now and the current comp end; case-insensitive; once per account', function () {
    Env::resetRates();
    $code = mkcode(['code' => 'welcome-30', 'kind' => 'days', 'days' => 30, 'note' => 'launch']);
    T::eq([$code['code'], $code['kind'], $code['days'], $code['percentOff'], $code['months'], $code['maxRedemptions'], $code['redeemed'], $code['expiresAt'], $code['active'], $code['note']],
        ['WELCOME-30', 'days', 30, null, null, null, 0, null, true, 'launch'], 'stored upper case with the contract fields');
    [$c] = free_user();
    $r = $c->post('/api/redeem.php', ['code' => '  Welcome-30 ']);
    T::passes($r, 'redeem in mixed case with spaces');
    T::eq(array_keys($r['json']), ['ok', 'applied', 'me'], 'response keys');
    T::eq($r['json']['applied'], ['kind' => 'days', 'label' => '30 days of Premium'], 'applied');
    $a = $r['json']['me']['access'];
    T::eq([$a['tier'], $a['reason'], $a['lifetime']], ['premium', 'promo', false], 'premium by promo');
    T::eq($a['until'], $a['compUntil'], 'until is the comp end');
    T::ok(abs(strtotime($a['compUntil']) - (time() + 30 * 86400)) < 5, '30 days from now');
    T::eq(array_keys($r['json']['me']), ME_KEYS, 'me is the me.php body');
    T::fails($c->post('/api/redeem.php', ['code' => 'WELCOME-30']), 409, 'already_redeemed', 'second time');
    T::fails($c->post('/api/redeem.php', ['code' => 'welcome-30']), 409, 'already_redeemed', 'second time, other case');
    T::ok(abs(strtotime($c->get('/api/me.php')['json']['access']['compUntil']) - (time() + 30 * 86400)) < 5, 'nothing was added twice');

    // A second code stacks on the end of the first.
    mkcode(['code' => 'PLUS7', 'kind' => 'days', 'days' => 7]);
    $r = $c->post('/api/redeem.php', ['code' => 'plus7']);
    T::eq($r['json']['applied']['label'] ?? null, '7 days of Premium', 'label');
    T::ok(abs(strtotime($r['json']['me']['access']['compUntil']) - (time() + 37 * 86400)) < 5, 'extends from the current comp end (37 days)');
    // Comp time that already ran out: the new days count from now, not from the old end.
    [$d, $email] = free_user();
    Env::db()->prepare('UPDATE users SET comp_until = ? WHERE email = ?')->execute([time() - 90 * 86400, $email]);
    $r = $d->post('/api/redeem.php', ['code' => 'PLUS7']);
    T::ok(abs(strtotime($r['json']['me']['access']['compUntil']) - (time() + 7 * 86400)) < 5, 'expired comp time: counts from now');
    mkcode(['code' => 'ONE-DAY', 'kind' => 'days', 'days' => 1]);
    T::eq($d->post('/api/redeem.php', ['code' => 'ONE-DAY'])['json']['applied']['label'] ?? null, '1 day of Premium', 'singular label');
    // Comp time ends.
    Env::clock(9 * 86400);
    T::eq($d->get('/api/me.php')['json']['access']['tier'], 'free', 'free again after the comp days');
    Env::clock(0);
});

T::test('lifetime code', function () {
    Env::resetRates();
    mkcode(['code' => 'FOREVER', 'kind' => 'lifetime']);
    [$c, $email] = free_user();
    $r = $c->post('/api/redeem.php', ['code' => 'forever']);
    T::eq($r['json']['applied'] ?? null, ['kind' => 'lifetime', 'label' => 'Lifetime Premium'], 'applied');
    $a = $r['json']['me']['access'];
    T::eq([$a['tier'], $a['reason'], $a['until'], $a['lifetime']], ['premium', 'promo', null, true], 'premium for good, no end date');
    Env::clock(3000 * 86400);
    $later = Env::client();
    T::passes($later->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'sign in years later');
    T::eq($later->get('/api/me.php')['json']['access']['tier'] ?? null, 'premium', 'still premium years later');
    Env::clock(0);
});

T::test('discount code: remembered as the pending discount, even with payments off', function () {
    Env::resetRates();
    mkcode(['code' => 'HALF3', 'kind' => 'discount', 'percentOff' => 50, 'months' => 3]);
    mkcode(['code' => 'TEN-EVER', 'kind' => 'discount', 'percentOff' => 10, 'months' => 0]);
    mkcode(['code' => 'FIRSTFREE', 'kind' => 'discount', 'percentOff' => 100, 'months' => 1]);
    [$c] = free_user();
    T::eq($c->get('/api/me.php')['json']['plan']['paymentsOn'], false, 'payments are off in this test');
    $r = $c->post('/api/redeem.php', ['code' => 'half3']);
    T::eq($r['json']['applied'] ?? null, ['kind' => 'discount', 'label' => '50% off your first 3 months'], 'applied');
    $a = $r['json']['me']['access'];
    T::eq($a['pendingDiscount'], ['code' => 'HALF3', 'label' => '50% off your first 3 months'], 'pending discount');
    T::eq($a['tier'], 'free', 'a discount alone gives no access');
    T::eq($c->post('/api/redeem.php', ['code' => 'TEN-EVER'])['json']['me']['access']['pendingDiscount'] ?? null, ['code' => 'TEN-EVER', 'label' => '10% off every month'], 'a later discount code replaces it');
    T::eq($c->post('/api/redeem.php', ['code' => 'FIRSTFREE'])['json']['applied']['label'] ?? null, '100% off your first month', 'one-month label');
    // Deleting the code clears the pending discount.
    $id = (int) Env::val("SELECT id FROM promo_codes WHERE code = 'FIRSTFREE'");
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'code_delete', 'id' => $id]), 'delete the code');
    T::eq($c->get('/api/me.php')['json']['access']['pendingDiscount'], null, 'pending discount gone with the code');
});

T::test('max redemptions, expiry and inactive codes', function () {
    Env::resetRates();
    $code = mkcode(['code' => 'TWO-ONLY', 'kind' => 'days', 'days' => 5, 'maxRedemptions' => 2]);
    [$a] = free_user();
    [$b] = free_user();
    [$c] = free_user();
    T::passes($a->post('/api/redeem.php', ['code' => 'TWO-ONLY']), 'first');
    T::passes($b->post('/api/redeem.php', ['code' => 'TWO-ONLY']), 'second');
    T::fails($c->post('/api/redeem.php', ['code' => 'TWO-ONLY']), 409, 'code_used_up', 'third');
    T::eq($c->get('/api/me.php')['json']['access']['tier'], 'free', 'the third account got nothing');
    T::fails($a->post('/api/redeem.php', ['code' => 'TWO-ONLY']), 409, 'already_redeemed', 'an account that has it is told so, not "used up"');
    $codes = Env::admin()->get('/api/admin.php?action=codes')['json']['codes'];
    $mine = array_values(array_filter($codes, static fn ($x) => $x['code'] === 'TWO-ONLY'))[0];
    T::eq([$mine['redeemed'], $mine['maxRedemptions']], [2, 2], 'admin list shows 2 of 2');
    // Raising the cap opens it again.
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'code_update', 'id' => $code['id'], 'maxRedemptions' => 3]), 'raise the cap');
    T::passes($c->post('/api/redeem.php', ['code' => 'TWO-ONLY']), 'third works after the cap was raised');

    $future = gmdate('Y-m-d\TH:i:s\Z', time() + 3600);
    $exp = mkcode(['code' => 'SOON-GONE', 'kind' => 'days', 'days' => 5, 'expiresAt' => $future]);
    T::eq($exp['expiresAt'], $future, 'expiry stored');
    [$d] = free_user();
    [$e] = free_user();
    T::passes($d->post('/api/redeem.php', ['code' => 'SOON-GONE']), 'before the expiry');
    Env::clock(3700);
    T::fails($e->post('/api/redeem.php', ['code' => 'SOON-GONE']), 409, 'code_expired', 'after the expiry');
    Env::clock(0);
    mkcode(['code' => 'LONG-GONE', 'kind' => 'lifetime', 'expiresAt' => '2020-01-01']);
    T::fails($e->post('/api/redeem.php', ['code' => 'LONG-GONE']), 409, 'code_expired', 'a code that expired years ago');

    $off = mkcode(['code' => 'SWITCHED-OFF', 'kind' => 'lifetime']);
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'code_update', 'id' => $off['id'], 'active' => false]), 'deactivate');
    T::fails($e->post('/api/redeem.php', ['code' => 'SWITCHED-OFF']), 404, 'bad_code', 'inactive code');
    T::eq($e->get('/api/me.php')['json']['access']['tier'], 'free', 'nothing was granted by any refused code');
});

T::test('concurrency: parallel requests cannot redeem more than the cap, nor twice per account', function () {
    Env::resetRates();
    $code = mkcode(['code' => 'RACE-5', 'kind' => 'days', 'days' => 10, 'maxRedemptions' => 5]);
    $users = [];
    for ($i = 0; $i < 14; $i++) {
        $users[] = free_user('race')[0];
    }
    Env::resetRates();
    $handles = [];
    foreach ($users as $u) {
        $handles[] = $u->handle('POST', '/api/redeem.php', ['code' => 'RACE-5'], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $res = parallel($handles);
    $ok = count(array_filter($res, static fn ($r) => $r['status'] === 200));
    $usedUp = count(array_filter($res, static fn ($r) => ($r['json']['error']['code'] ?? '') === 'code_used_up'));
    T::eq([$ok, $usedUp], [5, 9], 'exactly 5 of 14 parallel redemptions succeed');
    T::eq((int) Env::val('SELECT redeemed FROM promo_codes WHERE id = ?', [$code['id']]), 5, 'counter is 5');
    T::eq((int) Env::val('SELECT COUNT(*) FROM redemptions WHERE code_id = ?', [$code['id']]), 5, '5 redemption rows');
    T::eq((int) Env::val('SELECT COUNT(*) FROM users WHERE comp_until > ? AND email LIKE ?', [time() + 86400, 'race%']), 5, '5 accounts got the days');

    // One account firing the same code many times at once gets it once.
    Env::resetRates();
    $one = mkcode(['code' => 'ONCE-EACH', 'kind' => 'days', 'days' => 10]);
    [$u, $email] = free_user('race');
    $handles = [];
    for ($i = 0; $i < 8; $i++) {
        $handles[] = $u->handle('POST', '/api/redeem.php', ['code' => 'ONCE-EACH'], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $res = parallel($handles);
    T::eq(count(array_filter($res, static fn ($r) => $r['status'] === 200)), 1, 'one success');
    T::eq(count(array_filter($res, static fn ($r) => ($r['json']['error']['code'] ?? '') === 'already_redeemed')), 7, 'seven "already redeemed"');
    T::eq((int) Env::val('SELECT redeemed FROM promo_codes WHERE id = ?', [$one['id']]), 1, 'counted once');
    T::ok(abs((int) Env::userRow($email)['comp_until'] - (time() + 10 * 86400)) < 5, 'the days were added once');
    // The database itself refuses a second row for the same account and code.
    $threw = false;
    try {
        Env::db()->prepare('INSERT INTO redemptions (code_id, user_id, redeemed_at) VALUES (?, ?, ?)')->execute([$one['id'], Env::userRow($email)['id'], time()]);
    } catch (PDOException $e) {
        $threw = str_contains($e->getMessage(), 'UNIQUE');
    }
    T::ok($threw, 'UNIQUE (code_id, user_id) is enforced by the database');
});
