<?php
declare(strict_types=1);
// One free trial per person and one use of a promo code per person, also after the account is
// deleted and made again, or written with a +tag or another Gmail spelling. What is remembered
// is a keyed hash of the address (tables trial_marks and promo_marks), never the address.

/** Register one address. Returns [client, response]. The shared test address never runs into the per-address limits. */
function register_as(string $email, string $password = 'correct horse 1'): array
{
    Env::db()->exec("DELETE FROM rate_events WHERE bucket IN ('register_ip', 'trial_ip')");
    $c = Env::client();
    return [$c, $c->post('/api/register.php', ['email' => $email, 'password' => $password])];
}

function delete_account(Client $c): array
{
    return $c->post('/api/account.php', ['action' => 'delete', 'password' => 'correct horse 1']);
}

function got_trial(array $r): array
{
    return [$r['status'], $r['json']['trialStarted'] ?? null, $r['json']['access']['tier'] ?? null, $r['json']['access']['reason'] ?? null];
}

T::test('email marks: +tags are dropped everywhere; dots and googlemail.com only matter at Gmail', function () {
    $same = [
        ['joe@example.com', 'joe+1@example.com', 'JOE+news@Example.COM', ' joe+a+b@example.com '],
        ['sspfixture@gmail.com', 's.s.p.fixture@gmail.com', 'sspfixture@googlemail.com', 'S.SPfixture+shop@GoogleMail.com', 'sspfix.ture+1@gmail.com'],
        ['a.b@example.com', 'a.b+x@example.com'],
    ];
    $forms = [];
    foreach ($same as $group) {
        $marks = array_unique(array_map('ssp_mark_address', $group));
        T::eq(count($marks), 1, implode(', ', array_map('trim', $group)) . ' are one person: ' . implode(' / ', $marks));
        $forms[] = reset($marks);
    }
    T::eq($forms, ['joe@example.com', 'sspfixture@gmail.com', 'a.b@example.com'], 'the form that is hashed');
    T::eq(count(array_unique(array_map('ssp_mark_address', ['ab@example.com', 'a.b@example.com', 'joe@example.com', 'joe@gmail.com.example', 'joe@example.org', 'joey@example.com']))), 6, 'different people stay different');
    T::eq([ssp_mark_address('+tag@example.com'), ssp_mark_address('...@gmail.com')], ['+tag@example.com', '...@gmail.com'], 'a name that would become empty is left as it is');
    $m = ssp_email_mark('joe@example.com');
    T::ok(preg_match('/^[0-9a-f]{64}$/', $m) === 1 && $m === ssp_email_mark('JOE+x@example.com') && $m !== ssp_email_mark('joe@example.org'), 'the mark is a 64-hex HMAC, equal for the same person');
    T::ok($m !== hash('sha256', 'joe@example.com') && $m !== hash_hmac('sha256', 'joe@example.com', ''), 'and not a plain hash anybody could compute');
});

T::test('trial: a deleted account that registers again gets the account but no second trial', function () {
    Env::resetRates();
    $email = 'again-' . bin2hex(random_bytes(4)) . '@example.com';
    $marks = static fn (): int => (int) Env::val('SELECT COUNT(*) FROM trial_marks');
    $before = $marks();
    [$c, $r] = register_as($email);
    T::eq(got_trial($r), [200, true, 'premium', 'trial'], 'the first registration starts the trial');
    T::eq($marks(), $before + 1, 'and leaves one mark');
    T::passes(delete_account($c), 'delete the account');
    T::eq([Env::userRow($email), $marks()], [null, $before + 1], 'the account is gone, the mark stays');

    [$c2, $r] = register_as($email);
    T::eq(got_trial($r), [200, false, 'free', 'none'], 'registering again works, without a trial');
    T::eq([$r['json']['access']['trialUsed'], $r['json']['access']['trialEndsAt'], $r['json']['user']['email']], [false, null, $email], 'the new account has no trial dates');
    $row = Env::userRow($email);
    T::eq([$row['trial_started_at'], $row['trial_until']], [null, null], 'nothing in the database either');
    T::eq((int) Env::val("SELECT COUNT(*) FROM rate_events WHERE bucket = 'trial_ip'"), 0, 'and it did not use up one of the connection\'s three trial starts');
    T::eq(json_decode($c2->get('/api/data.php?f=mlb-live')['body'], true)['access']['tier'], 'free', 'the data gate treats it as a free account');
    T::passes(Env::client()->post('/api/login.php', ['email' => $email, 'password' => 'correct horse 1']), 'the account itself works normally');

    // Again and again: still no trial.
    T::passes(delete_account($c2), 'delete it once more');
    [, $r] = register_as($email);
    T::eq(got_trial($r), [200, false, 'free', 'none'], 'third registration: still no trial');
    T::eq($marks(), $before + 1, 'still one mark');
});

