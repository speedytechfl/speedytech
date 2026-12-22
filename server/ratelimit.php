<?php
declare(strict_types=1);
/**
 * Rate limits, stored in SQLite (table rate_events) so they hold across PHP workers.
 * A "hit" is one row; a limit is "at most N rows for this bucket and subject in the last W seconds".
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

/** The limits, in one place: [max hits, window in seconds]. */
const SSP_LIMITS = [
    'login_pair' => [10, 900],       // failed sign-ins per email from one address
    'login_email' => [100, 900],     // failed sign-ins per email from all addresses together
    'login_ip' => [30, 900],         // failed sign-ins per address
    'register_ip' => [5, 3600],      // account creations per address
    'trial_ip' => [3, 30 * 86400],   // free trials started per address
    'redeem_user' => [10, 3600],     // promo code attempts per account
    'redeem_ip' => [30, 3600],       // promo code attempts per address
    'claim_ip' => [5, 3600],         // admin claim attempts per address
    'password_user' => [10, 900],    // wrong current-password entries per account
    'checkout_user' => [20, 3600],   // checkout / billing-portal sessions per account
    'sync_user' => [6, 300],         // "I just paid" refreshes per account
    'reset_ip' => [20, 3600],        // wrong reset links per address
];

/**
 * Record one hit in each named bucket, unless any of them is already full: then nothing is
 * recorded and null comes back. Check and insert happen under one write lock, so parallel
 * requests cannot slip past a limit. Returns the new row ids (so a successful sign-in can take
 * its own hits back).
 *
 * @param array<string,string> $hits bucket => subject
 * @return int[]|null
 */
function ssp_rate_hit(array $hits): ?array
{
    return ssp_tx(static function () use ($hits): ?array {
        $now = ssp_now();
        foreach ($hits as $bucket => $subject) {
            [$max, $window] = SSP_LIMITS[$bucket];
            $n = (int) ssp_val('SELECT COUNT(*) FROM rate_events WHERE bucket = ? AND subject = ? AND at > ?', [$bucket, $subject, $now - $window]);
            if ($n >= $max) {
                return null;
            }
        }
        $ids = [];
        foreach ($hits as $bucket => $subject) {
            ssp_q('INSERT INTO rate_events (bucket, subject, at, expires_at) VALUES (?, ?, ?, ?)', [$bucket, $subject, $now, $now + SSP_LIMITS[$bucket][1]]);
            $ids[] = (int) ssp_db()->lastInsertId();
        }
        return $ids;
    });
}

/** How many hits a bucket holds right now. */
function ssp_rate_count(string $bucket, string $subject): int
{
    return (int) ssp_val('SELECT COUNT(*) FROM rate_events WHERE bucket = ? AND subject = ? AND at > ?', [$bucket, $subject, ssp_now() - SSP_LIMITS[$bucket][1]]);
}

/** Take back hits recorded by ssp_rate_hit (the attempt turned out to be legitimate). */
function ssp_rate_forget(?array $ids): void
{
    foreach ($ids ?? [] as $id) {
        ssp_q('DELETE FROM rate_events WHERE id = ?', [$id]);
    }
}

/** Seconds until the fullest of these buckets has room again. */
function ssp_rate_retry_after(array $hits): int
{
    $now = ssp_now();
    $wait = 60;
    foreach ($hits as $bucket => $subject) {
        [$max, $window] = SSP_LIMITS[$bucket];
        $rows = ssp_q('SELECT at FROM rate_events WHERE bucket = ? AND subject = ? AND at > ? ORDER BY at DESC LIMIT ?', [$bucket, $subject, $now - $window, $max])->fetchAll(PDO::FETCH_COLUMN);
        if (count($rows) >= $max) {
            $wait = max($wait, (int) end($rows) + $window - $now);
        }
    }
    return $wait;
}

/** Hit the buckets or stop the request with 429 rate_limited. */
function ssp_rate_guard(array $hits, string $what = 'Too many attempts.'): array
{
    $ids = ssp_rate_hit($hits);
    if ($ids === null) {
        $wait = ssp_rate_retry_after($hits);
        $mins = (int) ceil($wait / 60);
        $when = $mins >= 120 ? 'in about ' . (int) round($mins / 60) . ' hours' : ($mins > 1 ? "in about $mins minutes" : 'in a minute');
        throw new SspApiError('rate_limited', "$what Please try again $when.", 429, $wait);
    }
    return $ids;
}
