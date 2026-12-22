<?php
declare(strict_types=1);
// The data gate over HTTP: who gets what from api/data.php.

/** [signed-out, free account (trial over), premium account (in trial)] */
function tiers(): array
{
    static $t = null;
    if ($t === null) {
        Env::resetRates();
        [$free, $email] = Env::signup('datafree');
        Env::db()->prepare('UPDATE users SET trial_until = ? WHERE email = ?')->execute([time() - 3600, $email]);
        [$premium] = Env::signup('dataprem');
        $t = [Env::client(), $free, $premium];
    }
    return $t;
}

function data_src(string $name): string
{
    return (string) file_get_contents(Env::$priv . "/data/$name.json");
}

T::test('data.php: files that are the same for everyone', function () {
    [$anon, $free, $premium] = tiers();
    foreach (['meta', 'nfl', 'nba', 'mlb'] as $name) { // track has its own suite: open picks are Premium
        $src = data_src($name);
        $etags = [];
        foreach (['signed out' => $anon, 'free' => $free, 'premium' => $premium] as $who => $c) {
            $r = $c->get("/api/data.php?f=$name");
            T::ok($r['status'] === 200 && $r['body'] === $src, "$name for $who is the file, byte for byte");
            T::eq($r['headers']['content-type'][0] ?? '', 'application/json', "$name content type");
            T::eq($r['headers']['cache-control'][0] ?? '', 'private, no-cache', "$name cache-control");
            T::eq($r['headers']['vary'][0] ?? '', 'Cookie', "$name Vary: Cookie");
            T::eq($r['headers']['x-content-type-options'][0] ?? '', 'nosniff', "$name nosniff");
            T::eq((int) ($r['headers']['content-length'][0] ?? -1), strlen($src), "$name content-length");
            $etags[] = $r['headers']['etag'][0] ?? '';
        }
        T::ok(preg_match('/^"[^"]+"$/', $etags[0]) === 1 && count(array_unique($etags)) === 1, "$name has one ETag for everyone: {$etags[0]}");
    }
});

