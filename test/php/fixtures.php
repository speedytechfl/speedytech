<?php
declare(strict_types=1);
/**
 * Data files for the tests.
 *
 * mlb-live.json / mlb.json are always a hand-made slate that covers every way a prop line is
 * tied to a game (game id, feed teams, the player's team, nothing at all), with the expected
 * free and locked games written out by hand below.
 * The other files are copies of the real ones (private/data or site/data of this checkout) when
 * they are there, so the gate is also checked against real pipeline output.
 */
final class Fixtures
{
    public const NAMES = ['meta', 'track', 'linehist', 'nfl', 'nba', 'mlb', 'nfl-live', 'nba-live', 'mlb-live'];
    public static string $source = '';
    /** Directory holding real pipeline output, or null. */
    public static ?string $realDir = null;

    // The fixture slate, in slate order. Times are UTC; US Eastern is UTC-4 on these dates.
    //   Jul 9 ET:  5 (final), 6 (final, 9 pm ET = 01:00Z next day)
    //   Jul 10 ET: 900 (1 pm), 40 (2 pm), 20 and 100 (both 7 pm), 300 (10 pm ET = 02:00Z next day)
    //   Jul 11 ET: 150 and 30 (both 7 pm), 700 (7:30 pm, no lines posted)
    public const FREE_1 = ['5', '900', '30'];             // earliest per date; 30 beats 150 (smaller id, as a number)
    public const LOCKED_1 = ['40', '20', '100', '300', '150']; // not final, not free, had lines; 6 is final, 700 had none
    public const FREE_2 = ['5', '6', '900', '40', '150', '30'];
    public const LOCKED_2 = ['20', '100', '300'];

    public static function slate(): array
    {
        $g = static fn (string $id, string $date, string $away, string $home, bool $final = false): array => [
            'id' => $id, 'date' => $date, 'type' => 1, 'week' => null, 'state' => $final ? 'post' : 'pre', 'final' => $final,
            'status' => $final ? 'Final' : 'Scheduled', 'statusName' => $final ? 'STATUS_FINAL' : 'STATUS_SCHEDULED',
            'home' => $home, 'away' => $away, 'hs' => $final ? 4 : null, 'as' => $final ? 2 : null, 'venue' => 'Test Park',
            'indoor' => false, 'weather' => ['temp' => 71.5, 'wind' => 8], 'tv' => null, 'odds' => ['total' => 8.5, 'spread' => -1.5], 'note' => null,
        ];
        return [
            $g('5', '2026-07-09T23:00Z', 'III', 'JJJ', true),
            $g('6', '2026-07-10T01:00Z', 'KKK', 'LLL', true),
            $g('900', '2026-07-10T17:00Z', 'AAA', 'BBB'),
            $g('40', '2026-07-10T18:00Z', 'OOO', 'PPP'),
            $g('20', '2026-07-10T23:00Z', 'CCC', 'DDD'),
            $g('100', '2026-07-10T23:00Z', 'EEE', 'FFF'),
            $g('300', '2026-07-11T02:00Z', 'GGG', 'HHH'),
            $g('150', '2026-07-11T23:00Z', 'AAA', 'CCC'),
            $g('30', '2026-07-11T23:00Z', 'BBB', 'DDD'),
            $g('700', '2026-07-11T23:30Z', 'MMM', 'NNN'),
        ];
    }

