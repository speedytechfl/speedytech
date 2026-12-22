<?php
declare(strict_types=1);
/**
 * Accounts and sessions: register, sign in, sign out, change password, reset link,
 * delete account, and claiming the first admin.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

// ---------- emails and passwords ----------

/** Trimmed, lower-cased and checked; null when it is not a usable address. */
function ssp_normalize_email(mixed $raw): ?string
{
    if (!is_string($raw)) {
        return null;
    }
    $email = strtolower(trim($raw));
    if ($email === '' || strlen($email) > 254 || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
        return null;
    }
    // Plain addresses only. The quoted form ("..."@host) and address literals (@[1.2.3.4]) are
    // valid on paper and never needed here, and they are the forms that can carry < > " and
    // brackets into the admin page, the legal pages and Stripe.
    if (!preg_match('/^[a-z0-9.!#$%&\'*+\/=?^_`{|}~-]+@[a-z0-9.-]+$/', $email)) {
        return null;
    }
    return $email;
}

function ssp_password_valid(mixed $pw): bool
{
    if (!is_string($pw) || !mb_check_encoding($pw, 'UTF-8')) {
        return false;
    }
    $n = mb_strlen($pw, 'UTF-8');
    return $n >= 8 && $n <= 200;
}

/** Argon2id when this PHP has it (no length cut-off, memory-hard); otherwise PHP's default. */
function ssp_hash_spec(): array
{
    if (defined('PASSWORD_ARGON2ID')) {
        return [PASSWORD_ARGON2ID, ['memory_cost' => 19456, 'time_cost' => 2, 'threads' => 1]];
    }
    return [PASSWORD_DEFAULT, ['cost' => 12]];
}

function ssp_hash_password(string $pw): string
{
    [$algo, $opt] = ssp_hash_spec();
    return password_hash($pw, $algo, $opt);
}

/** A real hash of a random password: verifying against it costs the same as a real account. */
function ssp_dummy_hash(): string
{
    [$algo, $opt] = ssp_hash_spec();
    $h = ssp_setting('dummy_hash');
    if ($h === null || password_needs_rehash($h, $algo, $opt)) {
        $h = ssp_hash_password(bin2hex(random_bytes(24)));
        ssp_set_setting('dummy_hash', $h);
    }
    return $h;
}

/** Check a password against a user row (or burn the same time when there is no such user). */
function ssp_check_password(?array $user, mixed $pw): bool
{
    $candidate = is_string($pw) ? substr($pw, 0, 1024) : '';
    $ok = password_verify($candidate, $user['pass_hash'] ?? ssp_dummy_hash());
    return $ok && $user !== null && ssp_password_valid($pw);
}

// ---------- users ----------

function ssp_user_by_id(int $id): ?array
{
    return ssp_row('SELECT * FROM users WHERE id = ?', [$id]);
}

function ssp_user_by_email(string $email): ?array
{
    return ssp_row('SELECT * FROM users WHERE email = ?', [$email]);
}

function ssp_admin_count(): int
{
    return (int) ssp_val('SELECT COUNT(*) FROM users WHERE is_admin = 1');
}

/**
 * The mark of an email address: HMAC-SHA256 of ssp_mark_address() under a secret that never
 * leaves the database. It lets the tables trial_marks and promo_marks answer "has this person
 * had a trial / used this code before?" after the account is gone, without keeping the address.
 */
function ssp_email_mark(string $email): string
{
    $secret = ssp_setting('mark_secret');
    if ($secret === null || $secret === '') {
        // Made once. If two requests get here together, the first insert wins and both read it.
        ssp_q("INSERT INTO settings (key, value) VALUES ('mark_secret', ?) ON CONFLICT(key) DO NOTHING", [bin2hex(random_bytes(32))]);
        $secret = (string) ssp_settings(true)['mark_secret'];
    }
    return hash_hmac('sha256', ssp_mark_address($email), $secret);
}

// ---------- sessions ----------

/** Sessions kept per account. Signing in once more than this drops the one used longest ago. */
const SSP_MAX_SESSIONS = 20;

/** Per-request memory of who is signed in. */
function &ssp_session_state(): array
{
    static $state = ['loaded' => false, 'user' => null, 'hash' => null];
    return $state;
}