T::test('data.php: live files are filtered for free visitors and whole for Premium', function () {
    [$anon, $free, $premium] = tiers();
    foreach (['nfl-live', 'nba-live', 'mlb-live'] as $name) {
        $raw = data_src($name);
        $src = json_decode($raw, true);
        $p = $premium->get("/api/data.php?f=$name");
        T::eq($p['status'], 200, "$name premium status");
        $pj = json_decode($p['body'], true);
        T::eq($pj['access'] ?? null, ['tier' => 'premium'], "$name premium access key");
        T::eq(array_key_last($pj), 'access', "$name access is the last key");
        unset($pj['access']);
        T::ok($pj === $src, "$name premium output parses to exactly the source plus the access key");
        T::eq($p['body'], substr(rtrim($raw), 0, -1) . ',"access":{"tier":"premium"}}', "$name premium bytes are the source bytes plus the key");

        $a = $anon->get("/api/data.php?f=$name");
        $f = $free->get("/api/data.php?f=$name");
        T::eq([$a['status'], $f['status']], [200, 200], "$name free status");
        T::ok($a['body'] === $f['body'], "$name: signed-out and free accounts get the same");
        $fj = json_decode($f['body'], true);
        $freeIds = $fj['access']['freeGameIds'];
        T::eq($fj['access']['tier'], 'free', "$name free tier");
        T::eq($freeIds, oracle_sorted_like($src['slate'], oracle_free_ids($src['slate'], 1)), "$name free games follow the rule");
        $leak = array_filter($fj['lines']['lines'], static fn ($l) => isset($l['gid']) && !in_array((string) ($l['gid'] ?? ''), $freeIds, true) && $name !== 'mlb-live');
        T::eq(count($leak), 0, "$name: no sportsbook line of a non-free game");
        foreach ($fj['access']['lockedGameIds'] as $id) {
            T::ok(!str_contains($f['body'], '"gid":"' . $id . '"'), "$name: locked game $id has no line left");
        }
        T::ok($fj['slate'] === $src['slate'] && $fj['injuries'] === $src['injuries'], "$name: slate and injuries are whole for free visitors");
        T::ok(($fj['upcoming'] ?? null) === ($src['upcoming'] ?? null), "$name: the upcoming schedule is the same for free visitors as in the file");
        if (count($src['lines']['lines']) > 0 && count($freeIds) < count($src['slate'])) {
            T::ok(strlen($f['body']) < strlen($p['body']) && count($fj['lines']['lines']) < count($src['lines']['lines']), "$name: the free answer is smaller");
        }
        $tags = [$a['headers']['etag'][0] ?? '', $f['headers']['etag'][0] ?? '', $p['headers']['etag'][0] ?? ''];
        T::ok($tags[0] === $tags[1] && $tags[0] !== $tags[2] && $tags[0] !== '' && $tags[2] !== '', "$name: the ETag differs between free and premium (" . implode(' ', $tags) . ')');
        foreach ([$a, $f, $p] as $r) {
            T::eq([$r['headers']['content-type'][0] ?? '', $r['headers']['cache-control'][0] ?? '', $r['headers']['vary'][0] ?? ''], ['application/json', 'private, no-cache', 'Cookie'], "$name headers");
        }
    }
    // The hand-made slate, end to end.
    $fj = json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true);
    T::eq($fj['access'], ['tier' => 'free', 'freeGameIds' => Fixtures::FREE_1, 'lockedGameIds' => Fixtures::LOCKED_1], 'mlb fixture: free and locked games');
    T::eq($fj['lines']['lines'], array_values(array_map(static fn ($x) => $x[0], array_filter(Fixtures::bookLines(), static fn ($x) => in_array($x[1], Fixtures::FREE_1, true)))), 'mlb fixture: sportsbook lines of free games only');
    T::eq($fj['lines']['dfs'], array_values(array_map(static fn ($x) => $x[0], array_filter(Fixtures::appLines(), static fn ($x) => in_array($x[1], Fixtures::FREE_1, true)))), "mlb fixture: pick'em lines of free games only");
    T::eq($fj['upcoming'] ?? null, Fixtures::upcoming(), 'mlb fixture: free visitors get the upcoming schedule (who plays whom, no lines)');
    T::ok(array_intersect(array_column(Fixtures::upcoming(), 'id'), array_merge($fj['access']['freeGameIds'], $fj['access']['lockedGameIds'])) === [], 'mlb fixture: an upcoming game is not a free game');
    T::ok(!isset($fj['extraBoard']) && !isset($fj['lines']['altBoard']), 'mlb fixture: unknown keys are not passed to free visitors');
    $pj = json_decode($premium->get('/api/data.php?f=mlb-live')['body'], true);
    T::ok(isset($pj['extraBoard'], $pj['lines']['altBoard']) && count($pj['lines']['dfs']) === count(Fixtures::appLines()), 'mlb fixture: Premium gets everything');
});

function oracle_sorted_like(array $slate, array $ids): array
{
    return array_values(array_filter(array_map(static fn ($g) => (string) $g['id'], $slate), static fn ($id) => in_array($id, $ids, true)));
}

T::test('data.php: line history is locked for free visitors', function () {
    [$anon, $free, $premium] = tiers();
    $raw = data_src('linehist');
    $p = $premium->get('/api/data.php?f=linehist');
    T::ok($p['body'] === $raw, 'premium gets the file');
    foreach ([$anon, $free] as $c) {
        $r = $c->get('/api/data.php?f=linehist');
        $j = json_decode($r['body'], true);
        $src = json_decode($raw, true);
        T::eq(array_keys($j), array_merge(array_keys($src), ['locked']), 'same top-level keys plus locked');
        T::eq([$j['locked'], $j['games']], [true, []], 'locked, history emptied');
        T::ok(str_contains($r['body'], '"games":{}'), 'games is still an object');
        T::ok(($r['headers']['etag'][0] ?? '') !== ($p['headers']['etag'][0] ?? ''), 'different ETag from premium');
    }
});

