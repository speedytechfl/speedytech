<?php
declare(strict_types=1);
// The free-tier filter, called directly: the hand-made slate first, then the real files.

/** The contract's free-game rule, written a second time and differently, as the judge. */
function oracle_free_ids(array $slate, int $n): array
{
    $byDay = [];
    foreach ($slate as $g) {
        $dt = new DateTime($g['date']);
        $dt->setTimezone(new DateTimeZone('America/New_York'));
        $byDay[$dt->format('Ymd')][] = $g;
    }
    $free = [];
    foreach ($byDay as $games) {
        usort($games, static function ($a, $b) {
            $ta = (new DateTime($a['date']))->getTimestamp();
            $tb = (new DateTime($b['date']))->getTimestamp();
            if ($ta !== $tb) {
                return $ta < $tb ? -1 : 1;
            }
            return (int) $a['id'] <=> (int) $b['id'];
        });
        foreach (array_slice($games, 0, $n) as $g) {
            $free[] = (string) $g['id'];
        }
    }
    return $free;
}

$decodeObj = static fn (array $v) => json_decode(json_encode($v));
$fixtureTeams = static function (string $g, string $pid): ?string {
    foreach (Fixtures::history()['groups'][$g]['players'] ?? [] as $p) {
        if ($p['id'] === $pid) {
            return $p['t'];
        }
    }
    return null;
};

T::test('free games: earliest start per US Eastern date, ties to the smaller id', function () use ($decodeObj) {
    $slate = $decodeObj(Fixtures::slate());
    T::eq(ssp_free_game_ids($slate, 1), Fixtures::FREE_1, 'one free game per date');
    T::eq(ssp_free_game_ids($slate, 2), Fixtures::FREE_2, 'two free games per date');
    T::eq(ssp_free_game_ids($slate, 0), [], 'none when the setting is 0');
    T::eq(ssp_free_game_ids([], 1), [], 'empty slate');
    // 03:30Z on Jan 2 is still Jan 1 in New York (UTC-5 in winter): one date group, so one free game.
    $winter = $decodeObj([['id' => '2', 'date' => '2026-01-02T03:30Z'], ['id' => '1', 'date' => '2026-01-02T00:00Z'], ['id' => '3', 'date' => '2026-01-02T05:30Z']]);
    T::eq(ssp_free_game_ids($winter, 1), ['1', '3'], '05:30Z is the next Eastern day, 03:30Z is not');
    // Garbage entries are skipped, never free.
    $bad = $decodeObj([['id' => '1', 'date' => 'not a date'], ['id' => '2'], 'x', ['id' => '3', 'date' => '2026-01-02T00:00Z']]);
    T::eq(ssp_free_game_ids($bad, 1), ['3'], 'a game without a usable date is never free');
});

T::test('free filter on the hand-made slate: only lines of free games survive (book and app lines)', function () use ($decodeObj, $fixtureTeams) {
    foreach ([1 => [Fixtures::FREE_1, Fixtures::LOCKED_1], 2 => [Fixtures::FREE_2, Fixtures::LOCKED_2]] as $n => [$free, $locked]) {
        $src = Fixtures::live();
        [$out, $freeIds, $lockedIds] = ssp_filter_live($decodeObj($src), $n, $fixtureTeams);
        $got = json_decode(json_encode($out), true);
        T::eq($freeIds, $free, "n=$n free ids");
        T::eq($lockedIds, $locked, "n=$n locked ids");
        T::eq($got['access'], ['tier' => 'free', 'freeGameIds' => $free, 'lockedGameIds' => $locked], "n=$n access key");
        $wantBook = array_values(array_map(static fn ($x) => $x[0], array_filter(Fixtures::bookLines(), static fn ($x) => in_array($x[1], $free, true))));
        $wantApp = array_values(array_map(static fn ($x) => $x[0], array_filter(Fixtures::appLines(), static fn ($x) => in_array($x[1], $free, true))));
        T::eq($got['lines']['lines'], $wantBook, "n=$n sportsbook lines kept");
        T::eq($got['lines']['dfs'], $wantApp, "n=$n pick'em lines kept");
        T::ok(count($wantBook) > 0 && count($wantBook) < count($src['lines']['lines']), "n=$n some book lines kept, some removed");
        T::ok(count($wantApp) > 0 && count($wantApp) < count($src['lines']['dfs']), "n=$n some app lines kept, some removed");
        foreach (['league', 'generatedAt', 'state', 'season', 'slate', 'upcoming', 'next', 'injuries'] as $k) {
            T::eq($got[$k], $src[$k], "n=$n $k untouched");
        }
        foreach (['sources', 'updatedAt', 'oddsApi', 'check'] as $k) {
            T::eq($got['lines'][$k], $src['lines'][$k], "n=$n lines.$k untouched");
        }
        T::ok(!array_key_exists('extraBoard', $got) && !array_key_exists('altBoard', $got['lines']), "n=$n keys the gate does not know are not passed on");
        T::eq(array_keys($got), ['league', 'generatedAt', 'state', 'season', 'slate', 'upcoming', 'next', 'injuries', 'lines', 'access'], "n=$n key order");
        // The schedule past the slate is passed on, and that is all it does: its games are never free games.
        T::eq($got['upcoming'], Fixtures::upcoming(), "n=$n upcoming is whole for free visitors");
        T::ok(array_intersect(array_column(Fixtures::upcoming(), 'id'), array_merge($freeIds, $lockedIds)) === [], "n=$n an upcoming game is neither a free game nor a locked slate game");
    }
    // A line that names an upcoming game (not on the slate) is not tied to a free game, so it goes.
    $far = $decodeObj(['league' => 'mlb', 'slate' => [], 'upcoming' => Fixtures::upcoming(), 'injuries' => [],
        'lines' => ['lines' => [['gid' => '8001', 'pid' => 'pA', 'line' => 1.5]], 'dfs' => [['pid' => 'pA', 'start' => '2026-07-10T16:00Z', 'teams' => ['QQQ', 'RRR'], 'apps' => []]]]]);
    [$out, $freeIds] = ssp_filter_live($far, 1, $fixtureTeams);
    T::eq([$freeIds, $out->lines->lines, $out->lines->dfs], [[], [], []], 'only upcoming games: no free game, no lines');
    T::eq(json_decode(json_encode($out->upcoming), true), Fixtures::upcoming(), 'only upcoming games: the list itself still arrives');
    // A file written before the key existed has no upcoming key afterwards either.
    [$out] = ssp_filter_live($decodeObj(['league' => 'mlb', 'slate' => [], 'injuries' => [], 'lines' => ['lines' => [], 'dfs' => []]]), 1, $fixtureTeams);
    T::ok(!property_exists($out, 'upcoming'), 'no upcoming key in, none out');
    [$out] = ssp_filter_live($decodeObj(Fixtures::live()), 0, $fixtureTeams);
    T::eq(count($out->lines->lines) + count($out->lines->dfs), 0, 'no free games: no lines at all');
});

