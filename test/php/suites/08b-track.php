<?php
declare(strict_types=1);
// The track record (api/data.php?f=track): graded picks and totals are public, a pick that is
// still open is Premium unless its game is one of the free games.

const TRACK_GRADED = ['win', 'loss', 'push', 'void'];

function track_play(string $league, string|int $gameId, string $player, string $result, array $over = []): array
{
    return $over + [
        'v' => 3, 'kind' => 'lean', 'gameId' => $gameId, 'start' => '2026-07-10T17:00Z', 'home' => 'AAA', 'away' => 'BBB',
        'playerId' => "id-$player", 'player' => "Player $player", 'team' => 'AAA', 'marketKey' => 'h', 'market' => 'Hits',
        'line' => 1.5, 'side' => 'over', 'units' => 0.5, 'prob' => 0.6123, 'score' => 2.0,
        'why' => [['label' => "reason-$player", 'dir' => 1, 'weight' => 1.5]],
        'result' => $result, 'status' => $result === 'pending' ? 'open' : ($result === 'void' ? 'void' : 'settled'),
        'pid' => "pr_$player", 'overPrice' => -146, 'underPrice' => 111, 'sidePrice' => -146,
        'key' => "$league|$gameId|id-$player|h", 'league' => $league,
    ];
}

function track_leg(string|int $gameId, string $player, string $result): array
{
    return ['player' => "Leg $player", 'playerId' => "leg-$player", 'team' => 'AAA', 'opp' => 'BBB', 'gameId' => $gameId, 'marketKey' => 'h', 'market' => 'Hits',
        'line' => 0.5, 'side' => 'under', 'result' => $result, 'settlement' => ['win' => 'win', 'loss' => 'loss', 'push' => 'tie', 'void' => 'dnp', 'pending' => 'pending'][$result] ?? 'pending',
        'basis' => null, 'actual' => $result === 'pending' ? null : 1, 'note' => null];
}

function track_entry(string $id, string $league, array $legs, array $over = []): array
{
    return $over + ['id' => $id, 'file' => "$id.json", 'slate' => 'MLB 2026-07-10', 'created' => '2026-07-10T08:00:00.000Z', 'name' => substr($id, -1), 'theme' => 'Test entry',
        'league' => $league, 'size' => count($legs), 'legs' => $legs, 'hits' => 0, 'misses' => 0, 'ties' => 0, 'dnps' => 0, 'pending' => 0, 'status' => 'pending',
        'stake' => 1, 'payoutBasis' => 'assumed payout table', 'manual' => null];
}

/**
 * A hand-made ledger on the fixture's mlb slate (Fixtures::FREE_1 are the free games with one
 * free game a day; game 40 is locked with one and free with two; game 20 is always locked).
 */
function track_fixture(): array
{
    return [
        'generatedAt' => '2026-07-10T12:00:00.000Z', 'schema' => 3, 'rev' => 7, 'hash' => 'abc', 'breakEven' => 0.5421, 'enough' => 30,
        'rules' => ['graded' => 'Win, loss or push against the saved line.'],
        'summary' => ['overall' => ['label' => 'All leagues', 'plays' => 12, 'pending' => 6, 'pendingByKind' => ['lean' => 6], 'all' => ['wins' => 3, 'losses' => 1, 'accuracy' => 0.75]], 'leagues' => new stdClass()],
        'entries' => [
            track_entry('e#A', 'mlb', [track_leg('1', 'a1', 'win'), track_leg('1', 'a2', 'loss')], ['status' => 'graded']),                    // all graded
            track_entry('e#B', 'mlb', [track_leg('1', 'b1', 'win'), track_leg('5', 'b2', 'pending'), track_leg('900', 'b3', 'pending')]),        // open legs on free games only
            track_entry('e#C', 'mlb', [track_leg('1', 'c1', 'win'), track_leg('20', 'c2', 'pending'), track_leg('5', 'c3', 'pending'), track_leg('1', 'c4', 'void')], ['insider' => 'Leg c2 is the lock of the day', 'theme' => 'Stack: unders in game 20', 'manual' => 'hand note about c2']),
            track_entry('e#D', 'mlb', [track_leg('40', 'd1', 'pending')]),                                                                       // locked with 1 free game, open with 2
            track_entry('e#E', 'nhl', [track_leg('5', 'e1', 'pending')]),                                                                        // a league without a live file
        ],
        'entrySummary' => ['entries' => 5, 'pending' => 4],
        'plays' => [
            track_play('mlb', '1', 'g1', 'win'), track_play('mlb', '1', 'g2', 'loss'), track_play('mlb', '20', 'g3', 'push'), track_play('mlb', '20', 'g4', 'void'),
            track_play('mlb', '5', 'f1', 'pending'), track_play('mlb', 900, 'f2', 'pending'),       // open, free games
            track_play('mlb', '20', 'x1', 'pending'), track_play('mlb', '40', 'x2', 'pending'),     // open, locked games
            track_play('mlb', '20', 'x3', 'in-progress'), track_play('mlb', '20', 'x4', 'win', ['status' => 'open']),
            track_play('nhl', '5', 'x5', 'pending'), track_play('mlb', '777', 'x6', 'pending'),     // unknown league, game not on the slate
        ],
        'daily' => new stdClass(),
        'openBoard' => [['player' => 'Player x1', 'line' => 1.5, 'side' => 'over']], // a key the gate does not know
    ];
}