T::test('data.php: access follows the account (trial ends, admin, promo)', function () {
    Env::resetRates();
    [$c, $email] = Env::signup('datatier');
    $tier = static fn () => json_decode($c->get('/api/data.php?f=mlb-live')['body'], true)['access']['tier'] ?? null;
    T::eq($tier(), 'premium', 'in trial');
    Env::db()->prepare('UPDATE users SET trial_until = ? WHERE email = ?')->execute([time() - 5, $email]);
    T::eq($tier(), 'free', 'trial over');
    Env::db()->prepare('UPDATE users SET comp_until = ? WHERE email = ?')->execute([time() + 500, $email]);
    T::eq($tier(), 'premium', 'comp time');
    Env::db()->prepare('UPDATE users SET comp_until = NULL, is_admin = 1 WHERE email = ?')->execute([$email]);
    T::eq($tier(), 'premium', 'admin');
    Env::db()->prepare("UPDATE users SET is_admin = 0, sub_status = 'past_due' WHERE email = ?")->execute([$email]);
    T::eq($tier(), 'premium', 'past_due subscription');
    Env::db()->prepare("UPDATE users SET sub_status = 'canceled' WHERE email = ?")->execute([$email]);
    T::eq($tier(), 'free', 'canceled subscription');
    $c->post('/api/logout.php');
    T::eq($tier(), 'free', 'signed out');
    $forged = Env::client()->request('GET', '/api/data.php?f=mlb-live', null, ['Cookie' => 'ssp_s=' . str_repeat('a', 64) . '; tier=premium; admin=1']);
    T::eq(json_decode($forged['body'], true)['access']['tier'], 'free', 'a made-up cookie is a free visitor');
});

T::test('data.php: ETag and 304', function () {
    [$anon, , $premium] = tiers();
    foreach ([[$anon, 'meta'], [$anon, 'nba-live'], [$premium, 'nba-live'], [$anon, 'linehist'], [$premium, 'track']] as [$c, $name]) {
        $r = $c->get("/api/data.php?f=$name");
        $etag = $r['headers']['etag'][0];
        $n = $c->get("/api/data.php?f=$name", ['If-None-Match' => $etag]);
        T::eq([$n['status'], $n['body'], $n['headers']['etag'][0] ?? ''], [304, '', $etag], "$name: 304 for the current ETag");
        T::eq([$n['headers']['cache-control'][0] ?? '', $n['headers']['vary'][0] ?? ''], ['private, no-cache', 'Cookie'], "$name: 304 keeps the cache headers");
        T::eq($c->get("/api/data.php?f=$name", ['If-None-Match' => 'W/' . $etag . ', "other"'])['status'], 304, "$name: weak form and lists");
        T::eq($c->get("/api/data.php?f=$name", ['If-None-Match' => '"something-else"'])['status'], 200, "$name: 200 for another ETag");
        $h = $c->request('HEAD', "/api/data.php?f=$name");
        T::eq([$h['status'], $h['body'], $h['headers']['etag'][0] ?? ''], [200, '', $etag], "$name: HEAD");
    }
    // A premium ETag presented by a free visitor does not unlock anything and is not "not modified".
    $pt = $premium->get('/api/data.php?f=nba-live')['headers']['etag'][0];
    $r = $anon->get('/api/data.php?f=nba-live', ['If-None-Match' => $pt]);
    T::eq([$r['status'], json_decode($r['body'], true)['access']['tier']], [200, 'free'], 'a free visitor with the premium ETag gets the free body');
    // The ETag changes when the file changes.
    $before = $anon->get('/api/data.php?f=meta')['headers']['etag'][0];
    $path = Env::$priv . '/data/meta.json';
    $orig = file_get_contents($path);
    file_put_contents($path, rtrim($orig) . "\n ");
    touch($path, time() + 5);
    clearstatcache();
    $after = $anon->get('/api/data.php?f=meta', ['If-None-Match' => $before]);
    T::ok($after['status'] === 200 && $after['headers']['etag'][0] !== $before, 'a changed file has a new ETag');
    file_put_contents($path, $orig);
});