T::test('trial: +tag aliases and Gmail spellings of one address share one trial', function () {
    Env::resetRates();
    $n = bin2hex(random_bytes(4));
    [, $r] = register_as("alias$n@example.com");
    T::eq(got_trial($r), [200, true, 'premium', 'trial'], 'the plain address gets the trial');
    foreach (["alias$n+1@example.com", "ALIAS$n+Two@Example.com", "alias$n+a+b@example.com"] as $alias) {
        [, $r] = register_as($alias);
        T::eq(got_trial($r), [200, false, 'free', 'none'], "$alias is a separate account without a trial");
    }
    T::eq((int) Env::val('SELECT COUNT(*) FROM users WHERE email LIKE ?', ["alias$n%"]), 4, 'all four accounts exist: registration itself is never blocked');

    // The alias first, then the plain address.
    [, $r] = register_as("tagfirst$n+promo@example.com");
    T::eq(got_trial($r)[1], true, 'an alias that comes first gets the trial');
    [, $r] = register_as("tagfirst$n@example.com");
    T::eq(got_trial($r), [200, false, 'free', 'none'], 'the plain address afterwards does not');

    // Dots are part of the name everywhere but Gmail.
    [, $r1] = register_as("d.o.t$n@example.com");
    [, $r2] = register_as("dot$n@example.com");
    T::eq([got_trial($r1)[1], got_trial($r2)[1]], [true, true], 'd.o.t@example.com and dot@example.com are two people');
    [, $r] = register_as("s.s.p.fix$n@gmail.com");
    T::eq(got_trial($r)[1], true, 'a Gmail address gets the trial');
    foreach (["sspfix$n@gmail.com", "ssp.fix$n@googlemail.com", "s.spfix$n+x@gmail.com"] as $alias) {
        [, $r] = register_as($alias);
        T::eq(got_trial($r), [200, false, 'free', 'none'], "$alias is the same Gmail box: no trial");
    }
    [, $r] = register_as("sspfix$n@example.net");
    T::eq(got_trial($r)[1], true, 'the same name at another provider is somebody else');
});

T::test('trial marks: only keyed hashes are stored; no mark without a trial', function () {
    Env::resetRates();
    $cols = array_column(Env::sql("PRAGMA table_info('trial_marks')"), 'name');
    T::eq($cols, ['mark'], 'trial_marks has one column');
    T::eq(array_column(Env::sql("PRAGMA table_info('promo_marks')"), 'name'), ['code_id', 'mark'], 'promo_marks has the code and the mark');
    $secret = (string) Env::val("SELECT value FROM settings WHERE key = 'mark_secret'");
    T::ok(preg_match('/^[0-9a-f]{64}$/', $secret) === 1, 'a 32-byte secret was generated and stored');
    $email = 'Hash.Me-' . bin2hex(random_bytes(4)) . '+tag@Example.com';
    [$c, $r] = register_as($email);
    T::eq(got_trial($r)[1], true, 'trial started');
    $plain = strtolower(str_replace('+tag', '', $email));
    T::eq((int) Env::val('SELECT COUNT(*) FROM trial_marks WHERE mark = ?', [hash_hmac('sha256', $plain, $secret)]), 1, 'the mark is HMAC-SHA256(secret, address without the tag)');
    T::eq((int) Env::val("SELECT COUNT(*) FROM trial_marks WHERE mark NOT GLOB '" . str_repeat('[0-9a-f]', 64) . "'"), 0, 'every stored mark is 64 hex characters, nothing else');
    T::eq((int) Env::val('SELECT COUNT(*) FROM trial_marks WHERE mark IN (?, ?, ?)', [hash('sha256', $plain), hash('sha256', strtolower($email)), $plain]), 0, 'not a plain hash, not the address');
    $again = (string) Env::val("SELECT value FROM settings WHERE key = 'mark_secret'");
    T::eq($again, $secret, 'the secret is made once and kept');
    foreach ([$c->get('/api/me.php'), Env::admin()->get('/api/admin.php?action=overview'), Env::admin()->get('/api/admin.php?action=users'), Env::admin()->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7])] as $res) {
        T::ok(!str_contains($res['body'], $secret) && !str_contains($res['body'], 'mark_secret'), 'no endpoint returns the secret');
    }

    // The per-connection cap gave no trial: no mark, so that address can still have its one trial later.
    $capped = 'capped-' . bin2hex(random_bytes(4)) . '@example.com';
    $before = (int) Env::val('SELECT COUNT(*) FROM trial_marks');
    Env::db()->exec("DELETE FROM rate_events WHERE bucket IN ('register_ip', 'trial_ip')");
    for ($i = 0; $i < 3; $i++) {
        Env::client()->post('/api/register.php', ['email' => Env::email('filler'), 'password' => 'correct horse 1']);
    }
    $c4 = Env::client();
    $r = $c4->post('/api/register.php', ['email' => $capped, 'password' => 'correct horse 1']);
    T::eq(got_trial($r), [200, false, 'free', 'none'], 'the 4th account from one connection gets no trial');
    T::eq((int) Env::val('SELECT COUNT(*) FROM trial_marks'), $before + 3, 'and no mark was written for it');
    T::passes(delete_account($c4), 'delete it');
    [, $r] = register_as($capped);
    T::eq(got_trial($r)[1], true, 'registered again from a connection with room, it gets its trial');

    // Trials switched off: no trial, no mark.
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 0]), 'trial days 0');
    $before = (int) Env::val('SELECT COUNT(*) FROM trial_marks');
    [, $r] = register_as('notrial-' . bin2hex(random_bytes(4)) . '@example.com');
    T::eq([got_trial($r), (int) Env::val('SELECT COUNT(*) FROM trial_marks')], [[200, false, 'free', 'none'], $before], 'no trial and no mark while trials are off');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'trialDays' => 7]), 'trial days back to 7');
});