    /** [line, the game it must be tied to or null when it must be dropped whatever is free]. */
    public static function bookLines(): array
    {
        $l = static fn (string $pid, float $line, ?string $gid, string $start, bool $main = true): array => array_filter([
            'g' => 'bat', 'pid' => $pid, 'm' => 'h', 'line' => $line, 'main' => $main,
            'books' => [['b' => 'DraftKings', 'o' => -115, 'u' => -105]], 'open' => ['line' => $line, 'o' => -110, 'u' => -110],
            'gid' => $gid, 'start' => $start, 'history' => [[1783700000, $line, -110, -110]], 'historyBook' => 'DraftKings',
        ], static fn ($v) => $v !== null);
        return [
            [$l('pA', 1.5, '900', '2026-07-10T17:00Z'), '900'],
            [$l('pA', 2.5, '900', '2026-07-10T17:00Z', false), '900'],
            [$l('pB', 0.5, '900', '2026-07-10T17:00Z'), '900'],
            [$l('pO', 1.5, '40', '2026-07-10T18:00Z'), '40'],
            [$l('pC', 1.5, '20', '2026-07-10T23:00Z'), '20'],
            [$l('pE', 1.5, '100', '2026-07-10T23:00Z'), '100'],
            [$l('pG', 1.5, '300', '2026-07-11T02:00Z'), '300'],
            [$l('pA', 1.5, '150', '2026-07-11T23:00Z'), '150'],
            [$l('pB', 1.5, '30', '2026-07-11T23:00Z'), '30'],
            [$l('pI', 0.5, '5', '2026-07-09T23:00Z'), '5'],
            [$l('pK', 0.5, '6', '2026-07-10T01:00Z'), '6'],
            // From the odds feed: no game id. Placed through the player's team and the start time.
            [$l('pA', 3.5, null, '2026-07-10T17:05Z') + ['ev' => 'e900'], '900'],
            [$l('pC', 3.5, null, '2026-07-10T23:00Z') + ['ev' => 'e20'], '20'],
            [$l('pX', 3.5, null, '2026-07-10T17:00Z') + ['ev' => 'e900'], null], // unknown player: cannot be placed
            [$l('pA', 4.5, '99999', '2026-07-10T17:00Z'), '99999'],               // a game that is not on the slate
        ];
    }

    public static function appLines(): array
    {
        $d = static fn (string $pid, string $start, array $teams, string $ev): array => [
            'g' => 'bat', 'pid' => $pid, 'm' => 'h',
            'apps' => [['app' => 'PrizePicks', 'lines' => [0.5, 1.5], 'history' => [[1783700000, 1.5, null, null]]], ['app' => 'Underdog', 'lines' => [1.5]]],
            'start' => $start, 'teams' => $teams, 'ev' => $ev,
        ];
        return [
            [$d('pA', '2026-07-10T17:00:00Z', ['AAA', 'BBB'], 'e900'), '900'],
            [$d('pC', '2026-07-10T23:00:00Z', ['CCC', 'DDD'], 'e20'), '20'],
            [$d('pE', '2026-07-10T23:00:00Z', ['EEE'], 'e100'), '100'],        // the feed matched one team only
            [$d('pB', '2026-07-10T17:00:00Z', [], 'e900'), '900'],             // no teams: the player's team places it
            [$d('pG', '2026-07-11T02:00:00Z', ['GGG', 'HHH'], 'e300'), '300'],
            [$d('pI', '2026-07-09T23:00:00Z', ['III', 'JJJ'], 'e5'), '5'],
            // The feed says the free game, the roster says a team that is not playing then: not shown.
            [$d('pT', '2026-07-10T17:00:00Z', ['AAA', 'BBB'], 'e900'), null],
            // The feed says the free game, the roster says a team in another (locked) game an hour later.
            [$d('pU', '2026-07-10T17:00:00Z', ['AAA', 'BBB'], 'e900'), null],
            [$d('pX', '2026-07-10T17:00:00Z', [], 'e900'), null],              // unknown player, no teams
        ];
    }

    /**
     * The schedule past the slate: who plays whom, nothing else. Free visitors get it whole.
     * 8001 starts before every open slate game and 8002 is alone on its date: if the gate ever
     * counted these as slate games, one of them would become a free game and FREE_1 would change.
     */
    public static function upcoming(): array
    {
        return [
            ['id' => '8001', 'date' => '2026-07-10T16:00Z', 'home' => 'QQQ', 'away' => 'RRR'],
            ['id' => '8002', 'date' => '2026-07-13T23:00Z', 'home' => 'AAA', 'away' => 'CCC'],
        ];
    }

