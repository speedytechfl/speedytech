<?php
declare(strict_types=1);
/**
 * Promo codes.
 *   days      adds N days of Premium, counted from the later of now and the current comp end
 *   lifetime  Premium for good
 *   discount  remembered on the account and applied as a Stripe coupon at the next Checkout
 * Each code can have a redemption cap and an expiry; one redemption per account per code.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

/** Upper-cased code when it has the right shape (A-Z, 0-9, dashes, 4 to 32 characters), else null. */
function ssp_normalize_code(mixed $raw): ?string
{
    if (!is_string($raw)) {
        return null;
    }
    $code = strtoupper(trim($raw));
    return preg_match('/^[A-Z0-9-]{4,32}$/', $code) ? $code : null;
}

/** What a code gives, in words. */
function ssp_code_label(array $code): string
{
    switch ($code['kind']) {
        case 'days':
            $d = (int) $code['days'];
            return $d === 1 ? '1 day of Premium' : "$d days of Premium";
        case 'lifetime':
            return 'Lifetime Premium';
        default:
            $m = (int) $code['months'];
            $pct = (int) $code['percent_off'] . '% off';
            if ($m === 0) {
                return "$pct every month";
            }
            return $m === 1 ? "$pct your first month" : "$pct your first $m months";
    }
}

/** A code row in the shape the admin page gets. */
function ssp_code_json(array $c): array
{
    return [
        'id' => (int) $c['id'],
        'code' => (string) $c['code'],
        'kind' => (string) $c['kind'],
        'days' => $c['days'] === null ? null : (int) $c['days'],
        'percentOff' => $c['percent_off'] === null ? null : (int) $c['percent_off'],
        'months' => $c['months'] === null ? null : (int) $c['months'],
        'maxRedemptions' => $c['max_redemptions'] === null ? null : (int) $c['max_redemptions'],
        'redeemed' => (int) $c['redeemed'],
        'expiresAt' => ssp_iso($c['expires_at']),
        'active' => (int) $c['active'] === 1,
        'note' => $c['note'],
        'createdAt' => ssp_iso($c['created_at']),
    ];
}

/**
 * Redeem a code for a user. Everything happens under one write lock:
 *   - the counter only moves while it is below the cap (so parallel requests cannot over-redeem),
 *   - the UNIQUE (code_id, user_id) row makes a second redemption by the same account impossible,
 *   - the (code_id, mark) row does the same for the person behind the account (see ssp_email_mark).
 * Returns the code row.
 */
function ssp_redeem(int $userId, string $code): array
{
    return ssp_tx(static function () use ($userId, $code): array {
        $now = ssp_now();
        $email = ssp_val('SELECT email FROM users WHERE id = ?', [$userId]);
        if (!is_string($email)) {
            throw new SspApiError('not_signed_in', 'Please sign in first.', 401);
        }
        $mark = ssp_email_mark($email);
        $c = ssp_row('SELECT * FROM promo_codes WHERE code = ?', [$code]);
        if ($c === null || (int) $c['active'] !== 1) {
            throw new SspApiError('bad_code', 'That code is not valid.', 404);
        }
        // Once per account, and once per person: the mark also remembers an account that was
        // deleted and made again, and other spellings of the same address.
        if (ssp_val('SELECT 1 FROM redemptions WHERE code_id = ? AND user_id = ?', [$c['id'], $userId]) !== null
            || ssp_val('SELECT 1 FROM promo_marks WHERE code_id = ? AND mark = ?', [$c['id'], $mark]) !== null) {
            throw new SspApiError('already_redeemed', 'You have already used that code.', 409);
        }
        if ($c['expires_at'] !== null && (int) $c['expires_at'] <= $now) {
            throw new SspApiError('code_expired', 'That code has expired.', 409);
        }
        $st = ssp_q('UPDATE promo_codes SET redeemed = redeemed + 1 WHERE id = ? AND (max_redemptions IS NULL OR redeemed < max_redemptions)', [$c['id']]);
        if ($st->rowCount() !== 1) {
            throw new SspApiError('code_used_up', 'That code has been used the maximum number of times.', 409);
        }
        ssp_q('INSERT INTO redemptions (code_id, user_id, redeemed_at) VALUES (?, ?, ?)', [$c['id'], $userId, $now]);
        ssp_q('INSERT OR IGNORE INTO promo_marks (code_id, mark) VALUES (?, ?)', [$c['id'], $mark]);
        if ($c['kind'] === 'days') {
            ssp_q('UPDATE users SET comp_until = MAX(COALESCE(comp_until, 0), ?) + ? WHERE id = ?', [$now, (int) $c['days'] * 86400, $userId]);
        } elseif ($c['kind'] === 'lifetime') {
            ssp_q('UPDATE users SET lifetime = 1 WHERE id = ?', [$userId]);
        } else {
            ssp_q('UPDATE users SET pending_code_id = ? WHERE id = ?', [$c['id'], $userId]);
        }
        return $c;
    });
}

function ssp_api_redeem(): array
{
    $b = ssp_post_json();
    $user = ssp_require_user();
    ssp_rate_guard(['redeem_user' => (string) $user['id'], 'redeem_ip' => ssp_ip_key()], 'Too many codes tried.');
    $code = ssp_normalize_code($b['code'] ?? null);
    if ($code === null) {
        throw new SspApiError('bad_code', 'That code is not valid.', 404);
    }
    $c = ssp_redeem((int) $user['id'], $code);
    return [
        'ok' => true,
        'applied' => ['kind' => $c['kind'], 'label' => ssp_code_label($c)],
        'me' => ssp_me_body(ssp_reload_user()),
    ];
}