T::test('data.php: only the nine names; no path can be smuggled in', function () {
    [$anon, , $premium] = tiers();
    $bad = ['', 'meta.json', 'META', 'meta ', '../data/meta', '../../private/ssp.sqlite', '..%2f..%2fprivate%2fssp.sqlite', '/etc/passwd', 'php://filter/resource=meta', 'meta%00', "meta\0.json",
        'nfl-live.json', 'ssp.sqlite', 'meta/../track', './meta', 'data/meta', 'mlb-live/', 'linehist?x', 'nhl-live', 'track,meta', str_repeat('a', 5000)];
    foreach ([$anon, $premium] as $c) {
        foreach ($bad as $f) {
            $r = $c->get('/api/data.php?f=' . rawurlencode($f));
            T::fails($r, 404, 'not_found', 'f=' . substr(T::show($f), 0, 40));
            T::ok(!str_contains($r['body'], 'SQLite') && !str_contains($r['body'], 'root:'), 'nothing leaks');
        }
        foreach (['/api/data.php', '/api/data.php?f[]=meta', '/api/data.php?f[a]=meta', '/api/data.php?file=meta', '/api/data.php?f=meta&f=..%2Fx'] as $url) {
            T::fails($c->get($url), 404, 'not_found', $url);
        }
        T::eq($c->get('/api/data.php?f=..%2Fx&f=meta')['status'], 200, 'the last f wins, and it is checked');
    }
    // Like production, the files are not reachable as static files.
    foreach (['/data/meta.json', '/data/nba-live.json', '/data/', '/data', '/data/../data/meta.json', '/data%2Fmeta.json', '/api/../data/meta.json', '//data/meta.json'] as $url) {
        $r = $anon->get($url);
        T::ok($r['status'] === 404 || ($r['status'] === 200 && str_contains($r['headers']['content-type'][0] ?? '', 'text/html')), "$url is not served from disk ({$r['status']})");
        T::ok(!str_contains($r['body'], '"leagues"'), "$url returns no data");
    }
    foreach (['/.gitignore', '/.env', '/.git/config', '/api/.htaccess', '/x.sqlite', '/ssp.sqlite-wal', '/deploy.sh', '/../server/bootstrap.php', '/..%2fserver%2fbootstrap.php', '/api/../../server/auth.php', '/index.php'] as $url) {
        T::eq($anon->get($url)['status'], 404, "$url is hidden");
    }
});

