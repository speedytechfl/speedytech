<?php
declare(strict_types=1);
// Accounts and sessions over HTTP.

const ME_KEYS = ['ok', 'backend', 'user', 'access', 'plan', 'free', 'supportEmail', 'adminClaimOpen'];
const ACCESS_KEYS = ['tier', 'reason', 'until', 'trialUsed', 'trialEndsAt', 'compUntil', 'lifetime', 'sub', 'pendingDiscount'];

T::test('me.php for a signed-out visitor has the contract shape', function () {
    $r = Env::client()->get('/api/me.php');
    T::passes($r, 'me');
    $j = $r['json'];
    T::eq(array_keys($j), ME_KEYS, 'top-level keys');
    T::eq($j['backend'], 1, 'backend marker');
    T::eq($j['user'], null, 'no user');
    T::eq(array_keys($j['access']), ACCESS_KEYS, 'access keys');
    T::eq([$j['access']['tier'], $j['access']['reason'], $j['access']['until'], $j['access']['trialUsed'], $j['access']['sub'], $j['access']['pendingDiscount']], ['free', 'none', null, false, null, null], 'free access');
    T::eq($j['plan'], ['priceCents' => 499, 'priceLabel' => '$4.99', 'interval' => 'month', 'trialDays' => 7, 'paymentsOn' => false], 'plan defaults');
    T::eq($j['free'], ['gamesPerLeague' => 1], 'free games default');
    T::eq([$j['supportEmail'], $j['adminClaimOpen']], [null, false], 'support email and claim');
    T::eq($r['headers']['cache-control'][0] ?? '', 'no-store', 'no-store');
    T::eq($r['headers']['x-content-type-options'][0] ?? '', 'nosniff', 'nosniff');
    T::ok(str_starts_with($r['headers']['content-type'][0] ?? '', 'application/json'), 'json content type');
    T::ok(!isset($r['headers']['set-cookie']) && !isset($r['headers']['x-powered-by']), 'no cookie, no PHP banner');
    T::eq(Env::val('PRAGMA journal_mode'), 'wal', 'database is in WAL mode');
    T::eq((int) Env::val('PRAGMA user_version'), 2, 'schema version');
    T::eq(Env::val("SELECT value FROM settings WHERE key = 'schema_version'"), '2', 'schema version recorded');
    T::eq(substr(sprintf('%o', fileperms(Env::$priv . '/ssp.sqlite')), -3), '600', 'database file is private');
});