T::test('promo: a code used once cannot be used again through a re-made account or an alias', function () {
    Env::resetRates();
    $n = bin2hex(random_bytes(4));
    $days = mkcode(['code' => "MARK-DAYS-$n", 'kind' => 'days', 'days' => 30]);
    $life = mkcode(['code' => "MARK-LIFE-$n", 'kind' => 'lifetime']);
    $used = static fn (array $code): int => (int) Env::val('SELECT redeemed FROM promo_codes WHERE id = ?', [$code['id']]);
    $email = "redeemer$n@example.com";

    [$c] = register_as($email);
    T::passes($c->post('/api/redeem.php', ['code' => "MARK-DAYS-$n"]), 'first redemption of the days code');
    T::passes($c->post('/api/redeem.php', ['code' => "MARK-LIFE-$n"]), 'first redemption of the lifetime code');
    T::eq([$used($days), $used($life)], [1, 1], 'each counted once');
    T::passes(delete_account($c), 'delete the account');
    T::eq((int) Env::val('SELECT COUNT(*) FROM redemptions WHERE code_id IN (?, ?)', [$days['id'], $life['id']]), 0, 'the account\'s redemption rows went with it');
    T::eq((int) Env::val('SELECT COUNT(*) FROM promo_marks WHERE code_id IN (?, ?)', [$days['id'], $life['id']]), 2, 'the marks did not');

    [$c2] = register_as($email);
    Env::db()->prepare('UPDATE users SET trial_until = NULL WHERE email = ?')->execute([$email]);
    foreach (["MARK-DAYS-$n", "MARK-LIFE-$n"] as $code) {
        T::fails($c2->post('/api/redeem.php', ['code' => $code]), 409, 'already_redeemed', "the re-made account cannot use $code again");
    }
    $a = $c2->get('/api/me.php')['json']['access'];
    T::eq([$a['tier'], $a['compUntil'], $a['lifetime']], ['free', null, false], 'it got neither the days nor the lifetime back');
    T::eq([$used($days), $used($life)], [1, 1], 'the counters did not move');

    [$alias] = register_as("redeemer$n+second@example.com");
    T::fails($alias->post('/api/redeem.php', ['code' => "mark-days-$n"]), 409, 'already_redeemed', 'a +tag alias of the same address cannot use it either');
    [$other] = register_as("somebody-else$n@example.com");
    T::passes($other->post('/api/redeem.php', ['code' => "MARK-DAYS-$n"]), 'another person can');
    T::fails($other->post('/api/redeem.php', ['code' => "MARK-DAYS-$n"]), 409, 'already_redeemed', 'but only once (the per-account rule still holds)');
    T::eq($used($days), 2, 'two people, two redemptions');
    T::fails($c2->post('/api/redeem.php', ['code' => "NO-SUCH-$n"]), 404, 'bad_code', 'an unknown code is still just an unknown code');

    // Two accounts of one person at the same moment: one redemption.
    $race = mkcode(['code' => "MARK-RACE-$n", 'kind' => 'days', 'days' => 7]);
    [$p1] = register_as("racer$n@example.com");
    [$p2] = register_as("racer$n+b@example.com");
    [$p3] = register_as("racer$n+c@example.com");
    Env::resetRates();
    $handles = [];
    foreach ([$p1, $p2, $p3, $p1, $p2, $p3] as $p) {
        $handles[] = $p->handle('POST', '/api/redeem.php', ['code' => "MARK-RACE-$n"], ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }
    $codes = array_count_values(array_map(static fn ($r) => $r['status'] . ' ' . ($r['json']['error']['code'] ?? 'ok'), parallel($handles)));
    T::eq([$codes['200 ok'] ?? 0, $codes['409 already_redeemed'] ?? 0, $used($race)], [1, 5, 1], 'six parallel requests from three accounts of one person: one redemption');

    // Deleting a code forgets its marks; a new code with the same name is a new code.
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'code_delete', 'id' => $days['id']]), 'the admin deletes the code');
    T::eq((int) Env::val('SELECT COUNT(*) FROM promo_marks WHERE code_id = ?', [$days['id']]), 0, 'its marks are gone');
    mkcode(['code' => "MARK-DAYS-$n", 'kind' => 'days', 'days' => 3]);
    T::passes($c2->post('/api/redeem.php', ['code' => "MARK-DAYS-$n"]), 'a new code that happens to have the same name can be used');
    T::eq((int) Env::val("SELECT COUNT(*) FROM promo_marks WHERE mark NOT GLOB '" . str_repeat('[0-9a-f]', 64) . "'"), 0, 'promo marks are 64 hex characters, nothing else');
});

