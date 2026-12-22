<?php
declare(strict_types=1);
// deploy/fetch-data.sh, run inside a throwaway copy of the repository layout with stand-ins
// for git and curl (nothing is downloaded and the working tree's data is never touched),
// then the claim tool and a last look at the server's error log.

/** A scratch "repository": deploy/fetch-data.sh, site/, and a bin/ whose git and curl are stand-ins. */
function fd_sandbox(string $tag): array
{
    $root = Env::$tmp . "/fetch-$tag-" . bin2hex(random_bytes(3));
    mkdir("$root/repo/deploy", 0755, true);
    mkdir("$root/repo/site", 0755, true);
    mkdir("$root/bin", 0755, true);
    copy(Env::$root . '/deploy/fetch-data.sh', "$root/repo/deploy/fetch-data.sh");
    file_put_contents("$root/bin/git", "#!/bin/sh\necho \"git \$*\" >> \"\$FD_LOG\"\n[ -n \"\$FD_SHA\" ] || exit 1\nprintf '%s\\trefs/heads/live\\n' \"\$FD_SHA\"\n");
    file_put_contents("$root/bin/curl", "#!/bin/sh\necho \"curl \$*\" >> \"\$FD_LOG\"\n[ -n \"\$FD_TGZ\" ] || exit 22\nout=\nwhile [ \$# -gt 0 ]; do if [ \"\$1\" = \"-o\" ]; then out=\"\$2\"; fi; shift; done\ncp \"\$FD_TGZ\" \"\$out\"\n");
    chmod("$root/bin/git", 0755);
    chmod("$root/bin/curl", 0755);
    return [$root, "$root/repo"];
}

/** A tarball shaped like GitHub's: one top folder holding data/*.json. */
function fd_tarball(string $root, string $name, array $files): string
{
    $dir = "$root/pack-$name/speedytech-$name/data";
    mkdir($dir, 0755, true);
    foreach ($files as $f => $content) {
        file_put_contents("$dir/$f", $content);
    }
    $tgz = "$root/$name.tgz";
    exec('tar -czf ' . escapeshellarg($tgz) . ' -C ' . escapeshellarg("$root/pack-$name") . ' ' . escapeshellarg("speedytech-$name"), $o, $code);
    if ($code !== 0) {
        throw new RuntimeException('tar failed');
    }
    return $tgz;
}

function fd_run(string $root, string $repo, array $env): array
{
    $log = "$root/calls.log";
    $vars = ['PATH' => "$root/bin:" . getenv('PATH'), 'FD_LOG' => $log, 'HOME' => $root, 'TMPDIR' => $root] + $env + ['FD_SHA' => '', 'FD_TGZ' => ''];
    $before = is_file($log) ? (string) file_get_contents($log) : '';
    // umask 022 like a normal shell or cron (this test process itself runs with 077).
    $p = proc_open(['bash', '-c', 'umask 022; exec bash "$0"', "$repo/deploy/fetch-data.sh"], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $root, $vars);
    $out = stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]);
    $code = proc_close($p);
    $calls = substr(is_file($log) ? (string) file_get_contents($log) : '', strlen($before));
    return [$code, trim($out), $calls];
}

function fd_set(string $v): array
{
    return [
        'meta.json' => json_encode(['leagues' => ['nfl', 'nba', 'mlb'], 'v' => $v]),
        'nba-live.json' => json_encode(['league' => 'nba', 'v' => $v, 'slate' => [], 'lines' => ['lines' => []]]),
        'track.json' => json_encode(['v' => $v]),
    ];
}