T::test('register: creates the account, signs in, starts the trial', function () {
    Env::resetRates();
    $c = Env::client();
    $r = $c->post('/api/register.php', ['email' => '  First.User@Example.COM ', 'password' => 'correct horse 1']);
    T::passes($r, 'register');
    $j = $r['json'];
    T::eq(array_keys($j), array_merge(ME_KEYS, ['trialStarted']), 'me body plus trialStarted');
    T::eq($j['trialStarted'], true, 'trial started');
    T::eq($j['user']['email'], 'first.user@example.com', 'email trimmed and lower-cased');
    T::eq(array_keys($j['user']), ['id', 'email', 'admin', 'createdAt'], 'user keys');
    T::eq($j['user']['admin'], false, 'not admin');
    T::ok(preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/', $j['user']['createdAt']) === 1, 'ISO createdAt');
    T::eq([$j['access']['tier'], $j['access']['reason'], $j['access']['trialUsed']], ['premium', 'trial', true], 'premium by trial');
    T::eq($j['access']['until'], $j['access']['trialEndsAt'], 'until is the trial end');
    T::ok(abs(strtotime($j['access']['trialEndsAt']) - (time() + 7 * 86400)) < 5, 'trial is 7 days');
    $cookie = $r['headers']['set-cookie'][0] ?? '';
    T::ok(preg_match('/^ssp_s=[0-9a-f]{64};/', $cookie) === 1, 'cookie is 256 random bits in hex');
    T::ok(stripos($cookie, 'HttpOnly') !== false && stripos($cookie, 'SameSite=Lax') !== false && stripos($cookie, 'path=/') !== false && stripos($cookie, 'Max-Age=2592000') !== false, "cookie flags: $cookie");
    T::ok(stripos($cookie, 'secure') === false, 'no Secure flag on plain http');
    T::eq($r['headers']['cache-control'][0] ?? '', 'no-store', 'no-store');
    $row = Env::userRow('first.user@example.com');
    T::ok(password_verify('correct horse 1', $row['pass_hash']) && !str_contains($row['pass_hash'], 'correct horse'), 'password is hashed');
    T::ok(str_starts_with($row['pass_hash'], '$argon2id$') || str_starts_with($row['pass_hash'], '$2y$'), 'argon2id or bcrypt');
    T::eq(Env::val('SELECT COUNT(*) FROM sessions WHERE token_hash = ?', [hash('sha256', $c->cookie)]), 1, 'only the SHA-256 of the token is stored');
    T::eq(Env::val('SELECT COUNT(*) FROM sessions WHERE token_hash = ?', [$c->cookie]), 0, 'the token itself is not stored');
    $me = $c->get('/api/me.php');
    T::eq($me['json']['user']['email'] ?? null, 'first.user@example.com', 'me.php knows the session');

    $dup = Env::client()->post('/api/register.php', ['email' => 'FIRST.user@example.com', 'password' => 'another password']);
    T::fails($dup, 409, 'email_taken', 'duplicate email, different case');
    T::ok(!isset($dup['headers']['set-cookie']), 'no session for a refused registration');

    $https = Env::client()->post('/api/register.php', ['email' => Env::email('tls'), 'password' => 'correct horse 1'], ['X-Forwarded-Proto' => 'https']);
    T::ok(stripos($https['headers']['set-cookie'][0] ?? '', '; secure') !== false, 'Secure flag when the site is on https');
});

T::test('register: invalid email and weak password', function () {
    Env::resetRates();
    $c = Env::client();
    foreach (['', 'nope', 'a@b', 'two@@example.com', str_repeat('a', 250) . '@example.com', 'has space@example.com', null, 12, ['x@example.com']] as $bad) {
        T::fails($c->post('/api/register.php', ['email' => $bad, 'password' => 'correct horse 1']), 400, 'invalid_email', 'email ' . T::show($bad));
    }
    foreach (['short', '1234567', str_repeat('x', 201), null, 12345678, ['password1']] as $bad) {
        T::fails($c->post('/api/register.php', ['email' => Env::email('weak'), 'password' => $bad]), 400, 'weak_password', 'password ' . substr(T::show($bad), 0, 30));
    }
    T::passes($c->post('/api/register.php', ['email' => Env::email('long'), 'password' => str_repeat('é', 200)]), '200 characters is allowed');
    T::passes(Env::client()->post('/api/register.php', ['email' => Env::email('min'), 'password' => '12345678']), '8 characters is allowed');
});

T::test('register: only plain addresses (no quoted part, no address literal: nothing that can carry markup)', function () {
    Env::resetRates();
    $c = Env::client();
    foreach (['"<svg/onload=alert(1)>"@example.com', '"quoted"@example.com', 'user@[127.0.0.1]', '"a\\"b"@example.com'] as $bad) {
        T::fails($c->post('/api/register.php', ['email' => $bad, 'password' => 'correct horse 1']), 400, 'invalid_email', 'email ' . T::show($bad));
        T::fails(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'supportEmail' => $bad]), 400, 'invalid_email', 'support email ' . T::show($bad));
    }
    T::eq((int) Env::val("SELECT COUNT(*) FROM users WHERE email LIKE '%\"%' OR email LIKE '%<%' OR email LIKE '%[%'"), 0, 'no such address is stored');
    Env::resetRates();
    foreach (["o'brien+tag@example.com", 'first.last_x-y@sub.example.co.uk'] as $good) {
        Env::db()->exec("DELETE FROM rate_events WHERE bucket IN ('register_ip', 'trial_ip')");
        T::passes(Env::client()->post('/api/register.php', ['email' => $good, 'password' => 'correct horse 1']), 'ordinary address ' . $good);
    }
});