T::test('free filter fails closed on malformed input', function () use ($fixtureTeams) {
    $weird = json_decode('{"league":"mlb","slate":[{"id":"1","date":"2026-07-10T17:00Z","home":"AAA","away":"BBB"}],"injuries":[],
        "lines":{"lines":[null,7,"x",[1,2],{"pid":"pA"},{"gid":"","pid":"pA"},{"gid":"2","line":1.5},{"gid":["1"],"line":1.5},{"gid":"1","line":1.5}],"dfs":{"oops":true}}}');
    [$out] = ssp_filter_live($weird, 1, $fixtureTeams);
    T::eq(json_decode(json_encode($out->lines->lines), true), [['gid' => '1', 'line' => 1.5]], 'only the line with a real free game id stays');
    T::eq($out->lines->dfs, [], 'a dfs value that is not a list becomes an empty list');
    [$out] = ssp_filter_live(json_decode('{"league":"mlb","lines":"nope"}'), 1, $fixtureTeams);
    T::eq(json_encode($out->lines), '{"dfs":[],"lines":[]}', 'lines that is not an object');
    [$out] = ssp_filter_live(json_decode('{"league":"mlb"}'), 1, $fixtureTeams);
    T::eq(json_encode($out), '{"league":"mlb","access":{"tier":"free","freeGameIds":[],"lockedGameIds":[]}}', 'no slate, no lines');
});

T::test('line history for free visitors: same shape, emptied, locked', function () {
    $out = ssp_filter_linehist(json_decode('{"schema":1,"updatedAt":"x","games":{"nfl|1":{"s":{}}},"list":[1,2]}'));
    T::eq(json_encode($out), '{"schema":1,"updatedAt":"x","games":{},"list":[],"locked":true}', 'collections emptied');
});

T::test('premium body is the source text plus the access key', function () {
    T::eq(ssp_premium_body("{\"a\":1}\n"), '{"a":1,"access":{"tier":"premium"}}', 'object with keys');
    T::eq(ssp_premium_body('{ }'), '{"access":{"tier":"premium"}}', 'empty object');
    $threw = false;
    try {
        ssp_premium_body('[1,2]');
    } catch (Throwable $e) {
        $threw = true;
    }
    T::ok($threw, 'a file that is not an object is refused');
});