T::test('fetch-data.sh: files go to private/data, the public copy is removed, stale cache is cleared', function () {
    [$root, $repo] = fd_sandbox('default');
    mkdir("$repo/site/data");
    file_put_contents("$repo/site/data/meta.json", '{"leagues":[],"v":"public-old"}');
    file_put_contents("$repo/site/data/nba-live.json", '{"v":"public-old"}');
    file_put_contents("$repo/site/index.html", '<!doctype html>');
    $sha1 = str_repeat('a', 40);
    $tgz1 = fd_tarball($root, 'one', fd_set('one'));

    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => $sha1, 'FD_TGZ' => $tgz1]);
    T::eq($code, 0, "first run: $out");
    T::ok(str_contains($out, "data updated to $sha1"), 'reports the update');
    T::eq(json_decode((string) @file_get_contents("$repo/private/data/meta.json"), true)['v'] ?? null, 'one', 'files are in private/data');
    $names = array_map('basename', glob("$repo/private/data/*.json"));
    sort($names);
    T::eq($names, ['meta.json', 'nba-live.json', 'track.json'], 'the whole set');
    T::eq(substr(sprintf('%o', fileperms("$repo/private")), -3), '700', 'private/ was created for this user only');
    T::ok(!file_exists("$repo/site/data"), 'the public copy in site/data is gone');
    T::ok(is_file("$repo/site/index.html"), 'nothing else in site/ was touched');
    T::eq(trim((string) file_get_contents("$repo/.live-sha")), $sha1, '.live-sha written');
    T::ok(!file_exists("$repo/private/data.next") && !file_exists("$repo/private/data.prev"), 'no work folders left');
    T::ok(str_contains($calls, "git ls-remote https://github.com/") && str_contains($calls, "refs/heads/live") && str_contains($calls, "/tar.gz/$sha1"), 'asked git for the branch and curl for that commit');

    // Nothing new: one small check, no download.
    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => $sha1, 'FD_TGZ' => $tgz1]);
    T::eq([$code, $out], [0, 'data already current'], 'second run');
    T::ok(!str_contains($calls, 'curl'), 'nothing was downloaded');

    // A new version replaces the set as a whole, and filtered copies of the old files go away.
    mkdir("$repo/private/cache", 0700);
    file_put_contents("$repo/private/cache/nba-live.free.0123456789abcdef.json", '{"old":true}');
    file_put_contents("$repo/private/cache/nba-live.free.x.json.abc.tmp", 'half');
    file_put_contents("$repo/private/cache/nba-live.lock", '');
    touch("$repo/private/cache/nba-live.free.0123456789abcdef.json", time() - 60);
    touch("$repo/private/cache/nba-live.free.x.json.abc.tmp", time() - 60);
    file_put_contents("$repo/private/data/gone-next-time.json", '{}');
    $sha2 = str_repeat('b', 40);
    $set2 = fd_set('two');
    unset($set2['track.json']);
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha2, 'FD_TGZ' => fd_tarball($root, 'two', $set2)]);
    T::eq($code, 0, "third run: $out");
    $names = array_map('basename', glob("$repo/private/data/*.json"));
    sort($names);
    T::eq([$names, json_decode((string) file_get_contents("$repo/private/data/meta.json"), true)['v']], [['meta.json', 'nba-live.json'], 'two'], 'exactly the new set, no leftovers of the old one');
    T::eq(array_map('basename', glob("$repo/private/cache/*")), ['nba-live.lock'], 'stale cache files were deleted');

    // Same version, but the files are not there any more: fetch again instead of saying "current".
    unlink("$repo/private/data/meta.json");
    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => $sha2, 'FD_TGZ' => fd_tarball($root, 'two-again', fd_set('two'))]);
    T::ok($code === 0 && str_contains($out, 'data updated') && str_contains($calls, 'curl'), "missing meta.json is not \"current\": $out");
    T::ok(is_file("$repo/private/data/meta.json"), 'meta.json is back');
});