T::test('logout, login, wrong password and unknown email look the same', function () {
    Env::resetRates();
    [$c, $email] = Env::signup('login');
    $token = $c->cookie;
    $out = $c->post('/api/logout.php');
    T::eq($out['json'], ['ok' => true], 'logout body');
    T::eq($c->cookie, null, 'cookie cleared');
    T::eq(Env::val('SELECT COUNT(*) FROM sessions WHERE token_hash = ?', [hash('sha256', (string) $token)]), 0, 'session row removed');
    $c->cookie = $token;
    T::eq($c->get('/api/me.php')['json']['user'], null, 'the old cookie no longer works');
    $c->cookie = null;
    T::passes($c->post('/api/logout.php'), 'logout when signed out is fine');

    $wrong = $c->post('/api/login.php', ['email' => $email, 'password' => 'wrong password']);
    $unknown = $c->post('/api/login.php', ['email' => 'nobody-here@example.com', 'password' => 'wrong password']);
    T::fails($wrong, 401, 'bad_credentials', 'wrong password');
    T::fails($unknown, 401, 'bad_credentials', 'unknown email');
    T::eq($unknown['body'], $wrong['body'], 'identical answer for unknown email and wrong password');
    T::ok(!isset($wrong['headers']['set-cookie']), 'no cookie on failure');
    T::fails($c->post('/api/login.php', ['email' => 'not an email', 'password' => 'x']), 401, 'bad_credentials', 'malformed email');
    T::fails($c->post('/api/login.php', ['email' => ['a'], 'password' => ['b']]), 401, 'bad_credentials', 'arrays instead of strings');
    T::fails($c->post('/api/login.php', []), 401, 'bad_credentials', 'empty body');

    // An unknown email still pays for a password hash: the two cases take about as long.
    Env::resetRates();
    $tw = $tu = [];
    for ($i = 0; $i < 5; $i++) {
        $tw[] = $c->post('/api/login.php', ['email' => $email, 'password' => 'wrong password'])['ms'];
        $tu[] = $c->post('/api/login.php', ['email' => "ghost$i@example.com", 'password' => 'wrong password'])['ms'];
    }
    sort($tw);
    sort($tu);
    T::ok($tu[2] > 0.5 * $tw[2] && $tu[2] < 2.0 * $tw[2] + 5, sprintf('timing: wrong password %.1f ms, unknown email %.1f ms', $tw[2], $tu[2]));
    T::ok($tu[2] > 8, sprintf('an unknown email is not answered instantly (%.1f ms)', $tu[2]));

    Env::resetRates();
    $in = $c->post('/api/login.php', ['email' => strtoupper($email) . ' ', 'password' => 'correct horse 1']);
    T::passes($in, 'login (email case and spaces ignored)');
    T::eq(array_keys($in['json']), ME_KEYS, 'login returns the me body');
    T::eq($in['json']['user']['email'], $email, 'signed in');
    T::ok(preg_match('/^[0-9a-f]{64}$/', (string) $c->cookie) === 1 && $c->cookie !== $token, 'a new session token');
});

T::test('sessions slide for 30 days and then end', function () {
    [$c] = Env::signup('slide');
    $day = 86400;
    Env::clock(29 * $day);
    $r = $c->get('/api/me.php');
    T::ok($r['json']['user'] !== null, 'still signed in after 29 days');
    T::ok(isset($r['headers']['set-cookie']), 'cookie renewed');
    Env::clock(58 * $day);
    T::ok($c->get('/api/me.php')['json']['user'] !== null, 'the renewal pushed the end out: signed in on day 58');
    Env::clock(58 * $day + 31 * $day);
    T::eq($c->get('/api/me.php')['json']['user'], null, 'signed out after 31 idle days');
    Env::clock(0);
});