T::test('upgrade from the first schema: existing trials and redemptions get their marks', function () {
    $dir = Env::$tmp . '/upgrade';
    mkdir($dir, 0700);
    $run = static function (string $code) use ($dir): string {
        $cmd = 'SSP_PRIVATE_DIR=' . escapeshellarg($dir) . ' ' . escapeshellarg(PHP_BINARY) . ' -r ' . escapeshellarg('require ' . var_export(Env::$root . '/server/bootstrap.php', true) . '; ' . $code) . ' 2>&1';
        return trim((string) shell_exec($cmd));
    };
    T::eq($run('ssp_db(); echo ssp_db()->query("PRAGMA user_version")->fetchColumn();'), '2', 'a new database is made at version 2');
    // Turn it back into what version 1 looked like, with an account that had a trial and used a code.
    $db = new PDO("sqlite:$dir/ssp.sqlite", null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $db->exec('DROP TABLE trial_marks');
    $db->exec('DROP TABLE promo_marks');
    $db->exec("DELETE FROM settings WHERE key = 'mark_secret'");
    $db->exec("UPDATE settings SET value = '1' WHERE key = 'schema_version'");
    $db->exec("INSERT INTO users (email, pass_hash, created_at, trial_started_at, trial_until) VALUES ('ssp.old.fixture+x@gmail.com', 'x', 1, 1, 2), ('never.trial@example.com', 'x', 1, NULL, NULL)");
    $db->exec("INSERT INTO promo_codes (code, kind, days, created_at) VALUES ('OLD-CODE', 'days', 5, 1)");
    $db->exec('INSERT INTO redemptions (code_id, user_id, redeemed_at) VALUES (1, 2, 1)');
    $db->exec('PRAGMA user_version = 1');
    $db = null;

    $out = json_decode($run('$d = ssp_db(); echo json_encode([
        (int) $d->query("PRAGMA user_version")->fetchColumn(),
        ssp_setting("schema_version"),
        (int) $d->query("SELECT COUNT(*) FROM trial_marks")->fetchColumn(),
        (int) ssp_val("SELECT COUNT(*) FROM trial_marks WHERE mark = ?", [ssp_email_mark("sspoldfixture@googlemail.com")]),
        (int) ssp_val("SELECT COUNT(*) FROM trial_marks WHERE mark = ?", [ssp_email_mark("never.trial@example.com")]),
        (int) ssp_val("SELECT COUNT(*) FROM promo_marks WHERE code_id = 1 AND mark = ?", [ssp_email_mark("never.trial+again@example.com")]),
        (int) $d->query("SELECT COUNT(*) FROM promo_marks")->fetchColumn(),
        (int) $d->query("SELECT COUNT(*) FROM users")->fetchColumn(),
        strlen((string) ssp_setting("mark_secret")),
    ]);'), true);
    T::eq($out, [2, '2', 1, 1, 0, 1, 1, 2, 64], 'version 2; the old trial is marked (under its Gmail form), the account without a trial is not; the old redemption is marked; accounts are kept');
    T::eq($run('ssp_db(); echo ssp_db()->query("PRAGMA user_version")->fetchColumn(), " ", ssp_db()->query("SELECT COUNT(*) FROM trial_marks")->fetchColumn();'), '2 1', 'opening it again changes nothing');
    exec('rm -rf ' . escapeshellarg($dir));
});
