<?php
declare(strict_types=1);
/**
 * The data gate: api/data.php?f=<name>.
 *
 * The JSON files are never served from disk by the web server. This reads them from
 * <private>/data/ (falling back to site/data/ for local development) and decides what the
 * visitor may see:
 *   meta, track, nfl, nba, mlb   the same for everyone
 *   <league>-live                Premium: the file plus "access". Free: prop lines only for the
 *                                free game(s); the slate, injuries, weather and game odds stay.
 *   linehist                     Premium: the file. Free: the same shape, emptied, "locked": true.
 *
 * The free filter fails closed: a prop line stays only when it is positively tied to a free
 * game, and only keys this code knows are copied. A new key in the pipeline's output reaches
 * free visitors only after it is added to the lists below.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

const SSP_DATA_NAMES = ['meta', 'track', 'linehist', 'nfl', 'nba', 'mlb', 'nfl-live', 'nba-live', 'mlb-live'];
/** Bump when the free filter changes, so cached results from the old rules are not reused. */
const SSP_FILTER_VERSION = 1;
/** Top-level keys of <league>-live.json that free visitors get (lines is filtered, the rest copied). */
const SSP_LIVE_KEYS = ['league', 'generatedAt', 'state', 'season', 'slate', 'next', 'injuries', 'lines'];
/** Keys under "lines" that hold no per-player line and are copied as they are. */
const SSP_LINES_META_KEYS = ['sources', 'updatedAt', 'oddsApi', 'check'];
const SSP_JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION;

/** Where a data file is: the private copy first, then the development copy. Null when neither exists. */
function ssp_data_path(string $name): ?string
{
    foreach ([ssp_private_dir() . '/data', SSP_ROOT . '/site/data'] as $dir) {
        $p = $dir . '/' . $name . '.json';
        if (is_file($p)) {
            return $p;
        }
    }
    return null;
}

/** Order two game ids: numerically when both are numbers, otherwise as text. */
function ssp_game_id_cmp(string $a, string $b): int
{
    if (ctype_digit($a) && ctype_digit($b)) {
        $a = ltrim($a, '0');
        $b = ltrim($b, '0');
        return strlen($a) <=> strlen($b) ?: strcmp($a, $b);
    }
    return strcmp($a, $b);
}

/**
 * The free games of a slate: games are grouped by the US Eastern calendar date of their start;
 * in each group the $perDate earliest are free (same start: the smaller game id first).
 * Returns the ids in slate order.
 */
function ssp_free_game_ids(array $slate, int $perDate): array
{
    if ($perDate <= 0) {
        return [];
    }
    $tz = new DateTimeZone('America/New_York');
    $groups = [];
    foreach ($slate as $g) {
        if (!is_object($g) || !isset($g->id) || !isset($g->date) || !is_string($g->date) || !(is_string($g->id) || is_int($g->id))) {
            continue;
        }
        $ts = strtotime($g->date);
        if ($ts === false) {
            continue;
        }
        $day = (new DateTimeImmutable('@' . $ts))->setTimezone($tz)->format('Y-m-d');
        $groups[$day][] = [$ts, (string) $g->id];
    }
    $free = [];
    foreach ($groups as $list) {
        usort($list, static fn (array $a, array $b): int => $a[0] <=> $b[0] ?: ssp_game_id_cmp($a[1], $b[1]));
        foreach (array_slice($list, 0, $perDate) as $x) {
            $free[$x[1]] = true;
        }
    }
    $out = [];
    foreach ($slate as $g) {
        if (is_object($g) && isset($g->id) && isset($free[(string) $g->id])) {
            $out[] = (string) $g->id;
            unset($free[(string) $g->id]);
        }
    }
    return $out;
}