T::test('sessions: an account keeps its 20 most recent; signing in over and over cannot fill the table', function () {
    Env::resetRates();
    [$first, $email] = Env::signup('many');
    $id = (int) Env::userRow($email)['id'];
    // The first browser has not been used for a while.
    Env::db()->prepare('UPDATE sessions SET last_seen_at = last_seen_at - 3600 WHERE user_id = ?')->execute([$id]);
    $last = null;
    for ($i = 0; $i < 30; $i++) {
        $last = Env::client();
        T::passes($last->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), "sign-in $i");
    }
    T::eq((int) Env::val('SELECT COUNT(*) FROM sessions WHERE user_id = ?', [$id]), 20, 'no more than 20 sessions are kept');
    T::ok($last->get('/api/me.php')['json']['user'] !== null, 'the newest session works');
    T::eq($first->get('/api/me.php')['json']['user'], null, 'the session used longest ago was dropped');
    [$other] = Env::signup('bystander');
    T::ok($other->get('/api/me.php')['json']['user'] !== null, 'other accounts are not touched');
});

T::test('change password: needs the current one, signs out other sessions', function () {
    Env::resetRates();
    [$a, $email] = Env::signup('pw');
    $b = Env::client();
    T::passes($b->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'second browser signs in');
    T::fails(Env::client()->post('/api/password.php', ['current' => 'correct horse 1', 'password' => 'new password 22']), 401, 'not_signed_in', 'signed out');
    T::fails($a->post('/api/password.php', ['current' => 'not it', 'password' => 'new password 22']), 403, 'bad_credentials', 'wrong current password');
    T::fails($a->post('/api/password.php', ['current' => 'correct horse 1', 'password' => 'short']), 400, 'weak_password', 'weak new password');
    T::eq($a->post('/api/password.php', ['current' => 'correct horse 1', 'password' => 'new password 22'])['json'], ['ok' => true], 'changed');
    T::ok($a->get('/api/me.php')['json']['user'] !== null, 'this browser stays signed in');
    T::eq($b->get('/api/me.php')['json']['user'], null, 'the other browser is signed out');
    T::fails(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 401, 'bad_credentials', 'old password no longer works');
    T::passes(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'new password 22']), 'new password works');
});

T::test('delete account: needs the password, removes the user, sessions and redemptions', function () {
    Env::resetRates();
    [$c, $email] = Env::signup('gone');
    $id = (int) Env::userRow($email)['id'];
    Env::db()->exec("INSERT INTO promo_codes (code, kind, days, created_at) VALUES ('DELTEST', 'days', 5, 1)");
    T::passes($c->post('/api/redeem.php', ['code' => 'deltest']), 'redeem before deleting');
    T::fails(Env::client()->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']), 401, 'not_signed_in', 'signed out');
    T::fails($c->post('/api/account.php', ['action' => 'delete', 'password' => 'wrong']), 403, 'bad_credentials', 'wrong password');
    T::fails($c->post('/api/account.php', ['action' => 'explode', 'password' => 'correct horse 1']), 400, 'bad_request', 'unknown action');
    T::ok(Env::userRow($email) !== null, 'still there after the refusals');
    T::eq($c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1'])['json'], ['ok' => true], 'deleted');
    T::eq(Env::userRow($email), null, 'user row gone');
    T::eq((int) Env::val('SELECT COUNT(*) FROM sessions WHERE user_id = ?', [$id]), 0, 'sessions gone');
    T::eq((int) Env::val('SELECT COUNT(*) FROM redemptions WHERE user_id = ?', [$id]), 0, 'redemptions gone');
    T::eq((int) Env::val("SELECT redeemed FROM promo_codes WHERE code = 'DELTEST'"), 1, 'the redemption still counts against the code');
    T::eq($c->cookie, null, 'cookie cleared');
    T::fails(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 401, 'bad_credentials', 'cannot sign in any more');
    // A new account never reuses the id of a deleted one (Stripe objects carry the user id).
    [, $email2] = Env::signup('after');
    T::ok((int) Env::userRow($email2)['id'] > $id, 'ids are not reused');
});