/** Every object anywhere in a decoded document that carries a gameId. */
function track_picks(mixed $node, array &$out): void
{
    if (!is_array($node)) {
        return;
    }
    if (array_key_exists('gameId', $node)) {
        $out[] = $node;
    }
    foreach ($node as $v) {
        track_picks($v, $out);
    }
}

T::test('track filter (hand-made ledger): open picks stay only for free games; graded picks and totals are untouched', function () {
    $src = track_fixture();
    $free = ['mlb' => ['g5' => true, 'g900' => true, 'g30' => true], 'nba' => [], 'nfl' => []];
    [$obj, $plays, $legs] = ssp_filter_track(json_decode(json_encode($src)), $free);
    $body = json_encode($obj, SSP_JSON_FLAGS);
    $out = json_decode($body, true);
    $src = json_decode(json_encode($src), true);

    T::eq($out['access'], ['tier' => 'free', 'lockedPending' => 6, 'lockedEntryLegs' => 4], 'access says how much was withheld');
    T::eq([$plays, $legs], [6, 4], 'and the function returns the same counts');
    T::eq(array_column($out['plays'], 'pid'), ['pr_g1', 'pr_g2', 'pr_g3', 'pr_g4', 'pr_f1', 'pr_f2'], 'graded plays and open plays on free games, in order');
    T::ok($out['plays'] === array_slice($src['plays'], 0, 6), 'the plays that stay are unchanged, field for field');
    foreach (['x1', 'x2', 'x3', 'x4', 'x5', 'x6'] as $x) {
        T::ok(!str_contains($body, "pr_$x") && !str_contains($body, "Player $x") && !str_contains($body, "reason-$x") && !str_contains($body, "id-$x"), "nothing of open play $x is left");
    }
    foreach (['generatedAt', 'schema', 'rev', 'hash', 'breakEven', 'enough', 'rules', 'summary', 'entrySummary', 'daily'] as $k) {
        T::ok($out[$k] === $src[$k], "$k is untouched");
    }
    T::ok(str_contains($body, '"daily":{}') && str_contains($body, '"leagues":{}'), 'empty objects stay objects');
    T::ok(!array_key_exists('openBoard', $out) && !str_contains($body, 'openBoard'), 'a top-level key the gate does not know is not passed on');
    T::eq(array_keys($out), ['generatedAt', 'schema', 'rev', 'hash', 'breakEven', 'enough', 'rules', 'summary', 'entries', 'entrySummary', 'plays', 'daily', 'access'], 'key order of the source, access last');

    $e = array_column($out['entries'], null, 'id');
    T::ok($e['e#A'] === $src['entries'][0], 'a graded entry is untouched');
    T::ok($e['e#B'] === $src['entries'][1] && !array_key_exists('lockedLegs', $e['e#B']), 'an entry whose open legs are all on free games is untouched');
    T::eq(array_column($e['e#C']['legs'], 'playerId'), ['leg-c1', 'leg-c4'], 'an entry with an open leg on a locked game keeps its graded legs only');
    T::eq($e['e#C']['lockedLegs'], 2, 'lockedLegs counts the legs taken out');
    T::eq([$e['e#C']['id'], $e['e#C']['name'], $e['e#C']['slate'], $e['e#C']['league'], $e['e#C']['size'], $e['e#C']['created']], ['e#C', 'C', 'MLB 2026-07-10', 'mlb', 4, '2026-07-10T08:00:00.000Z'], 'the entry header stays');
    T::ok(!array_key_exists('insider', $e['e#C']) && !str_contains($body, 'lock of the day'), 'an unknown field of a locked entry is dropped');
    T::ok(!array_key_exists('theme', $e['e#C']) && !array_key_exists('manual', $e['e#C']) && !str_contains($body, 'unders in game 20') && !str_contains($body, 'hand note'), 'so are its free-text theme and note, which describe the open legs');
    T::eq(array_keys($e['e#C']), ['id', 'file', 'slate', 'created', 'name', 'league', 'size', 'hits', 'misses', 'ties', 'dnps', 'pending', 'status', 'stake', 'payoutBasis', 'legs', 'lockedLegs'], 'fields of a locked entry');
    T::eq($e['e#B']['theme'], 'Test entry', 'an entry that is shown whole keeps its theme');
    T::eq([$e['e#D']['legs'], $e['e#D']['lockedLegs'], $e['e#E']['legs'], $e['e#E']['lockedLegs']], [[], 1, [], 1], 'entries with nothing graded yet: no legs, one locked leg each');
    foreach (['c2', 'c3', 'd1', 'e1'] as $x) {
        T::ok(!str_contains($body, "leg-$x") && !str_contains($body, "Leg $x"), "nothing of open leg $x is left");
    }
    T::eq(count($out['entries']), 5, 'no entry disappears');

    // Two free games a day: game 40 opens up.
    [$obj] = ssp_filter_track(json_decode(json_encode(track_fixture())), ['mlb' => ['g5' => true, 'g900' => true, 'g30' => true, 'g40' => true, 'g6' => true, 'g150' => true]]);
    $two = json_decode(json_encode($obj), true);
    T::eq([$two['access']['lockedPending'], $two['access']['lockedEntryLegs']], [5, 3], 'with game 40 free, its play and its entry are open');
    T::ok(in_array('pr_x2', array_column($two['plays'], 'pid'), true) && array_column($two['entries'], null, 'id')['e#D'] === $src['entries'][3], 'play x2 and entry D are whole');

    // No free games, or no live file for the league: nothing open survives.
    foreach ([[], ['mlb' => []], ['nba' => ['g5' => true]]] as $none) {
        [$obj, $plays, $legs] = ssp_filter_track(json_decode(json_encode(track_fixture())), $none);
        $n = json_decode(json_encode($obj), true);
        T::eq([array_column($n['plays'], 'result'), $plays, $legs], [['win', 'loss', 'push', 'void'], 8, 6], 'only graded plays are left');
        $picks = [];
        track_picks($n, $picks);
        T::eq(count(array_filter($picks, static fn ($p) => !in_array($p['result'] ?? null, TRACK_GRADED, true))), 0, 'no ungraded pick anywhere in the document');
    }

    // Malformed input never opens anything.
    $odd = json_decode(json_encode(['plays' => ['x', 5, null, ['result' => 'pending'], ['result' => 'pending', 'league' => 'mlb'], ['result' => 'pending', 'league' => ['mlb'], 'gameId' => '5'],
        ['result' => 'pending', 'league' => 'mlb', 'gameId' => ['5']], ['result' => null, 'league' => 'mlb', 'gameId' => '20'], ['league' => 'mlb', 'gameId' => '20', 'line' => 9.5],
        ['result' => 'WIN', 'league' => 'mlb', 'gameId' => '20'], ['result' => 'win', 'league' => 'mlb', 'gameId' => '20']],
        'entries' => ['x', ['id' => 'q', 'league' => 'mlb', 'legs' => 'none'], ['id' => 'r', 'league' => 'mlb', 'legs' => ['x', ['result' => 'pending', 'gameId' => '5']]], ['id' => 's', 'league' => 'mlb']]]));
    [$obj, $plays, $legs] = ssp_filter_track($odd, $free);
    $o = json_decode(json_encode($obj), true);
    T::eq([count($o['plays']), $o['plays'][0]['result'], $plays], [1, 'win', 10], 'of eleven odd plays only the plainly graded one stays');
    T::eq([array_column($o['entries'], 'legs', 'id'), array_column($o['entries'], 'lockedLegs', 'id')], [['q' => [], 'r' => [], 's' => []], ['q' => 0, 'r' => 2, 's' => 0]], 'odd entries are cut down to their header');
    [$obj] = ssp_filter_track(json_decode('{"plays":{"a":{"result":"pending","gameId":"20","league":"mlb","line":1.5}},"entries":"x","summary":7}'), $free);
    T::eq(json_encode($obj), '{"plays":[],"entries":[],"summary":7,"access":{"tier":"free","lockedPending":0,"lockedEntryLegs":0}}', 'plays and entries that are not lists become empty lists');
});