/** The slate game these teams play within three hours of $start (the pipeline's own rule), or null. */
function ssp_slate_game_id(array $slate, array $teams, mixed $start): ?string
{
    $at = is_string($start) ? strtotime($start) : false;
    if ($at === false || !$teams) {
        return null;
    }
    $best = null;
    $gap = PHP_INT_MAX;
    foreach ($slate as $g) {
        if (!is_object($g) || !isset($g->id) || !is_string($g->date ?? null)) {
            continue;
        }
        foreach ($teams as $t) {
            if ($t !== ($g->home ?? null) && $t !== ($g->away ?? null)) {
                continue 2;
            }
        }
        $ts = strtotime($g->date);
        if ($ts === false) {
            continue;
        }
        $d = abs($ts - $at);
        if ($d <= 3 * 3600 && $d < $gap) {
            $best = (string) $g->id;
            $gap = $d;
        }
    }
    return $best;
}

/**
 * The game a prop line belongs to, or null when that cannot be established.
 * Sportsbook lines carry the game id. Pick'em app lines (and sportsbook lines from the odds
 * feed) carry a start time and sometimes the teams; the player's team comes from the history
 * file. Every way of placing the line must agree on the same game, or the answer is null.
 *
 * @param callable(string,string):?string $teamOf  (group, player id) -> team
 */
function ssp_line_game_id(object $line, array $slate, callable $teamOf): ?string
{
    if (isset($line->gid) && (is_string($line->gid) || is_int($line->gid)) && (string) $line->gid !== '') {
        return (string) $line->gid;
    }
    $found = [];
    $teams = isset($line->teams) && is_array($line->teams) ? array_values(array_filter($line->teams, 'is_string')) : [];
    if ($teams) {
        $found[] = ssp_slate_game_id($slate, $teams, $line->start ?? null);
    }
    $team = isset($line->g, $line->pid) && is_scalar($line->g) && is_scalar($line->pid) ? $teamOf((string) $line->g, (string) $line->pid) : null;
    if ($team !== null) {
        $found[] = ssp_slate_game_id($slate, [$team], $line->start ?? null); // how the page itself places an app line
    }
    if (!$found || in_array(null, $found, true) || count(array_unique($found)) !== 1) {
        return null;
    }
    return $found[0];
}

/**
 * The free version of a decoded <league>-live.json.
 * Returns [filtered object, free game ids, locked game ids].
 */
function ssp_filter_live(object $live, int $perDate, callable $teamOf): array
{
    $slate = isset($live->slate) && is_array($live->slate) ? $live->slate : [];
    $freeIds = ssp_free_game_ids($slate, $perDate);
    $isFree = array_fill_keys($freeIds, true);
    $removedFrom = [];

    $out = new stdClass();
    foreach (array_keys(get_object_vars($live)) as $k) {
        if (in_array($k, SSP_LIVE_KEYS, true)) {
            $out->$k = $k === 'lines' ? null : $live->$k; // lines is replaced below
        }
    }
    if (property_exists($live, 'lines')) {
        $src = is_object($live->lines) ? $live->lines : new stdClass();
        $lines = new stdClass();
        foreach (SSP_LINES_META_KEYS as $k) {
            if (property_exists($src, $k)) {
                $lines->$k = $src->$k;
            }
        }
        foreach (['dfs', 'lines'] as $k) {
            $kept = [];
            foreach (isset($src->$k) && is_array($src->$k) ? $src->$k : [] as $line) {
                $gid = is_object($line) ? ssp_line_game_id($line, $slate, $teamOf) : null;
                if ($gid !== null && isset($isFree[$gid])) {
                    $kept[] = $line;
                } elseif ($gid !== null) {
                    $removedFrom[$gid] = true;
                }
            }
            $lines->$k = $kept;
        }
        // Same key order as the source file.
        $ordered = new stdClass();
        foreach (array_keys(get_object_vars($src)) as $k) {
            if (property_exists($lines, $k)) {
                $ordered->$k = $lines->$k;
            }
        }
        foreach (get_object_vars($lines) as $k => $v) {
            if (!property_exists($ordered, $k)) {
                $ordered->$k = $v;
            }
        }
        $out->lines = $ordered;
    }
    $locked = [];
    foreach ($slate as $g) {
        if (!is_object($g) || !isset($g->id)) {
            continue;
        }
        $id = (string) $g->id;
        $final = !empty($g->final) || ($g->state ?? null) === 'post';
        if (!isset($isFree[$id]) && !$final && isset($removedFrom[$id])) {
            $locked[] = $id;
        }
    }
    $access = new stdClass();
    $access->tier = 'free';
    $access->freeGameIds = $freeIds;
    $access->lockedGameIds = $locked;
    $out->access = $access;
    return [$out, $freeIds, $locked];
}