    public static function live(): array
    {
        return [
            'league' => 'mlb', 'generatedAt' => '2026-07-10T12:00:00.000Z', 'state' => 'in-season', 'season' => '2026',
            'slate' => self::slate(),
            'upcoming' => self::upcoming(),
            'next' => null,
            'injuries' => [
                ['id' => 'pC', 'name' => 'Player C', 'team' => 'CCC', 'teamName' => 'C Team', 'pos' => '1B', 'status' => 'Out', 'date' => '2026-07-09T15:00Z', 'note' => 'Hamstring; "day-to-day" / résumé'],
                ['id' => null, 'name' => 'Nobody', 'team' => null, 'teamName' => 'Z Team', 'pos' => 'P', 'status' => 'Questionable', 'date' => '2026-07-09T15:00Z', 'note' => ''],
            ],
            'lines' => [
                'sources' => ['DraftKings (via ESPN)', "pick'em apps (PrizePicks, Underdog)"],
                'updatedAt' => '2026-07-10T12:00:00.000Z',
                'oddsApi' => ['enabled' => true, 'updatedAt' => '2026-07-10T11:00:00.000Z', 'remaining' => 420, 'note' => null],
                'check' => ['pairs' => 10, 'agree' => 10, 'disagree' => 0, 'skipped' => 0],
                'dfs' => array_column(self::appLines(), 0),
                'lines' => array_column(self::bookLines(), 0),
                // A key the gate does not know: free visitors must not get it.
                'altBoard' => [['pid' => 'pC', 'gid' => '20', 'line' => 9.5]],
            ],
            'extraBoard' => [['pid' => 'pC', 'gid' => '20', 'line' => 8.5]],
        ];
    }

    public static function history(): array
    {
        $p = static fn (string $id, string $team): array => ['id' => $id, 'n' => "Player $id", 't' => $team, 'g' => []];
        return [
            'league' => 'mlb', 'season' => '2026', 'state' => 'in-season', 'games' => [],
            'groups' => ['bat' => ['stats' => ['h'], 'players' => [
                $p('pA', 'AAA'), $p('pB', 'BBB'), $p('pC', 'CCC'), $p('pE', 'EEE'), $p('pG', 'GGG'), $p('pI', 'III'), $p('pK', 'KKK'),
                $p('pO', 'OOO'), $p('pT', 'QQQ'), $p('pU', 'OOO'),
            ]]],
        ];
    }

    public static function install(string $dir): void
    {
        mkdir($dir, 0700, true);
        $root = dirname(__DIR__, 2);
        foreach (["$root/private/data", "$root/site/data"] as $cand) {
            $all = true;
            foreach (['meta', 'track', 'linehist', 'nfl', 'nba', 'nfl-live', 'nba-live'] as $n) {
                $all = $all && is_file("$cand/$n.json");
            }
            if ($all) {
                self::$realDir = $cand;
                break;
            }
        }
        $json = static fn (array $v): string => json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (self::$realDir !== null) {
            foreach (['meta', 'track', 'linehist', 'nfl', 'nba', 'nfl-live', 'nba-live'] as $n) {
                copy(self::$realDir . "/$n.json", "$dir/$n.json");
            }
            self::$source = 'real nfl/nba files from ' . self::$realDir . ' + the hand-made mlb slate';
        } else {
            foreach (['nfl', 'nba'] as $lg) {
                file_put_contents("$dir/$lg-live.json", $json(['league' => $lg] + self::live()));
                file_put_contents("$dir/$lg.json", $json(['league' => $lg] + self::history()));
            }
            file_put_contents("$dir/meta.json", $json(['leagues' => ['mlb' => ['ok' => true]], 'generatedAt' => '2026-07-10T12:00:00.000Z']));
            file_put_contents("$dir/track.json", $json(['summary' => ['overall' => ['n' => 0]], 'picks' => []]));
            file_put_contents("$dir/linehist.json", $json(['schema' => 1, 'updatedAt' => '2026-07-10T12:00:00.000Z', 'games' => ['mlb|900' => ['start' => '2026-07-10T17:00Z', 's' => ['bat|pA|h' => ['DraftKings' => ['k' => 'b', 'h' => [[1, 1.5, null, null]], 'ls' => 1]]]]]]));
            self::$source = 'hand-made files only (no real data files found in private/data or site/data)';
        }
        file_put_contents("$dir/mlb-live.json", $json(self::live()));
        file_put_contents("$dir/mlb.json", $json(self::history()));
    }
}