T::test('fetch-data.sh: a bad or missing download never replaces good data', function () {
    [$root, $repo] = fd_sandbox('bad');
    $good = fd_tarball($root, 'good', fd_set('good'));
    [$code] = fd_run($root, $repo, ['FD_SHA' => str_repeat('1', 40), 'FD_TGZ' => $good]);
    T::eq($code, 0, 'good data in place');
    $state = static fn () => [json_decode((string) file_get_contents("$repo/private/data/meta.json"), true)['v'], trim((string) file_get_contents("$repo/.live-sha")), count(glob("$repo/private/data/*.json"))];
    $want = ['good', str_repeat('1', 40), 3];
    $sha = str_repeat('2', 40);

    $noMeta = fd_set('x');
    unset($noMeta['meta.json']);
    $cases = [
        'no meta.json' => $noMeta,
        'empty meta.json' => ['meta.json' => ''] + fd_set('x'),
        'meta.json without leagues' => ['meta.json' => '{"v":"x"}'] + fd_set('x'),
        'a data file cut off halfway' => ['nba-live.json' => '{"league":"nba","slate":[{"id"'] + fd_set('x'),
        'meta.json that only looks right' => ['meta.json' => '{"leagues": [1, 2'] + fd_set('x'),
    ];
    foreach ($cases as $what => $files) {
        [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 'c' . md5($what), $files)]);
        T::ok($code === 0 && str_contains($out, 'keeping what is here'), "$what: $out");
        T::eq($state(), $want, "$what: data untouched");
    }
    file_put_contents("$root/not-a-tarball.tgz", 'this is not gzip');
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => "$root/not-a-tarball.tgz"]);
    T::ok($code !== 0, 'a broken archive ends with an error');
    T::eq($state(), $want, 'broken archive: data untouched');
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => '']);
    T::ok($code !== 0, 'a failed download ends with an error');
    T::eq($state(), $want, 'failed download: data untouched');
    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => '', 'FD_TGZ' => $good]);
    T::ok($code === 0 && str_contains($out, 'keeping what is here') && !str_contains($calls, 'curl'), "GitHub unreachable: $out");
    T::eq($state(), $want, 'unreachable: data untouched');
    T::ok(!file_exists("$repo/private/data.next") && !file_exists("$repo/private/data.prev"), 'no work folders left behind');
});

T::test('fetch-data.sh: SSP_DATA_DIR=site/data keeps the plain static site working; other targets', function () {
    [$root, $repo] = fd_sandbox('static');
    mkdir("$repo/site/data");
    file_put_contents("$repo/site/data/meta.json", '{"leagues":[],"v":"old"}');
    $sha = str_repeat('c', 40);
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 's', fd_set('static')), 'SSP_DATA_DIR' => 'site/data']);
    T::eq($code, 0, "static run: $out");
    T::eq(json_decode((string) file_get_contents("$repo/site/data/meta.json"), true)['v'], 'static', 'site/data holds the new files');
    T::ok(!file_exists("$repo/private"), 'no private folder is made for a static site');
    T::ok(!file_exists("$repo/site/data.next") && !file_exists("$repo/site/data.prev"), 'no work folders left');
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => '', 'SSP_DATA_DIR' => 'site/data/']);
    T::eq([$code, $out], [0, 'data already current'], 'second static run (trailing slash)');
    T::ok(is_file("$repo/site/data/meta.json"), 'site/data is still there');

    // Switching the same checkout to the private folder: the same version must be fetched for the new place.
    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 's2', fd_set('moved'))]);
    T::ok($code === 0 && str_contains($calls, 'curl'), "switch to private/data downloads again: $out");
    T::ok(is_file("$repo/private/data/meta.json") && !file_exists("$repo/site/data"), 'private/data filled, site/data removed');

    // An absolute folder somewhere else, with SSP_PRIVATE_DIR, and the opt-out for development machines.
    [$root2, $repo2] = fd_sandbox('abs');
    mkdir("$repo2/site/data");
    file_put_contents("$repo2/site/data/meta.json", '{"leagues":[],"v":"dev"}');
    [$code, $out] = fd_run($root2, $repo2, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root2, 'a', fd_set('abs')), 'SSP_PRIVATE_DIR' => "$root2/elsewhere/priv", 'SSP_KEEP_SITE_DATA' => '1']);
    T::eq($code, 0, "absolute private dir: $out");
    T::ok(is_file("$root2/elsewhere/priv/data/meta.json") && !file_exists("$repo2/private"), 'files are under SSP_PRIVATE_DIR');
    T::ok(is_file("$repo2/site/data/meta.json"), 'SSP_KEEP_SITE_DATA=1 keeps site/data');
    [$code, $out] = fd_run($root2, $repo2, ['FD_SHA' => $sha, 'FD_TGZ' => '', 'SSP_PRIVATE_DIR' => "$root2/elsewhere/priv"]);
    T::ok($code === 0 && str_contains($out, 'data already current') && !file_exists("$repo2/site/data"), "without the opt-out the public copy goes on the next run: $out");
    // A symlink from site/data to the private folder is the same folder: never deleted.
    [$root3, $repo3] = fd_sandbox('link');
    mkdir("$repo3/private/data", 0700, true);
    symlink("$repo3/private/data", "$repo3/site/data");
    [$code, $out] = fd_run($root3, $repo3, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root3, 'l', fd_set('link'))]);
    T::ok($code === 0 && is_file("$repo3/private/data/meta.json") && is_link("$repo3/site/data"), "a site/data symlink to the target is left alone: $out");
});