T::test('data.php: the free result is cached on disk, keyed by the file and the setting, written atomically', function () {
    [$anon] = tiers();
    $cache = Env::$priv . '/cache';
    array_map('unlink', glob("$cache/*"));
    $r1 = $anon->get('/api/data.php?f=nba-live');
    $files = glob("$cache/nba-live.free.*.json");
    T::eq(count($files), 1, 'one cache file after the first request');
    T::ok(file_get_contents($files[0]) === $r1['body'], 'it holds exactly what was served');
    T::eq(substr(sprintf('%o', fileperms($files[0])), -3), '600', 'private file');
    $mtime = filemtime($files[0]);
    $ino = fileinode($files[0]);
    sleep(1);
    $r2 = $anon->get('/api/data.php?f=nba-live');
    clearstatcache();
    T::ok($r2['body'] === $r1['body'] && filemtime($files[0]) === $mtime && fileinode($files[0]) === $ino, 'the second request reused it');
    // Proof that the cache is what is served: mark the cached copy.
    file_put_contents($files[0], str_replace('"tier":"free"', '"tier":"free","fromCache":true', $r1['body']));
    T::ok(str_contains($anon->get('/api/data.php?f=nba-live')['body'], '"fromCache":true'), 'served from the cache file');
    unlink($files[0]);

    // 16 visitors at once: one file, no leftovers.
    $handles = [];
    for ($i = 0; $i < 16; $i++) {
        $handles[] = Env::client()->handle('GET', '/api/data.php?f=nba-live', null, []);
    }
    $res = parallel($handles);
    T::eq(count(array_unique(array_map(static fn ($r) => $r['status'] . md5($r['body']), $res))), 1, 'all 16 got the same complete answer');
    T::ok($res[0]['body'] === $r1['body'], 'and it is the right one');
    T::eq([count(glob("$cache/nba-live.free.*.json")), count(glob("$cache/*.tmp"))], [1, 0], 'one cache file, no temporary files left');

    // A different free-games setting is a different cache entry and a different ETag.
    $etag1 = $r1['headers']['etag'][0];
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 2]), 'two free games');
    $r3 = $anon->get('/api/data.php?f=mlb-live', ['If-None-Match' => $anon->get('/api/data.php?f=mlb-live')['headers']['etag'][0]]);
    $j = json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true);
    T::eq($j['access'], ['tier' => 'free', 'freeGameIds' => Fixtures::FREE_2, 'lockedGameIds' => Fixtures::LOCKED_2], 'the setting takes effect at once');
    T::ok($anon->get('/api/data.php?f=nba-live')['headers']['etag'][0] !== $etag1, 'new ETag for the new setting');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 0]), 'no free games');
    $j = json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true);
    T::eq([count($j['lines']['lines']), count($j['lines']['dfs']), $j['access']['freeGameIds']], [0, 0, []], 'with 0 free games no line is left');
    T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 1]), 'back to one');
    T::eq(json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true)['access']['freeGameIds'], Fixtures::FREE_1, 'one free game again');
    T::ok(count(glob("$cache/mlb-live.free.*.json")) === 1, 'older cache entries of a file are removed');

    // A new data file replaces the cache entry.
    $path = Env::$priv . '/data/mlb-live.json';
    $orig = file_get_contents($path);
    $doc = json_decode($orig, true);
    $doc['generatedAt'] = '2026-07-10T12:30:00.000Z';
    file_put_contents("$path.new", json_encode($doc, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    rename("$path.new", $path);
    touch($path, time() + 10);
    clearstatcache();
    T::eq(json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true)['generatedAt'], '2026-07-10T12:30:00.000Z', 'new data is served, not the old cache');
    file_put_contents($path, $orig);
    touch($path, time() + 20);
});

T::test('data.php: missing and broken files', function () {
    [$anon, , $premium] = tiers();
    $path = Env::$priv . '/data/mlb-live.json';
    $orig = file_get_contents($path);
    // Missing in the private directory: the development copy in site/data is used when there is one, else 404.
    rename($path, "$path.away");
    $r = $anon->get('/api/data.php?f=mlb-live');
    if (is_file(Env::$root . '/site/data/mlb-live.json')) {
        T::ok($r['status'] === 200 && json_decode($r['body'], true)['access']['tier'] === 'free', 'falls back to site/data (and still filters)');
    } else {
        T::fails($r, 404, 'not_found', 'no file anywhere');
    }
    rename("$path.away", $path);
    // Not JSON: free visitors get a plain 500, never the raw file.
    file_put_contents($path, '{"league":"mlb","slate":[{"id":"1"}],"lines":{"lines":[{"gid":"SECRET-LINE"');
    touch($path, time() + 30);
    clearstatcache();
    $r = $anon->get('/api/data.php?f=mlb-live');
    T::fails($r, 500, 'server_error', 'a broken file for a free visitor');
    T::ok(!str_contains($r['body'], 'SECRET-LINE') && !str_contains($r['body'], '/') && !isset($r['headers']['etag']), 'nothing of the file, no path, no ETag in the error');
    T::ok(str_contains((string) file_get_contents(Env::$priv . '/php-error.log'), 'mlb-live'), 'the reason is in the private log');
    file_put_contents($path, $orig);
    touch($path, time() + 40);
    clearstatcache();
    T::eq($anon->get('/api/data.php?f=mlb-live')['status'], 200, 'fine again once the file is whole');
});