/** The free version of linehist.json: every collection emptied, plus "locked": true. */
function ssp_filter_linehist(object $hist): object
{
    $out = new stdClass();
    foreach (get_object_vars($hist) as $k => $v) {
        $out->$k = is_object($v) ? new stdClass() : (is_array($v) ? [] : $v);
    }
    $out->locked = true;
    return $out;
}

/** (group, player id) -> team, read from <league>.json only when a line needs it. */
function ssp_team_lookup(string $league): callable
{
    $map = null;
    return static function (string $group, string $pid) use (&$map, $league): ?string {
        if ($map === null) {
            $map = [];
            $path = ssp_data_path($league);
            $h = $path === null ? null : json_decode((string) @file_get_contents($path));
            if (is_object($h) && isset($h->groups) && is_object($h->groups)) {
                foreach (get_object_vars($h->groups) as $g => $grp) {
                    foreach (is_object($grp) && isset($grp->players) && is_array($grp->players) ? $grp->players : [] as $p) {
                        if (is_object($p) && isset($p->id, $p->t) && is_string($p->t)) {
                            $map[$g . ':' . $p->id] = $p->t;
                        }
                    }
                }
            }
        }
        return $map[$group . ':' . $pid] ?? null;
    };
}

/** Build the free body of a file from its raw JSON. Throws when the file is not what it should be. */
function ssp_free_body(string $name, string $raw, int $perDate): string
{
    if ((int) ini_get('memory_limit') > 0 && ssp_bytes((string) ini_get('memory_limit')) < 384 * 1048576) {
        @ini_set('memory_limit', '384M');
    }
    $doc = json_decode($raw, false, 512);
    if (!is_object($doc)) {
        throw new RuntimeException("data file $name is not a JSON object");
    }
    if ($name === 'linehist') {
        $out = ssp_filter_linehist($doc);
    } else {
        [$out] = ssp_filter_live($doc, $perDate, ssp_team_lookup(substr($name, 0, -5)));
    }
    $body = json_encode($out, SSP_JSON_FLAGS);
    if ($body === false) {
        throw new RuntimeException("data file $name could not be re-encoded");
    }
    return $body;
}

function ssp_bytes(string $v): int
{
    $n = (int) $v;
    return match (strtolower(substr(trim($v), -1))) {
        'g' => $n * 1073741824,
        'm' => $n * 1048576,
        'k' => $n * 1024,
        default => $n,
    };
}

/** Premium <league>-live: the exact source text with "access" added as the last key. */
function ssp_premium_body(string $raw): string
{
    $t = rtrim($raw);
    if (!str_starts_with(ltrim($t), '{') || !str_ends_with($t, '}')) {
        throw new RuntimeException('live data file is not a JSON object');
    }
    $inner = rtrim(substr($t, 0, -1));
    return $inner . (str_ends_with($inner, '{') ? '' : ',') . '"access":{"tier":"premium"}}';
}

/** Does If-None-Match name this ETag? */
function ssp_etag_matches(string $etag): bool
{
    $h = (string) ($_SERVER['HTTP_IF_NONE_MATCH'] ?? '');
    if ($h === '') {
        return false;
    }
    foreach (explode(',', $h) as $cand) {
        $cand = trim($cand);
        if ($cand === '*' || $cand === $etag || $cand === 'W/' . $etag) {
            return true;
        }
    }
    return false;
}

/**
 * The cached free body for a source file, building it when needed. The cache key covers the
 * source (path, mtime, size), the free-games setting, the history file and the filter version.
 * Returns [body, key].
 */