T::test('fetch-data.sh: refuses a target folder that holds anything but data files (a mistyped SSP_DATA_DIR wipes nothing)', function () {
    $sha = str_repeat('d', 40);
    // The site folder itself.
    [$root, $repo] = fd_sandbox('wipe');
    file_put_contents("$repo/site/index.html", '<html>');
    [$code, $out, $calls] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 'w', fd_set('w')), 'SSP_DATA_DIR' => 'site']);
    T::ok($code !== 0 && str_contains($out, 'refusing'), "SSP_DATA_DIR=site is refused: $out");
    T::ok(is_file("$repo/site/index.html"), 'the site is still there');
    T::ok(!str_contains($calls, 'curl'), 'nothing was downloaded');
    // Some other folder with files in it (an absolute path, a sub-folder, a stray file next to the data).
    mkdir("$root/precious/sub", 0755, true);
    file_put_contents("$root/precious/thesis.txt", 'keep');
    file_put_contents("$root/precious/meta.json", '{"leagues":[]}');
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 'w2', fd_set('w2')), 'SSP_DATA_DIR' => "$root/precious"]);
    T::ok($code !== 0 && str_contains($out, 'refusing'), "a folder with other files is refused: $out");
    T::ok(is_file("$root/precious/thesis.txt") && is_dir("$root/precious/sub") && file_get_contents("$root/precious/meta.json") === '{"leagues":[]}', 'its files are untouched');
    T::ok(!file_exists("$root/precious.next") && !file_exists("$root/precious.prev"), 'no work folders were made beside it');
    // An empty folder, and one holding only data files, are fine.
    mkdir("$root/empty");
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => $sha, 'FD_TGZ' => fd_tarball($root, 'w3', fd_set('w3')), 'SSP_DATA_DIR' => "$root/empty", 'SSP_KEEP_SITE_DATA' => '1']);
    T::ok($code === 0 && is_file("$root/empty/meta.json"), "an empty folder is filled: $out");
    [$code, $out] = fd_run($root, $repo, ['FD_SHA' => str_repeat('e', 40), 'FD_TGZ' => fd_tarball($root, 'w4', fd_set('w4')), 'SSP_DATA_DIR' => "$root/empty", 'SSP_KEEP_SITE_DATA' => '1']);
    T::ok($code === 0 && json_decode((string) file_get_contents("$root/empty/meta.json"), true)['v'] === 'w4', "a folder of data files is replaced as before: $out");
});

T::test('the working tree\'s own data was not touched by these tests', function () {
    foreach (['site/data.next', 'site/data.prev', 'private/data.next'] as $p) {
        T::ok(!file_exists(Env::$root . "/$p"), "$p does not exist");
    }
    T::ok(Env::$siteDataBefore === (is_dir(Env::$root . '/site/data') ? count(glob(Env::$root . '/site/data/*.json')) : -1), 'site/data has the same files as when the run started');
});

T::test('the server log holds no PHP warning, notice or uncaught error from the whole run', function () {
    $log = Env::$priv . '/php-error.log';
    $text = is_file($log) ? (string) file_get_contents($log) : '';
    $lines = array_values(array_filter(explode("\n", $text), static fn ($l) => trim($l) !== ''));
    // The only entries allowed are the ones the tests provoked on purpose: Stripe made to fail,
    // a checkout for an account that does not exist, and the deliberately broken data file.
    $unexpected = array_values(array_filter($lines, static fn ($l) => preg_match('/^\[[^\]]+\] \[ssp\] (stripe[ a-z]*: |RuntimeException: data file (?:mlb-live|track) is not a JSON object )/', $l) !== 1
        || preg_match('/php\[\d+\]|fatal|TypeError|ValueError|PDOException|Undefined|SQLSTATE/i', $l) === 1));
    T::eq(array_slice($unexpected, 0, 5), [], 'unexpected log lines');
    T::ok(count($lines) >= 3, 'the provoked failures were logged (' . count($lines) . ' lines)');
    $server = is_file(Env::$tmp . '/site.log') ? (string) file_get_contents(Env::$tmp . '/site.log') : '';
    T::ok(preg_match('/PHP (Warning|Notice|Deprecated|Fatal)/', $server) !== 1, 'nothing on the server\'s stderr either');
});