T::test('REAL DATA: free output holds no line of a locked game; free games keep every line; slate and injuries untouched', function () {
    if (Fixtures::$realDir === null) {
        echo "    # skipped: no real data files in private/data or site/data\n";
        return;
    }
    $checked = 0;
    foreach (['nfl', 'nba', 'mlb'] as $lg) {
        $path = Fixtures::$realDir . "/$lg-live.json";
        if (!is_file($path)) {
            continue;
        }
        $raw = (string) file_get_contents($path);
        $src = json_decode($raw, true);
        T::ok(is_array($src) && isset($src['slate'], $src['lines']['lines'], $src['lines']['dfs']), "$lg: real file has the expected shape");
        T::eq(array_values(array_diff(array_keys($src), SSP_LIVE_KEYS)), [], "$lg: the real file has no top-level key the gate does not know");
        T::eq(array_values(array_diff(array_keys($src['lines']), SSP_LINES_META_KEYS, ['dfs', 'lines'])), [], "$lg: the real lines object has no key the gate does not know");
        $teamOf = static function (string $g, string $pid) use ($lg): ?string {
            static $maps = [];
            if (!isset($maps[$lg])) {
                $maps[$lg] = [];
                $h = json_decode((string) @file_get_contents(Fixtures::$realDir . "/$lg.json"), true);
                foreach ($h['groups'] ?? [] as $gk => $grp) {
                    foreach ($grp['players'] as $p) {
                        $maps[$lg]["$gk:{$p['id']}"] = $p['t'];
                    }
                }
            }
            return $maps[$lg]["$g:$pid"] ?? null;
        };
        foreach ([1, 2, 0] as $n) {
            $free = oracle_free_ids($src['slate'], $n);
            $slateIds = array_map('strval', array_column($src['slate'], 'id'));
            $body = ssp_free_body("$lg-live", $raw, $n);
            $got = json_decode($body, true);
            T::ok(is_array($got), "$lg n=$n: output parses");
            $gotFree = $got['access']['freeGameIds'];
            sort($gotFree);
            sort($free);
            T::eq($gotFree, $free, "$lg n=$n: free game ids match the rule");
            $lockedIds = $got['access']['lockedGameIds'];
            // No surviving line belongs to anything but a free game.
            $bad = 0;
            foreach ($got['lines']['lines'] as $l) {
                $bad += isset($l['gid']) && in_array((string) $l['gid'], $free, true) ? 0 : 1;
            }
            T::eq($bad, 0, "$lg n=$n: every surviving sportsbook line belongs to a free game");
            foreach (array_diff($slateIds, $free) as $id) {
                if (str_contains($body, '"gid":"' . $id . '"')) {
                    T::ok(false, "$lg n=$n: game $id is not free but its id still appears on a line");
                    break;
                }
            }
            // Free games keep all their lines, unchanged and in order.
            $want = array_values(array_filter($src['lines']['lines'], static fn ($l) => isset($l['gid']) && in_array((string) $l['gid'], $free, true)));
            T::ok($got['lines']['lines'] === $want, "$lg n=$n: the lines of free games are all there, unchanged (" . count($want) . ' of ' . count($src['lines']['lines']) . ')');
            if ($src['lines']['dfs'] === []) {
                T::eq($got['lines']['dfs'], [], "$lg n=$n: no app lines in, none out");
            } else {
                foreach ($got['lines']['dfs'] as $d) {
                    $gid = ssp_line_game_id(json_decode(json_encode($d)), json_decode(json_encode($src['slate'])), $teamOf);
                    T::ok($gid !== null && in_array($gid, $free, true), "$lg n=$n: surviving app line belongs to a free game");
                }
            }
            // Locked = not final, not free, had lines.
            $hadLines = array_unique(array_map(static fn ($l) => (string) ($l['gid'] ?? ''), $src['lines']['lines']));
            $wantLocked = [];
            foreach ($src['slate'] as $g) {
                if (!in_array((string) $g['id'], $free, true) && empty($g['final']) && ($g['state'] ?? '') !== 'post' && in_array((string) $g['id'], $hadLines, true)) {
                    $wantLocked[] = (string) $g['id'];
                }
            }
            if ($src['lines']['dfs'] === []) {
                T::eq($lockedIds, $wantLocked, "$lg n=$n: locked game ids");
            }
            T::eq(array_values(array_intersect($lockedIds, $free)), [], "$lg n=$n: no game is both free and locked");
            foreach (['slate', 'injuries', 'next', 'league', 'generatedAt', 'state', 'season'] as $k) {
                T::ok($got[$k] === $src[$k], "$lg n=$n: $k is untouched");
            }
            foreach (SSP_LINES_META_KEYS as $k) {
                T::ok(($got['lines'][$k] ?? null) === ($src['lines'][$k] ?? null), "$lg n=$n: lines.$k is untouched");
            }
            if ($n === 1 && count($src['lines']['lines']) > 0 && count($free) < count($slateIds)) {
                T::ok(count($got['lines']['lines']) < count($src['lines']['lines']), "$lg: lines really were removed (" . count($got['lines']['lines']) . ' of ' . count($src['lines']['lines']) . ' kept)');
            }
            $checked++;
        }
        // Premium: exactly the source plus access.
        $prem = json_decode(ssp_premium_body($raw), true);
        T::eq($prem['access'] ?? null, ['tier' => 'premium'], "$lg: premium access key");
        unset($prem['access']);
        T::ok($prem === $src, "$lg: premium output is exactly the source plus the access key");
    }
    T::ok($checked >= 6, 'real nfl and nba files were checked');
    $hist = json_decode(ssp_free_body('linehist', (string) file_get_contents(Fixtures::$realDir . '/linehist.json'), 1), true);
    T::ok($hist['locked'] === true && $hist['games'] === [] && isset($hist['schema']), 'real linehist: emptied and locked for free visitors');
});