function ssp_free_cached(string $name, string $path, $fh, array $stat, int $perDate): array
{
    $dep = [];
    if ($name !== 'linehist') {
        $hp = ssp_data_path(substr($name, 0, -5));
        $hs = $hp === null ? false : @stat($hp);
        $dep = $hs === false ? [] : [$hp, $hs['mtime'], $hs['size']];
    }
    $key = substr(hash('sha256', json_encode([SSP_FILTER_VERSION, $name, $path, $stat['mtime'], $stat['size'], $perDate, $dep])), 0, 24);
    $dir = null;
    try {
        $dir = ssp_private_sub('cache');
    } catch (Throwable $e) {
        ssp_log_exception($e);
    }
    $file = $dir === null ? null : "$dir/$name.free.$key.json";
    if ($file !== null) {
        $hit = @file_get_contents($file);
        if (is_string($hit) && $hit !== '') {
            return [$hit, $key];
        }
    }
    // One builder at a time per file; the others wait and then read the result.
    $lock = $dir === null ? false : @fopen("$dir/$name.lock", 'c');
    if ($lock !== false) {
        flock($lock, LOCK_EX);
    }
    try {
        if ($file !== null) {
            $hit = @file_get_contents($file);
            if (is_string($hit) && $hit !== '') {
                return [$hit, $key];
            }
        }
        $raw = stream_get_contents($fh);
        if ($raw === false) {
            throw new RuntimeException("data file $name could not be read");
        }
        $body = ssp_free_body($name, $raw, $perDate);
        if ($file !== null) {
            // Written whole under a temporary name, then renamed: a reader never sees half a file.
            $tmp = $file . '.' . bin2hex(random_bytes(6)) . '.tmp';
            if (@file_put_contents($tmp, $body) === strlen($body) && @rename($tmp, $file)) {
                foreach (glob("$dir/$name.free.*") ?: [] as $old) {
                    if ($old !== $file && (str_ends_with($old, '.json') || @filemtime($old) < time() - 300)) {
                        @unlink($old);
                    }
                }
            } else {
                @unlink($tmp);
            }
        }
        return [$body, $key];
    } finally {
        if ($lock !== false) {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }
}

function ssp_api_data(): ?array
{
    $method = ssp_require_method('GET', 'HEAD');
    $name = $_GET['f'] ?? null;
    if (!is_string($name) || !in_array($name, SSP_DATA_NAMES, true)) {
        throw new SspApiError('not_found', 'There is no such data file.', 404);
    }
    $path = ssp_data_path($name);
    $fh = $path === null ? false : @fopen($path, 'rb');
    if ($fh === false) {
        throw new SspApiError('not_found', 'That data is not available yet.', 404);
    }
    try {
        $stat = fstat($fh); // the open file, so the bytes sent always match the ETag
        if ($stat === false) {
            throw new RuntimeException("data file $name could not be read");
        }
        $gated = $name === 'linehist' || str_ends_with($name, '-live');
        $premium = $gated && ssp_is_premium(ssp_current_user());
        $stamp = dechex((int) $stat['mtime']) . '-' . dechex((int) $stat['size']);
        $body = null;
        if (!$gated) {
            $etag = '"a-' . $stamp . '"';
        } elseif ($premium) {
            $etag = '"p-' . $stamp . '"';
        } else {
            [$body, $key] = ssp_free_cached($name, $path, $fh, $stat, ssp_free_games());
            $etag = '"f-' . $key . '"';
        }

        $notModified = ssp_etag_matches($etag);
        if (!$notModified && $body === null && $premium && $name !== 'linehist') {
            $raw = stream_get_contents($fh);
            if ($raw === false) {
                throw new RuntimeException("data file $name could not be read");
            }
            $body = ssp_premium_body($raw);
        }
        // Nothing below can fail: the headers go out only once the answer is known.
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        header('Content-Type: application/json');
        header('Cache-Control: private, no-cache');
        header('Vary: Cookie');
        header('ETag: ' . $etag);
        header('X-Content-Type-Options: nosniff');
        if ($notModified) {
            http_response_code(304);
            return null;
        }
        $length = $body === null ? (int) $stat['size'] : strlen($body);
        if (!filter_var(ini_get('zlib.output_compression'), FILTER_VALIDATE_BOOLEAN)) {
            header('Content-Length: ' . $length);
        }
        if ($method === 'HEAD') {
            return null;
        }
        if ($body === null) {
            fpassthru($fh);
        } else {
            echo $body;
        }
        return null;
    } finally {
        fclose($fh);
    }
}