/** A random code nobody can guess: XXXXX-XXXXX from letters and digits that are hard to mix up. */
function ssp_generate_code(): string
{
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    $out = '';
    for ($i = 0; $i < 10; $i++) {
        $out .= $alphabet[random_int(0, strlen($alphabet) - 1)] . ($i === 4 ? '-' : '');
    }
    return $out;
}

/** An expiry given by the admin page: null, or an ISO date/time (UTC when it names no zone). */
function ssp_parse_time(mixed $v): ?int
{
    if ($v === null || $v === '') {
        return null;
    }
    if (!is_string($v) || strlen($v) > 40 || !preg_match('/^\d{4}-\d{2}-\d{2}/', $v)) {
        throw new SspApiError('bad_request', 'The expiry date is not a date.', 400);
    }
    try {
        $t = (new DateTimeImmutable($v, new DateTimeZone('UTC')))->getTimestamp();
    } catch (Throwable $e) {
        throw new SspApiError('bad_request', 'The expiry date is not a date.', 400);
    }
    if ($t < 0 || $t > 4102444800) { // year 2100
        throw new SspApiError('bad_request', 'The expiry date is out of range.', 400);
    }
    return $t;
}

function ssp_parse_max_redemptions(mixed $v): ?int
{
    if ($v === null || $v === '') {
        return null;
    }
    $n = ssp_int($v);
    if ($n === null || $n < 1 || $n > 1000000) {
        throw new SspApiError('bad_request', 'The redemption limit must be a whole number from 1 to 1,000,000, or empty for no limit.', 400);
    }
    return $n;
}

function ssp_parse_note(mixed $v): ?string
{
    if ($v === null || $v === '') {
        return null;
    }
    if (!is_string($v) || !mb_check_encoding($v, 'UTF-8') || mb_strlen($v, 'UTF-8') > 200) {
        throw new SspApiError('bad_request', 'The note can be 200 characters at most.', 400);
    }
    return $v;
}

/** Admin: create a code from the request body. */
function ssp_code_create(array $b): array
{
    $kind = $b['kind'] ?? null;
    if (!in_array($kind, ['days', 'lifetime', 'discount'], true)) {
        throw new SspApiError('bad_request', 'Choose what the code gives: days, lifetime or discount.', 400);
    }
    $days = $percent = $months = null;
    if ($kind === 'days') {
        $days = ssp_int($b['days'] ?? null);
        if ($days === null || $days < 1 || $days > 3650) {
            throw new SspApiError('bad_request', 'Days must be a whole number from 1 to 3650.', 400);
        }
    } elseif ($kind === 'discount') {
        $percent = ssp_int($b['percentOff'] ?? null);
        $months = ssp_int($b['months'] ?? null);
        if ($percent === null || $percent < 1 || $percent > 100) {
            throw new SspApiError('bad_request', 'Percent off must be a whole number from 1 to 100.', 400);
        }
        if ($months === null || $months < 0 || $months > 12) {
            throw new SspApiError('bad_request', 'Months must be 1 to 12, or 0 for every month.', 400);
        }
    }
    $max = ssp_parse_max_redemptions($b['maxRedemptions'] ?? null);
    $expires = ssp_parse_time($b['expiresAt'] ?? null);
    $note = ssp_parse_note($b['note'] ?? null);
    $given = $b['code'] ?? null;
    $auto = $given === null || $given === '';
    $code = $auto ? ssp_generate_code() : ssp_normalize_code($given);
    if ($code === null) {
        throw new SspApiError('bad_request', 'A code is 4 to 32 characters: letters, digits and dashes.', 400);
    }
    for ($try = 0; ; $try++) {
        try {
            ssp_q(
                'INSERT INTO promo_codes (code, kind, days, percent_off, months, max_redemptions, expires_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [$code, $kind, $days, $percent, $months, $max, $expires, $note, ssp_now()]
            );
            break;
        } catch (PDOException $e) {
            if ((string) $e->getCode() !== '23000') {
                throw $e;
            }
            if (!$auto || $try >= 5) {
                throw new SspApiError('code_exists', 'A code with that name already exists.', 409);
            }
            $code = ssp_generate_code();
        }
    }
    return ssp_row('SELECT * FROM promo_codes WHERE id = ?', [(int) ssp_db()->lastInsertId()]);
}

/** Admin: change a code. Only the fields present in the body change. */
function ssp_code_update(array $b): array
{
    $id = ssp_int($b['id'] ?? null);
    $c = $id === null ? null : ssp_row('SELECT * FROM promo_codes WHERE id = ?', [$id]);
    if ($c === null) {
        throw new SspApiError('not_found', 'That code does not exist.', 404);
    }
    if (array_key_exists('active', $b)) {
        if (!is_bool($b['active'])) {
            throw new SspApiError('bad_request', 'Active must be true or false.', 400);
        }
        ssp_q('UPDATE promo_codes SET active = ? WHERE id = ?', [$b['active'] ? 1 : 0, $id]);
    }
    if (array_key_exists('maxRedemptions', $b)) {
        ssp_q('UPDATE promo_codes SET max_redemptions = ? WHERE id = ?', [ssp_parse_max_redemptions($b['maxRedemptions']), $id]);
    }
    if (array_key_exists('expiresAt', $b)) {
        ssp_q('UPDATE promo_codes SET expires_at = ? WHERE id = ?', [ssp_parse_time($b['expiresAt']), $id]);
    }
    if (array_key_exists('note', $b)) {
        ssp_q('UPDATE promo_codes SET note = ? WHERE id = ?', [ssp_parse_note($b['note']), $id]);
    }
    return ssp_row('SELECT * FROM promo_codes WHERE id = ?', [$id]);
}