function ssp_set_cookie(string $token, bool $clear = false): void
{
    if (!SSP_WEB || headers_sent()) {
        return;
    }
    setcookie(SSP_COOKIE, $clear ? '' : $token, [
        'expires' => $clear ? 1 : time() + SSP_SESSION_SECONDS,
        'path' => '/',
        'secure' => ssp_is_https(),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

/** The token hash of the session cookie this request carries, or null. */
function ssp_cookie_hash(): ?string
{
    $t = $_COOKIE[SSP_COOKIE] ?? null;
    if (!is_string($t) || !preg_match('/^[0-9a-f]{64}$/', $t)) {
        return null;
    }
    return hash('sha256', $t);
}

/** The signed-in user row, or null. Slides the 30-day expiry forward at most every ten minutes. */
function ssp_current_user(): ?array
{
    $state = &ssp_session_state();
    if ($state['loaded']) {
        return $state['user'];
    }
    $state['loaded'] = true;
    $hash = ssp_cookie_hash();
    if ($hash === null) {
        return null;
    }
    $now = ssp_now();
    $s = ssp_row('SELECT user_id, last_seen_at, expires_at FROM sessions WHERE token_hash = ?', [$hash]);
    if ($s === null || (int) $s['expires_at'] <= $now) {
        return null;
    }
    $user = ssp_user_by_id((int) $s['user_id']);
    if ($user === null) {
        return null;
    }
    if ($now - (int) $s['last_seen_at'] >= 600) {
        ssp_q('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?', [$now, $now + SSP_SESSION_SECONDS, $hash]);
        ssp_q('UPDATE users SET last_seen_at = ? WHERE id = ?', [$now, $user['id']]);
        $user['last_seen_at'] = $now;
        ssp_set_cookie((string) $_COOKIE[SSP_COOKIE]);
    }
    $state['user'] = $user;
    $state['hash'] = $hash;
    return $user;
}

/** Re-read the signed-in user after something about them changed. */
function ssp_reload_user(): ?array
{
    $state = &ssp_session_state();
    if ($state['user'] !== null) {
        $state['user'] = ssp_user_by_id((int) $state['user']['id']);
    }
    return $state['user'];
}

function ssp_require_user(): array
{
    $u = ssp_current_user();
    if ($u === null) {
        throw new SspApiError('not_signed_in', 'Please sign in first.', 401);
    }
    return $u;
}

/** Start a session for this user and send the cookie. Any session this browser had is dropped. */
function ssp_session_start(int $userId): void
{
    $old = ssp_cookie_hash();
    if ($old !== null) {
        ssp_q('DELETE FROM sessions WHERE token_hash = ?', [$old]);
    }
    $token = bin2hex(random_bytes(32));
    $hash = hash('sha256', $token);
    $now = ssp_now();
    ssp_q('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)', [$hash, $userId, $now, $now, $now + SSP_SESSION_SECONDS]);
    // Signing in again and again must not grow the table without end: only the newest stay.
    ssp_q(
        'DELETE FROM sessions WHERE user_id = ? AND token_hash <> ? AND token_hash NOT IN (
            SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash <> ? ORDER BY last_seen_at DESC, created_at DESC LIMIT ?)',
        [$userId, $hash, $userId, $hash, SSP_MAX_SESSIONS - 1]
    );
    ssp_q('UPDATE users SET last_seen_at = ? WHERE id = ?', [$now, $userId]);
    ssp_set_cookie($token);
    $state = &ssp_session_state();
    $state = ['loaded' => true, 'user' => ssp_user_by_id($userId), 'hash' => $hash];
}

function ssp_session_end(): void
{
    $hash = ssp_cookie_hash();
    if ($hash !== null) {
        ssp_q('DELETE FROM sessions WHERE token_hash = ?', [$hash]);
    }
    ssp_set_cookie('', true);
    $state = &ssp_session_state();
    $state = ['loaded' => true, 'user' => null, 'hash' => null];
}

// ---------- endpoints ----------

function ssp_api_register(): array
{
    $b = ssp_post_json();
    $email = ssp_normalize_email($b['email'] ?? null);
    if ($email === null) {
        throw new SspApiError('invalid_email', 'Enter a valid email address.', 400);
    }
    $pw = $b['password'] ?? null;
    if (!ssp_password_valid($pw)) {
        throw new SspApiError('weak_password', 'Choose a password of at least 8 characters (200 at most).', 400);
    }
    $ip = ssp_ip_key();
    ssp_rate_guard(['register_ip' => $ip], 'Too many accounts were created from this connection.');
    $hash = ssp_hash_password($pw); // slow on purpose; done before the write lock is taken
    $trialDays = ssp_trial_days();
    $mark = ssp_email_mark($email);

    [$id, $trial] = ssp_tx(static function () use ($email, $hash, $ip, $trialDays, $mark): array {
        if (ssp_val('SELECT 1 FROM users WHERE email = ?', [$email]) !== null) {
            throw new SspApiError('email_taken', 'An account with that email already exists. Sign in instead.', 409);
        }
        $now = ssp_now();
        // One trial per person: an address that had one before (also as a deleted account, with
        // a +tag, or as another spelling of the same Gmail box) gets the account without a trial.
        // And at most three trial starts per connection in 30 days.
        $hadTrial = ssp_val('SELECT 1 FROM trial_marks WHERE mark = ?', [$mark]) !== null;
        $trial = $trialDays > 0 && !$hadTrial && ssp_rate_hit(['trial_ip' => $ip]) !== null;
        if ($trial) {
            ssp_q('INSERT OR IGNORE INTO trial_marks (mark) VALUES (?)', [$mark]);
        }
        ssp_q(
            'INSERT INTO users (email, pass_hash, created_at, last_seen_at, trial_started_at, trial_until) VALUES (?, ?, ?, ?, ?, ?)',
            [$email, $hash, $now, $now, $trial ? $now : null, $trial ? $now + $trialDays * 86400 : null]
        );
        return [(int) ssp_db()->lastInsertId(), $trial];
    });

    ssp_session_start($id);
    return ssp_me_body(ssp_current_user()) + ['trialStarted' => $trial];
}

function ssp_api_login(): array
{
    $b = ssp_post_json();
    $rawEmail = is_string($b['email'] ?? null) ? strtolower(trim(substr($b['email'], 0, 400))) : '';
    $email = ssp_normalize_email($rawEmail);
    // Wrong passwords are counted three ways: per email from one connection (10), per connection
    // (30), and per email from everywhere (100). The first stops a guesser without locking the
    // owner out, who signs in from another connection; the last caps a guesser with many.
    $who = substr(hash('sha256', $rawEmail), 0, 32);
    $ip = ssp_ip_key();
    $hits = ['login_pair' => $who . '|' . $ip, 'login_ip' => $ip, 'login_email' => $who];
    // Each attempt is counted before the password is checked and taken back when it was right,
    // so parallel guesses cannot outrun the limit.
    $ids = ssp_rate_guard($hits, 'Too many sign-in attempts.');
    $user = $email === null ? null : ssp_user_by_email($email);
    $pw = $b['password'] ?? null;
    if (!ssp_check_password($user, $pw)) {
        throw new SspApiError('bad_credentials', 'That email and password do not match.', 401);
    }
    ssp_rate_forget($ids);
    // A right password clears this connection's own failures for the email, nothing wider.
    ssp_q('DELETE FROM rate_events WHERE bucket = ? AND subject = ?', ['login_pair', $hits['login_pair']]);
    [$algo, $opt] = ssp_hash_spec();
    if (password_needs_rehash($user['pass_hash'], $algo, $opt)) {
        ssp_q('UPDATE users SET pass_hash = ? WHERE id = ?', [ssp_hash_password($pw), $user['id']]);
    }
    ssp_session_start((int) $user['id']);
    return ssp_me_body(ssp_current_user());
}

function ssp_api_logout(): array
{
    ssp_post_json();
    ssp_session_end();
    return ['ok' => true];
}

/** Check the signed-in user's current password; wrong entries are limited per account. */
function ssp_confirm_password(array $user, mixed $pw): void
{
    $ids = ssp_rate_guard(['password_user' => (string) $user['id']], 'Too many wrong passwords.');
    if (!ssp_check_password($user, $pw)) {
        // 403, not 401: the visitor is signed in; only this confirmation failed.
        throw new SspApiError('bad_credentials', 'That is not your current password.', 403);
    }
    ssp_rate_forget($ids);
}

function ssp_api_password(): array
{
    $b = ssp_post_json();
    $user = ssp_require_user();
    ssp_confirm_password($user, $b['current'] ?? null);
    $pw = $b['password'] ?? null;
    if (!ssp_password_valid($pw)) {
        throw new SspApiError('weak_password', 'Choose a password of at least 8 characters (200 at most).', 400);
    }
    $hash = ssp_hash_password($pw);
    $keep = ssp_session_state()['hash'];
    ssp_tx(static function () use ($user, $hash, $keep): void {
        ssp_q('UPDATE users SET pass_hash = ? WHERE id = ?', [$hash, $user['id']]);
        ssp_q('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [$user['id'], (string) $keep]);
        ssp_q('UPDATE reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL', [ssp_now(), $user['id']]);
    });
    return ['ok' => true];
}

function ssp_api_reset(): array
{
    $b = ssp_post_json();
    $token = $b['token'] ?? null;
    $bad = new SspApiError('bad_token', 'This reset link is not valid any more. Ask for a new one.', 400);
    $ip = ssp_ip_key();
    $ids = ssp_rate_guard(['reset_ip' => $ip], 'Too many attempts.');
    if (!is_string($token) || !preg_match('/^[0-9a-f]{64}$/', $token)) {
        throw $bad;
    }
    $hash = hash('sha256', $token);
    $now = ssp_now();
    $row = ssp_row('SELECT user_id FROM reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', [$hash, $now]);
    if ($row === null) {
        throw $bad;
    }
    ssp_rate_forget($ids);
    $pw = $b['password'] ?? null;
    if (!ssp_password_valid($pw)) {
        throw new SspApiError('weak_password', 'Choose a password of at least 8 characters (200 at most).', 400);
    }
    $passHash = ssp_hash_password($pw);
    $userId = (int) $row['user_id'];
    ssp_tx(static function () use ($hash, $now, $userId, $passHash, $bad): void {
        // The link works once: only the request that flips used_at goes on.
        $st = ssp_q('UPDATE reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', [$now, $hash, $now]);
        if ($st->rowCount() !== 1) {
            throw $bad;
        }
        ssp_q('UPDATE users SET pass_hash = ? WHERE id = ?', [$passHash, $userId]);
        ssp_q('DELETE FROM sessions WHERE user_id = ?', [$userId]);
        ssp_q('UPDATE reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL', [$now, $userId]);
    });
    ssp_session_start($userId);
    return ssp_me_body(ssp_current_user());
}

/**
 * Remove an account for good. Any Stripe subscription is cancelled first; when that cannot be
 * confirmed the account stays, so nobody keeps being charged for an account that is gone.
 */
function ssp_delete_user(array $user): void
{
    if ((int) $user['is_admin'] === 1 && ssp_admin_count() <= 1) {
        throw new SspApiError('last_admin', 'This is the only admin account. Make another account an admin first.', 409);
    }
    ssp_stripe_cancel_for_user($user);
    // Sessions, redemptions and reset links go with the user (ON DELETE CASCADE).
    ssp_q('DELETE FROM users WHERE id = ?', [$user['id']]);
}

function ssp_api_account(): array
{
    $b = ssp_post_json();
    $user = ssp_require_user();
    if (($b['action'] ?? null) !== 'delete') {
        throw new SspApiError('bad_request', 'Unknown action.', 400);
    }
    ssp_confirm_password($user, $b['password'] ?? null);
    ssp_delete_user($user);
    ssp_session_end();
    return ['ok' => true];
}

/** Whether "become the first admin" is on offer: nobody is admin yet and a claim code is installed. */
function ssp_claim_open(): bool
{
    return ssp_setting('claim_hash') !== null && ssp_admin_count() === 0;
}

function ssp_api_claim(): array
{
    $b = ssp_post_json();
    $user = ssp_require_user();
    if (!ssp_claim_open()) {
        throw new SspApiError('claim_closed', 'The admin account has already been set up.', 409);
    }
    $ids = ssp_rate_guard(['claim_ip' => ssp_ip_key()], 'Too many attempts.');
    $code = is_string($b['code'] ?? null) ? trim(substr($b['code'], 0, 512)) : '';
    $stored = (string) ssp_setting('claim_hash');
    if ($code === '' || !hash_equals($stored, hash('sha256', $code))) {
        throw new SspApiError('bad_code', 'That code is not right.', 403);
    }
    ssp_tx(static function () use ($user, $stored): void {
        // Re-checked under the write lock: exactly one account can win.
        if (ssp_admin_count() !== 0 || !hash_equals($stored, (string) ssp_val("SELECT value FROM settings WHERE key = 'claim_hash'"))) {
            throw new SspApiError('claim_closed', 'The admin account has already been set up.', 409);
        }
        ssp_q('UPDATE users SET is_admin = 1 WHERE id = ?', [$user['id']]);
        ssp_q("DELETE FROM settings WHERE key = 'claim_hash'");
    });
    ssp_settings(true);
    ssp_site_origin_learn(); // the address the owner used is the site's address from now on
    ssp_rate_forget($ids);
    return ssp_me_body(ssp_reload_user());
}