T::test('track free games come from the live files, by the rule the live filter uses', function () {
    $dir = Env::$tmp . '/unit/data';
    @mkdir($dir, 0700, true);
    foreach (['nfl', 'nba', 'mlb'] as $lg) {
        file_put_contents("$dir/$lg-live.json", json_encode(['league' => $lg, 'slate' => []]));
    }
    file_put_contents("$dir/mlb-live.json", json_encode(Fixtures::live()));
    file_put_contents("$dir/nba-live.json", '{"league":"nba","slate":[{"id":"7","date":"2026-07-10T17:00Z"}'); // cut off halfway
    $ids = static fn (array $set): array => array_map(static fn ($k) => substr((string) $k, 1), array_keys($set));
    $one = ssp_track_free_ids(1);
    T::eq(array_keys($one), ['nfl', 'nba', 'mlb'], 'one entry per league that has a live file');
    $got = $ids($one['mlb']);
    $want = Fixtures::FREE_1;
    sort($got);
    sort($want);
    T::eq($got, $want, 'one free game a day: the fixture\'s free games');
    $got = $ids(ssp_track_free_ids(2)['mlb']);
    $want = Fixtures::FREE_2;
    sort($got);
    sort($want);
    T::eq($got, $want, 'two a day');
    T::eq([$one['nba'], $one['nfl'], ssp_track_free_ids(0)['mlb']], [[], [], []], 'a broken live file, an empty slate, or zero free games: nothing is free');

    $raw = json_encode(track_fixture());
    $free = json_decode(ssp_free_body('track', $raw, 1), true);
    T::eq($free['access'], ['tier' => 'free', 'lockedPending' => 6, 'lockedEntryLegs' => 4], 'ssp_free_body applies them to the ledger');
    unlink("$dir/mlb-live.json");
    clearstatcache();
    if (!is_file(Env::$root . '/site/data/mlb-live.json') || (json_decode((string) file_get_contents(Env::$root . '/site/data/mlb-live.json'), true)['slate'] ?? []) === []) {
        $none = json_decode(ssp_free_body('track', $raw, 1), true);
        T::eq($none['access'], ['tier' => 'free', 'lockedPending' => 8, 'lockedEntryLegs' => 6], 'without the league\'s live file nothing of that league is free');
    }
    array_map('unlink', glob("$dir/*.json"));
    rmdir($dir);
});

T::test('REAL DATA: the free track record holds no line, side, price, probability or reason of an open pick on a locked game', function () {
    if (Fixtures::$realDir === null) {
        echo "    # skipped: no real data files in private/data or site/data\n";
        return;
    }
    $dir = Env::$tmp . '/unit/data';
    @mkdir($dir, 0700, true);
    $slates = [];
    foreach (['nfl', 'nba', 'mlb'] as $lg) {
        if (is_file(Fixtures::$realDir . "/$lg-live.json")) {
            copy(Fixtures::$realDir . "/$lg-live.json", "$dir/$lg-live.json");
            $slates[$lg] = json_decode((string) file_get_contents("$dir/$lg-live.json"), true)['slate'] ?? [];
        }
    }
    $raw = (string) file_get_contents(Fixtures::$realDir . '/track.json');
    $src = json_decode($raw, true);
    T::ok(is_array($src) && is_array($src['plays'] ?? null) && is_array($src['entries'] ?? null) && isset($src['summary']['overall']), 'the real file has the expected shape');
    T::eq(array_values(array_diff(array_keys($src), SSP_TRACK_KEYS)), [], 'the real file has no top-level key the gate does not know');
    $entryKeys = array_unique(array_merge([], ...array_map('array_keys', $src['entries'])));
    T::eq(array_values(array_diff($entryKeys, SSP_TRACK_ENTRY_KEYS, ['theme', 'manual'])), [], 'the real entries have no field the gate does not know (theme and manual are withheld from locked entries on purpose)');
    T::eq(array_values(array_diff(array_unique(array_column($src['plays'], 'result')), TRACK_GRADED, ['pending'])), [], 'every real result is one the gate knows');
    // Nothing outside plays and entries describes a single pick.
    $rest = $src;
    unset($rest['plays'], $rest['entries']);
    $elsewhere = [];
    track_picks($rest, $elsewhere);
    T::eq(count($elsewhere), 0, 'no pick-shaped object (one with a gameId) lives outside plays and entries');
    $restText = json_encode($rest, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    $open = array_values(array_filter($src['plays'], static fn ($p) => !in_array($p['result'], TRACK_GRADED, true)));
    $leaks = 0;
    foreach ($open as $p) {
        $leaks += (str_contains($restText, (string) $p['pid']) || str_contains($restText, (string) $p['key']) || str_contains($restText, '"' . $p['player'] . '"')) ? 1 : 0;
    }
    T::eq($leaks, 0, 'summary, daily and the other totals name no open pick (no pid, key or player name of one)');

    foreach ([1, 2, 0] as $n) {
        $free = [];
        foreach ($slates as $lg => $slate) {
            $free[$lg] = array_fill_keys(array_map(static fn ($id) => "g$id", oracle_free_ids($slate, $n)), true);
        }
        $isOpen = static fn (array $p): bool => !in_array($p['result'] ?? null, TRACK_GRADED, true);
        $isFree = static fn (array $p, string $lg): bool => isset($free[$lg]['g' . $p['gameId']]);
        $locked = array_values(array_filter($src['plays'], static fn ($p) => $isOpen($p) && !$isFree($p, (string) $p['league'])));
        $kept = array_values(array_filter($src['plays'], static fn ($p) => !($isOpen($p) && !$isFree($p, (string) $p['league']))));

        $body = ssp_free_body('track', $raw, $n);
        $got = json_decode($body, true);
        T::ok(is_array($got), "n=$n: output parses");
        T::eq($got['access'], ['tier' => 'free', 'lockedPending' => count($locked), 'lockedEntryLegs' => 0], "n=$n: access counts " . count($locked) . ' locked of ' . count($open) . ' open plays');
        T::ok($got['plays'] === $kept, "n=$n: exactly the graded plays and the open plays of free games remain, unchanged");
        T::eq(count(array_filter($got['plays'], static fn ($p) => in_array($p['result'], TRACK_GRADED, true))), count($src['plays']) - count($open), "n=$n: every graded play is still there");
        foreach (array_keys($src) as $k) {
            if ($k !== 'plays') {
                T::ok($got[$k] === $src[$k], "n=$n: $k is identical to the source");
            }
        }
        // The proof: walk the whole free document; no pick of any shape is open on a locked game.
        $picks = [];
        track_picks($got, $picks);
        $bad = array_filter($picks, static fn ($p) => $isOpen($p) && !$isFree($p, (string) ($p['league'] ?? '?')));
        T::eq(count($bad), 0, "n=$n: no open pick on a locked game anywhere in the free document (" . count($picks) . ' picks walked)');
        // And as plain text: nothing that identifies a withheld pick occurs in the body.
        $hits = 0;
        $lockedGames = [];
        foreach ($locked as $p) {
            $hits += (str_contains($body, '"pid":"' . $p['pid'] . '"') || str_contains($body, '"key":"' . $p['key'] . '"')) ? 1 : 0;
            $lockedGames[$p['league'] . '|' . $p['gameId']] = true;
        }
        T::eq($hits, 0, "n=$n: no pid and no key of a withheld play occurs in the body");
        foreach (array_keys($lockedGames) as $lg_game) {
            [$lg, $game] = explode('|', $lg_game);
            $gradedThere = count(array_filter($src['plays'], static fn ($p) => (string) $p['gameId'] === $game && !$isOpen($p)));
            foreach ($src['entries'] as $e) {
                $gradedThere += count(array_filter($e['legs'], static fn ($l) => (string) $l['gameId'] === $game && !$isOpen($l)));
            }
            T::eq(substr_count($body, '"gameId":"' . $game . '"'), $gradedThere, "n=$n: locked $lg game $game is mentioned only by its $gradedThere already graded picks");
        }
        if ($n === 0) {
            T::eq(count(array_filter($got['plays'], $isOpen)), 0, 'n=0: no open play at all');
        }
    }
    // An open leg in a real-shaped entry: add one and see it withheld.
    $mod = $src;
    $lockedPlay = null;
    foreach ($src['plays'] as $p) {
        if (!in_array($p['result'], TRACK_GRADED, true) && !in_array((string) $p['gameId'], oracle_free_ids($slates[$p['league']] ?? [], 1), true)) {
            $lockedPlay = $p;
            break;
        }
    }
    if ($lockedPlay !== null && $src['entries']) {
        $mod['entries'][0]['legs'][0] = ['player' => 'Zed Unreleased', 'playerId' => 'zz-open', 'gameId' => $lockedPlay['gameId'], 'line' => 99.5, 'side' => 'over', 'result' => 'pending', 'settlement' => 'pending'] + $mod['entries'][0]['legs'][0];
        $mod['entries'][0]['league'] = $lockedPlay['league'];
        $body = ssp_free_body('track', json_encode($mod, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), 1);
        $got = json_decode($body, true);
        T::eq([$got['access']['lockedEntryLegs'], $got['entries'][0]['lockedLegs'], count($got['entries'][0]['legs'])], [1, 1, count($src['entries'][0]['legs']) - 1], 'an open leg added to a real entry is withheld and counted');
        T::ok(!str_contains($body, 'Zed Unreleased') && !str_contains($body, 'zz-open') && !str_contains($body, '99.5'), 'and nothing of it is in the body');
        T::ok(!array_key_exists('theme', $got['entries'][0]) && substr_count($body, json_encode($src['entries'][0]['theme'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)) === count(array_filter($src['entries'], static fn ($e) => $e['theme'] === $src['entries'][0]['theme'])) - 1, 'nor the theme of that entry');
    } else {
        echo "    # note: the real file has no open play on a locked game right now; the hand-made ledger covers that case\n";
    }
    array_map('unlink', glob("$dir/*.json"));
    rmdir($dir);
});

T::test('data.php?f=track over HTTP: free and Premium bodies, ETag by tier, disk cache keyed by the live files and the setting', function () {
    Env::resetRates();
    [$free, $email] = Env::signup('trackfree');
    Env::db()->prepare('UPDATE users SET trial_until = ? WHERE email = ?')->execute([time() - 3600, $email]);
    [$premium] = Env::signup('trackprem');
    $anon = Env::client();
    $path = Env::$priv . '/data/track.json';
    $orig = (string) file_get_contents($path);
    $raw = json_encode(track_fixture(), JSON_UNESCAPED_SLASHES);
    file_put_contents($path, $raw);
    touch($path, time() + 50);
    clearstatcache();
    $cache = Env::$priv . '/cache';
    array_map('unlink', glob("$cache/track.*"));
    try {
        $p = $premium->get('/api/data.php?f=track');
        T::eq($p['status'], 200, 'premium status');
        T::eq($p['body'], substr($raw, 0, -1) . ',"access":{"tier":"premium"}}', 'Premium gets the file as it is, plus access.tier premium');
        T::eq(count(json_decode($p['body'], true)['plays']), 12, 'every play, open ones included');

        $a = $anon->get('/api/data.php?f=track');
        $f = $free->get('/api/data.php?f=track');
        T::ok($a['status'] === 200 && $a['body'] === $f['body'], 'signed-out visitors and free accounts get the same body');
        $j = json_decode($f['body'], true);
        T::eq($j['access'], ['tier' => 'free', 'lockedPending' => 6, 'lockedEntryLegs' => 4], 'free access block');
        T::eq(array_column($j['plays'], 'pid'), ['pr_g1', 'pr_g2', 'pr_g3', 'pr_g4', 'pr_f1', 'pr_f2'], 'graded plays plus the open plays of the free games');
        foreach (['pr_x1', 'pr_x2', 'Player x1', 'reason-x2', 'leg-c2', 'leg-d1', 'openBoard', 'lock of the day'] as $needle) {
            T::ok(!str_contains($f['body'], $needle), "the free body does not contain $needle");
        }
        T::eq(array_column($j['entries'], 'lockedLegs', 'id'), ['e#C' => 2, 'e#D' => 1, 'e#E' => 1], 'lockedLegs on the cut entries only');
        foreach ([$a, $f, $p] as $r) {
            T::eq([$r['headers']['content-type'][0] ?? '', $r['headers']['cache-control'][0] ?? '', $r['headers']['vary'][0] ?? '', $r['headers']['x-content-type-options'][0] ?? ''], ['application/json', 'private, no-cache', 'Cookie', 'nosniff'], 'headers');
            T::eq((int) ($r['headers']['content-length'][0] ?? -1), strlen($r['body']), 'content-length');
        }
        $ef = $f['headers']['etag'][0] ?? '';
        $ep = $p['headers']['etag'][0] ?? '';
        T::ok($ef !== '' && $ep !== '' && $ef !== $ep && $ef === ($a['headers']['etag'][0] ?? ''), "the ETag differs by tier ($ef / $ep)");
        T::eq($free->get('/api/data.php?f=track', ['If-None-Match' => $ef])['status'], 304, '304 for the free ETag');
        $r = $anon->get('/api/data.php?f=track', ['If-None-Match' => $ep]);
        T::ok($r['status'] === 200 && $r['body'] === $f['body'], 'a free visitor presenting the Premium ETag gets the free body, not a 304');
        T::eq($premium->get('/api/data.php?f=track', ['If-None-Match' => $ep])['status'], 304, '304 for the Premium ETag');

        // The disk cache.
        $files = glob("$cache/track.free.*.json");
        T::eq(count($files), 1, 'one cache file');
        T::ok(file_get_contents($files[0]) === $f['body'] && substr(sprintf('%o', fileperms($files[0])), -3) === '600', 'holding what was served, private');
        file_put_contents($files[0], str_replace('"tier":"free"', '"tier":"free","fromCache":true', $f['body']));
        T::ok(str_contains($anon->get('/api/data.php?f=track')['body'], '"fromCache":true'), 'the next request is served from it');

        // The free-games setting is part of the key.
        T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 2]), 'two free games');
        $r2 = $anon->get('/api/data.php?f=track');
        $j2 = json_decode($r2['body'], true);
        T::eq([$j2['access'], $r2['headers']['etag'][0] !== $ef], [['tier' => 'free', 'lockedPending' => 5, 'lockedEntryLegs' => 3], true], 'game 40 opens up at once, under a new ETag');
        T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 0]), 'no free games');
        $j0 = json_decode($anon->get('/api/data.php?f=track')['body'], true);
        T::eq([array_column($j0['plays'], 'result'), $j0['access']], [['win', 'loss', 'push', 'void'], ['tier' => 'free', 'lockedPending' => 8, 'lockedEntryLegs' => 6]], 'with no free games no open pick is left');
        T::passes(Env::admin()->post('/api/admin.php', ['action' => 'settings', 'freeGamesPerLeague' => 1]), 'back to one');
        $r1 = $anon->get('/api/data.php?f=track');
        T::eq(json_decode($r1['body'], true)['access']['lockedPending'], 6, 'one free game again');
        T::eq(count(glob("$cache/track.free.*.json")), 1, 'older cache entries are removed');

        // The live files are part of the key: a new slate changes which games are free.
        $live = Env::$priv . '/data/mlb-live.json';
        $liveOrig = (string) file_get_contents($live);
        $doc = json_decode($liveOrig, true);
        foreach ($doc['slate'] as &$g) {
            if ((string) $g['id'] === '20') {
                $g['date'] = '2026-07-10T09:00Z'; // now the earliest game of its day
            }
        }
        unset($g);
        file_put_contents("$live.new", json_encode($doc, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        rename("$live.new", $live);
        touch($live, time() + 60);
        clearstatcache();
        $r3 = $anon->get('/api/data.php?f=track', ['If-None-Match' => $r1['headers']['etag'][0]]);
        T::eq($r3['status'], 200, 'a changed live file invalidates the cached track record (no 304 for the old ETag)');
        $pids = array_column(json_decode($r3['body'], true)['plays'], 'pid');
        T::ok(in_array('pr_x1', $pids, true), 'the open play of game 20 is visible now that game 20 is a free game');
        $liveJson = json_decode($anon->get('/api/data.php?f=mlb-live')['body'], true);
        T::ok(in_array('20', $liveJson['access']['freeGameIds'], true), 'and the live file agrees that game 20 is free');
        foreach (json_decode($r3['body'], true)['plays'] as $pl) {
            T::ok(in_array($pl['result'], TRACK_GRADED, true) || in_array((string) $pl['gameId'], $liveJson['access']['freeGameIds'], true), "open play {$pl['pid']} is on a game the live file calls free");
        }
        rename($live, "$live.away");
        clearstatcache();
        $r4 = json_decode($anon->get('/api/data.php?f=track')['body'], true);
        $fallback = is_file(Env::$root . '/site/data/mlb-live.json') ? (json_decode((string) file_get_contents(Env::$root . '/site/data/mlb-live.json'), true)['slate'] ?? []) : [];
        if ($fallback === []) {
            T::eq($r4['access'], ['tier' => 'free', 'lockedPending' => 8, 'lockedEntryLegs' => 6], 'without the live file nothing of the league is free');
        }
        rename("$live.away", $live);
        file_put_contents($live, $liveOrig);
        touch($live, time() + 70);
        clearstatcache();
        T::eq(json_decode($anon->get('/api/data.php?f=track')['body'], true)['access']['lockedPending'], 6, 'back to the original slate');
        T::eq(count(glob("$cache/*.tmp")), 0, 'no temporary files left');

        // Access follows the account.
        Env::db()->prepare('UPDATE users SET comp_until = ? WHERE email = ?')->execute([time() + 600, $email]);
        T::eq(json_decode($free->get('/api/data.php?f=track')['body'], true)['access'], ['tier' => 'premium'], 'the same account with comp time gets the Premium body');
        Env::db()->prepare('UPDATE users SET comp_until = NULL WHERE email = ?')->execute([$email]);
        T::eq(json_decode($free->get('/api/data.php?f=track')['body'], true)['access']['tier'], 'free', 'and the free body again without it');
        $forged = Env::client()->request('GET', '/api/data.php?f=track', null, ['Cookie' => 'ssp_s=' . str_repeat('b', 64) . '; tier=premium']);
        T::eq(json_decode($forged['body'], true)['access']['tier'], 'free', 'a made-up cookie is a free visitor');

        // A broken ledger: free visitors get a plain error, never the raw file.
        file_put_contents($path, '{"plays":[{"result":"pending","pid":"pr_SECRET","gameId":"20","league":"mlb","line":1.5');
        touch($path, time() + 80);
        clearstatcache();
        $r = $anon->get('/api/data.php?f=track');
        T::fails($r, 500, 'server_error', 'a broken ledger for a free visitor');
        T::ok(!str_contains($r['body'], 'pr_SECRET'), 'nothing of the file leaks');
    } finally {
        file_put_contents($path, $orig);
        touch($path, time() + 90);
        clearstatcache();
    }
    if (Fixtures::$realDir !== null) {
        $r = $anon->get('/api/data.php?f=track');
        $j = json_decode($r['body'], true);
        T::ok($r['status'] === 200 && $j['access']['tier'] === 'free' && is_int($j['access']['lockedPending']), 'the real ledger is served filtered again');
        $pj = json_decode($premium->get('/api/data.php?f=track')['body'], true);
        T::eq(count($pj['plays']) - count($j['plays']), $j['access']['lockedPending'], 'real ledger: Premium has exactly lockedPending more plays than free');
    }
});
