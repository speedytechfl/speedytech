<?php
declare(strict_types=1);
/**
 * Speedy Sports Props: server bootstrap.
 *
 * Every file under site/api/ starts by requiring this file. It sets safe error handling,
 * finds the private directory, opens the SQLite database on first use (creating the schema
 * when needed) and defines the small helpers the other server files share.
 *
 * Nothing in here holds a secret: keys and settings live only in the database.
 */

// Requested directly through a web server: pretend it does not exist.
if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}
if (defined('SSP_ROOT')) {
    return;
}

define('SSP_ROOT', dirname(__DIR__));
define('SSP_WEB', PHP_SAPI !== 'cli');
const SSP_SCHEMA_VERSION = 2;
const SSP_COOKIE = 'ssp_s';
const SSP_SESSION_SECONDS = 30 * 86400;
const SSP_BODY_CAP = 65536;

error_reporting(E_ALL);
ini_set('display_errors', '0');
ini_set('display_startup_errors', '0');
ini_set('html_errors', '0');
ini_set('log_errors', '1');
date_default_timezone_set('UTC');
umask(0077); // everything this code creates is private to the site user

/** An error the caller should see: becomes { ok:false, error:{ code, message } } with this status. */
final class SspApiError extends RuntimeException
{
    public function __construct(public string $errCode, string $message, public int $status = 400, public ?int $retryAfter = null)
    {
        parent::__construct($message);
    }
}

// ---------- private directory ----------

/** Where the database, logs, data files and cache live. Never inside the web root. */
function ssp_private_dir(): string
{
    static $dir = null;
    if ($dir !== null) {
        return $dir;
    }
    $env = getenv('SSP_PRIVATE_DIR');
    $path = is_string($env) && $env !== '' ? $env : SSP_ROOT . '/private';
    if (!is_dir($path) && !@mkdir($path, 0700, true) && !is_dir($path)) {
        throw new RuntimeException('private directory cannot be created');
    }
    $real = realpath($path);
    if ($real === false) {
        throw new RuntimeException('private directory cannot be resolved');
    }
    return $dir = $real;
}

/** A sub-directory of the private directory, created on first use. */
function ssp_private_sub(string $name): string
{
    $path = ssp_private_dir() . '/' . $name;
    if (!is_dir($path) && !@mkdir($path, 0700, true) && !is_dir($path)) {
        throw new RuntimeException("private/$name cannot be created");
    }
    return $path;
}

// ---------- errors never reach the visitor ----------

try {
    ini_set('error_log', ssp_private_dir() . '/php-error.log');
} catch (Throwable $e) {
    // No private directory: errors go to the server's own log; every endpoint will answer 500.
}

function ssp_log(string $line): void
{
    error_log('[ssp] ' . $line);
}

function ssp_log_exception(Throwable $e): void
{
    ssp_log(get_class($e) . ': ' . $e->getMessage() . ' at ' . basename($e->getFile()) . ':' . $e->getLine());
}

set_error_handler(static function (int $no, string $str, string $file = '', int $line = 0): bool {
    if (error_reporting() & $no) {
        ssp_log("php[$no] $str at " . basename($file) . ":$line");
    }
    return true; // never printed
});

set_exception_handler(static function (Throwable $e): void {
    ssp_log_exception($e);
    if (SSP_WEB) {
        ssp_send_json(['ok' => false, 'error' => ['code' => 'server_error', 'message' => 'Something went wrong on our side. Please try again.']], 500);
    }
});

register_shutdown_function(static function (): void {
    $e = error_get_last();
    if ($e !== null && in_array($e['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR], true)) {
        ssp_log('fatal: ' . $e['message'] . ' at ' . basename($e['file']) . ':' . $e['line']);
        if (SSP_WEB && !headers_sent()) {
            ssp_send_json(['ok' => false, 'error' => ['code' => 'server_error', 'message' => 'Something went wrong on our side. Please try again.']], 500);
        }
    }
});

if (SSP_WEB) {
    ob_start(); // stray output can never come before the headers
    header('X-Content-Type-Options: nosniff');
    header_remove('X-Powered-By');
}

// ---------- clock ----------

/**
 * True only for the automated tests: SSP_TEST_MODE=1 in the real process environment of the
 * command-line or built-in development server. PHP-FPM never qualifies, and nothing a request
 * sends (headers, query, body, cookies) can switch it on.
 */
function ssp_test_mode(): bool
{
    static $on = null;
    if ($on === null) {
        $on = in_array(PHP_SAPI, ['cli', 'cli-server'], true) && getenv('SSP_TEST_MODE', true) === '1';
    }
    return $on;
}

/** Now, in epoch seconds (UTC). The tests can shift it with the file <private>/test-clock. */
function ssp_now(): int
{
    static $offset = null;
    if ($offset === null) {
        $offset = 0;
        if (ssp_test_mode()) {
            $raw = @file_get_contents(ssp_private_dir() . '/test-clock');
            if (is_string($raw) && preg_match('/^-?\d{1,10}$/', trim($raw))) {
                $offset = (int) trim($raw);
            }
        }
    }
    return time() + $offset;
}

function ssp_iso(mixed $t): ?string
{
    return $t === null || $t === '' ? null : gmdate('Y-m-d\TH:i:s\Z', (int) $t);
}

// ---------- database ----------

function ssp_db(): PDO
{
    static $pdo = null;
    if ($pdo !== null) {
        return $pdo;
    }
    $db = new PDO('sqlite:' . ssp_private_dir() . '/ssp.sqlite', null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_TIMEOUT => 5,
    ]);
    $db->exec('PRAGMA busy_timeout = 5000');
    $db->exec('PRAGMA foreign_keys = ON');
    $db->exec('PRAGMA synchronous = NORMAL');
    $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($version < SSP_SCHEMA_VERSION) {
        ssp_migrate($db, $version);
    }
    return $pdo = $db;
}

/**
 * The form of an email address that decides "is this the same person again": the lower-cased
 * address without a +tag in the name part; for Gmail also without dots, and googlemail.com
 * counted as gmail.com (all of those reach the same mailbox). Only ever stored as a keyed hash.
 */
function ssp_mark_address(string $email): string
{
    $email = strtolower(trim($email));
    $at = strrpos($email, '@');
    if ($at === false) {
        return $email;
    }
    $local = substr($email, 0, $at);
    $domain = substr($email, $at + 1);
    $plus = strpos($local, '+');
    if ($plus !== false && $plus > 0) {
        $local = substr($local, 0, $plus);
    }
    if ($domain === 'gmail.com' || $domain === 'googlemail.com') {
        $domain = 'gmail.com';
        $undotted = str_replace('.', '', $local);
        $local = $undotted === '' ? $local : $undotted;
    }
    return $local . '@' . $domain;
}

/** Bring the schema up to SSP_SCHEMA_VERSION. Later versions add an `if ($v < n)` block. */
function ssp_migrate(PDO $db, int $from): void
{
    if ($from === 0) {
        $db->exec('PRAGMA journal_mode = WAL'); // cannot be changed inside a transaction
    }
    $db->exec('BEGIN IMMEDIATE');
    try {
        $v = (int) $db->query('PRAGMA user_version')->fetchColumn(); // another request may have won the race
        if ($v < 1) {
            $db->exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
            $db->exec('CREATE TABLE promo_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL CHECK (kind IN (\'days\', \'lifetime\', \'discount\')),
                days INTEGER,
                percent_off INTEGER,
                months INTEGER,
                max_redemptions INTEGER,
                redeemed INTEGER NOT NULL DEFAULT 0,
                expires_at INTEGER,
                active INTEGER NOT NULL DEFAULT 1,
                note TEXT,
                stripe_coupon_id TEXT,
                created_at INTEGER NOT NULL
            )');
            // AUTOINCREMENT: the id of a deleted account is never given to a new one
            // (Stripe objects carry the user id in their metadata).
            $db->exec('CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL UNIQUE,
                pass_hash TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                last_seen_at INTEGER,
                trial_started_at INTEGER,
                trial_until INTEGER,
                comp_until INTEGER,
                lifetime INTEGER NOT NULL DEFAULT 0,
                pending_code_id INTEGER REFERENCES promo_codes(id) ON DELETE SET NULL,
                stripe_customer_id TEXT,
                stripe_subscription_id TEXT,
                stripe_checkout_id TEXT,
                sub_status TEXT,
                sub_period_end INTEGER,
                sub_cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
                sub_price_cents INTEGER,
                sub_event_at INTEGER,
                sub_synced_at INTEGER
            )');
            $db->exec('CREATE INDEX users_customer ON users (stripe_customer_id)');
            $db->exec('CREATE INDEX users_subscription ON users (stripe_subscription_id)');
            $db->exec('CREATE TABLE sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                last_seen_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            ) WITHOUT ROWID');
            $db->exec('CREATE INDEX sessions_user ON sessions (user_id)');
            $db->exec('CREATE INDEX sessions_expiry ON sessions (expires_at)');
            $db->exec('CREATE TABLE redemptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code_id INTEGER NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                redeemed_at INTEGER NOT NULL,
                UNIQUE (code_id, user_id)
            )');
            $db->exec('CREATE INDEX redemptions_user ON redemptions (user_id)');
            $db->exec('CREATE TABLE rate_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                bucket TEXT NOT NULL,
                subject TEXT NOT NULL,
                at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            )');
            $db->exec('CREATE INDEX rate_lookup ON rate_events (bucket, subject, at)');
            $db->exec('CREATE INDEX rate_expiry ON rate_events (expires_at)');
            $db->exec('CREATE TABLE stripe_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, received_at INTEGER NOT NULL) WITHOUT ROWID');
            $db->exec('CREATE TABLE reset_tokens (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                used_at INTEGER
            ) WITHOUT ROWID');
            $db->exec('CREATE INDEX reset_user ON reset_tokens (user_id)');
        }
        if ($v < 2) {
            // Who already had a free trial, and who already used which promo code, kept apart from
            // the accounts so the answer outlives a deleted account. Each row is only a keyed hash
            // (HMAC-SHA256) of an email address; see ssp_email_mark() in auth.php.
            $db->exec('CREATE TABLE trial_marks (mark TEXT PRIMARY KEY) WITHOUT ROWID');
            $db->exec('CREATE TABLE promo_marks (
                code_id INTEGER NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
                mark TEXT NOT NULL,
                PRIMARY KEY (code_id, mark)
            ) WITHOUT ROWID');
            if ($v === 1) {
                // Accounts made before this version: record what they have used so far.
                $secret = $db->query("SELECT value FROM settings WHERE key = 'mark_secret'")->fetchColumn();
                if (!is_string($secret) || $secret === '') {
                    $secret = bin2hex(random_bytes(32));
                    $db->prepare("INSERT INTO settings (key, value) VALUES ('mark_secret', ?)")->execute([$secret]);
                }
                $trial = $db->prepare('INSERT OR IGNORE INTO trial_marks (mark) VALUES (?)');
                foreach ($db->query('SELECT email FROM users WHERE trial_started_at IS NOT NULL')->fetchAll(PDO::FETCH_COLUMN) as $email) {
                    $trial->execute([hash_hmac('sha256', ssp_mark_address((string) $email), $secret)]);
                }
                $promo = $db->prepare('INSERT OR IGNORE INTO promo_marks (code_id, mark) VALUES (?, ?)');
                foreach ($db->query('SELECT r.code_id, u.email FROM redemptions r JOIN users u ON u.id = r.user_id')->fetchAll() as $r) {
                    $promo->execute([(int) $r['code_id'], hash_hmac('sha256', ssp_mark_address((string) $r['email']), $secret)]);
                }
            }
        }
        $db->exec("INSERT INTO settings (key, value) VALUES ('schema_version', '" . SSP_SCHEMA_VERSION . "') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
        $db->exec('PRAGMA user_version = ' . SSP_SCHEMA_VERSION);
        $db->exec('COMMIT');
    } catch (Throwable $e) {
        try {
            $db->exec('ROLLBACK');
        } catch (Throwable $ignored) {
        }
        throw $e;
    }
}

/** Run a prepared statement. Every query in the code base goes through here. */
function ssp_q(string $sql, array $params = []): PDOStatement
{
    $st = ssp_db()->prepare($sql);
    $i = 0;
    foreach ($params as $v) {
        // Bound with their own type: a number stays a number inside SQL expressions such as MAX().
        $type = match (true) {
            $v === null => PDO::PARAM_NULL,
            is_int($v), is_bool($v) => PDO::PARAM_INT,
            default => PDO::PARAM_STR,
        };
        $st->bindValue(++$i, is_bool($v) ? (int) $v : (is_float($v) ? (string) $v : $v), $type);
    }
    $st->execute();
    return $st;
}

function ssp_row(string $sql, array $params = []): ?array
{
    $r = ssp_q($sql, $params)->fetch();
    return $r === false ? null : $r;
}

function ssp_val(string $sql, array $params = []): mixed
{
    $v = ssp_q($sql, $params)->fetchColumn();
    return $v === false ? null : $v;
}

/**
 * Run $fn inside one write transaction (BEGIN IMMEDIATE: the write lock is taken first, so two
 * requests can never both read "still room" and then both write). Nested calls join the outer one.
 */
function ssp_tx(callable $fn): mixed
{
    static $depth = 0;
    $db = ssp_db();
    if ($depth > 0) {
        return $fn($db);
    }
    $db->exec('BEGIN IMMEDIATE');
    $depth++;
    try {
        $out = $fn($db);
        $db->exec('COMMIT');
        return $out;
    } catch (Throwable $e) {
        try {
            $db->exec('ROLLBACK');
        } catch (Throwable $ignored) {
        }
        throw $e;
    } finally {
        $depth--;
    }
}

// ---------- settings ----------

function ssp_settings(bool $reload = false): array
{
    static $all = null;
    if ($all === null || $reload) {
        $all = [];
        foreach (ssp_q('SELECT key, value FROM settings') as $r) {
            $all[$r['key']] = $r['value'];
        }
    }
    return $all;
}

function ssp_setting(string $key, ?string $default = null): ?string
{
    return ssp_settings()[$key] ?? $default;
}

/** Store a setting; null removes it. */
function ssp_set_setting(string $key, ?string $value): void
{
    if ($value === null) {
        ssp_q('DELETE FROM settings WHERE key = ?', [$key]);
    } else {
        ssp_q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [$key, $value]);
    }
    ssp_settings(true);
}

function ssp_setting_int(string $key, int $default, int $min, int $max): int
{
    $v = ssp_setting($key);
    if ($v === null || !preg_match('/^-?\d{1,9}$/', $v)) {
        return $default;
    }
    return max($min, min($max, (int) $v));
}

function ssp_trial_days(): int
{
    return ssp_setting_int('trial_days', 7, 0, 365);
}

function ssp_price_cents(): int
{
    return ssp_setting_int('price_cents', 499, 50, 100000);
}

function ssp_free_games(): int
{
    return ssp_setting_int('free_games_per_league', 1, 0, 20);
}

// ---------- request ----------

function ssp_method(): string
{
    return strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
}

function ssp_require_method(string ...$allowed): string
{
    $m = ssp_method();
    if (!in_array($m, $allowed, true)) {
        if (SSP_WEB && !headers_sent()) {
            header('Allow: ' . implode(', ', $allowed));
        }
        throw new SspApiError('method_not_allowed', 'This address does not accept that kind of request.', 405);
    }
    return $m;
}

/** The Host header, lower-cased, only when it looks like a host name (with optional port). */
function ssp_host(): string
{
    $h = strtolower(trim((string) ($_SERVER['HTTP_HOST'] ?? '')));
    if ($h === '' || strlen($h) > 255 || !preg_match('/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::\d{1,5})?$/', $h)) {
        throw new SspApiError('bad_request', 'The request could not be understood.', 400);
    }
    return $h;
}

function ssp_is_https(): bool
{
    $https = strtolower((string) ($_SERVER['HTTPS'] ?? ''));
    if ($https !== '' && $https !== 'off') {
        return true;
    }
    if (strtolower((string) ($_SERVER['REQUEST_SCHEME'] ?? '')) === 'https' || (string) ($_SERVER['SERVER_PORT'] ?? '') === '443') {
        return true;
    }
    // A TLS-terminating proxy in front of nginx. This can only ever upgrade http to https for the
    // caller's own request (cookie flag, links back to the site); it is not used for the client address.
    return strtolower(trim((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? ''))) === 'https';
}

/** scheme://host of this request. */
function ssp_origin(): string
{
    return (ssp_is_https() ? 'https' : 'http') . '://' . ssp_host();
}

/**
 * A site address as "https://host[:port]", lower-cased, or null when the value is not one.
 * Plain http is accepted only for this machine (localhost, 127.0.0.1). No path, no query.
 */
function ssp_clean_origin(mixed $v): ?string
{
    if (!is_string($v) || strlen($v) > 300) {
        return null;
    }
    if (!preg_match('#^(https?)://((?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::\d{1,5})?)/?$#', strtolower(trim($v)), $m)) {
        return null;
    }
    $name = preg_replace('/:\d+$/', '', $m[2]);
    if ($m[1] !== 'https' && !in_array($name, ['localhost', '127.0.0.1'], true)) {
        return null;
    }
    return $m[1] . '://' . $m[2];
}

/**
 * The site's own address, for every link this code builds (Stripe return and webhook URLs,
 * password reset links). It is the stored setting `site_origin`, never the Host header of the
 * request at hand: a request sent with another Host still works, but cannot steer a link.
 * Only while nothing is stored yet does the request's own address stand in ($payments: with
 * the https rule Stripe needs).
 */
function ssp_site_origin(bool $payments = false): string
{
    $stored = ssp_clean_origin(ssp_setting('site_origin'));
    if ($stored !== null) {
        return $stored;
    }
    return $payments ? ssp_public_origin() : ssp_origin();
}

/**
 * Store the site's address from this request, once: called when an admin claims the site or
 * connects Stripe. A stored address is never replaced here (the admin settings can change it).
 */
function ssp_site_origin_learn(): void
{
    if (ssp_clean_origin(ssp_setting('site_origin')) !== null) {
        return;
    }
    try {
        $origin = ssp_clean_origin(ssp_origin());
    } catch (SspApiError $e) {
        return;
    }
    if ($origin !== null) {
        ssp_set_setting('site_origin', $origin);
    }
}

/** The origin for links handed to Stripe: https, or plain http only on this machine. */
function ssp_public_origin(): string
{
    $host = ssp_host();
    $name = preg_replace('/:\d+$/', '', $host);
    if (!ssp_is_https() && !in_array($name, ['localhost', '127.0.0.1'], true)) {
        throw new SspApiError('https_required', 'Payments need the site to be open over https.', 400);
    }
    return ssp_origin();
}

/** The visitor's address: REMOTE_ADDR only (forwarded headers can be forged). */
function ssp_client_ip(): string
{
    $ip = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
    return filter_var($ip, FILTER_VALIDATE_IP) === false ? '0.0.0.0' : $ip;
}

/** The key rate limits use for an address. IPv6 is counted per /64, since one home gets a whole /64. */
function ssp_ip_key(?string $ip = null): string
{
    $ip ??= ssp_client_ip();
    $bin = @inet_pton($ip);
    if ($bin === false) {
        return '0.0.0.0';
    }
    if (strlen($bin) === 16) {
        if (substr($bin, 0, 12) === str_repeat("\0", 10) . "\xff\xff") {
            return (string) inet_ntop(substr($bin, 12)); // IPv4 written as IPv6
        }
        return bin2hex(substr($bin, 0, 8)) . '/64';
    }
    return $ip;
}

/**
 * Guard for every POST except the Stripe webhook: the X-SSP header (a plain HTML form on another
 * site cannot send it) and, when the browser says where the request came from, the same host.
 */
function ssp_csrf_check(): void
{
    if ((string) ($_SERVER['HTTP_X_SSP'] ?? '') !== '1') {
        throw new SspApiError('csrf', 'This request did not come from the site. Reload the page and try again.', 403);
    }
    $origin = trim((string) ($_SERVER['HTTP_ORIGIN'] ?? ''));
    if ($origin !== '') {
        $p = parse_url($origin);
        $theirs = is_array($p) && isset($p['host']) ? strtolower($p['host']) . (isset($p['port']) ? ':' . $p['port'] : '') : '';
        if ($theirs === '' || $theirs !== ssp_host()) {
            throw new SspApiError('csrf', 'This request did not come from the site. Reload the page and try again.', 403);
        }
    }
}

/** The raw request body, refused when it is larger than $cap bytes. */
function ssp_raw_body(int $cap = SSP_BODY_CAP): string
{
    if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > $cap) {
        throw new SspApiError('too_large', 'That request is too large.', 413);
    }
    $raw = file_get_contents('php://input', false, null, 0, $cap + 1);
    if ($raw === false) {
        $raw = '';
    }
    if (strlen($raw) > $cap) {
        throw new SspApiError('too_large', 'That request is too large.', 413);
    }
    return $raw;
}

/** A POST with the CSRF guard and a JSON object body. Returns the decoded object as an array. */
function ssp_post_json(): array
{
    ssp_require_method('POST');
    ssp_csrf_check();
    $raw = ssp_raw_body();
    if (trim($raw) === '') {
        return [];
    }
    if (stripos((string) ($_SERVER['CONTENT_TYPE'] ?? $_SERVER['HTTP_CONTENT_TYPE'] ?? ''), 'application/json') !== 0) {
        throw new SspApiError('bad_request', 'The request must be sent as JSON.', 400);
    }
    try {
        $j = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
    } catch (Throwable $e) {
        throw new SspApiError('bad_request', 'The request could not be understood.', 400);
    }
    if (!is_array($j) || ($j !== [] && array_is_list($j))) {
        throw new SspApiError('bad_request', 'The request could not be understood.', 400);
    }
    return $j;
}

/** A string field of the body, or null when it is missing or not a string. */
function ssp_str(array $body, string $key, int $max = 1000): ?string
{
    $v = $body[$key] ?? null;
    if (!is_string($v) || strlen($v) > $max * 4 || !mb_check_encoding($v, 'UTF-8')) {
        return null;
    }
    return $v;
}

/** A whole-number field (a JSON number or digits in a string), or null. */
function ssp_int(mixed $v): ?int
{
    if (is_int($v)) {
        return $v;
    }
    if (is_float($v) && is_finite($v) && floor($v) === $v && abs($v) < 1e12) {
        return (int) $v;
    }
    if (is_string($v) && preg_match('/^-?\d{1,12}$/', $v)) {
        return (int) $v;
    }
    return null;
}

// ---------- response ----------

function ssp_send_json(array $body, int $status = 200, ?string $cacheControl = 'no-store'): void
{
    if (SSP_WEB) {
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        if (!headers_sent()) {
            http_response_code($status);
            header('Content-Type: application/json; charset=utf-8');
            header('X-Content-Type-Options: nosniff');
            if ($cacheControl !== null) {
                header('Cache-Control: ' . $cacheControl);
            }
        }
    }
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR);
}

/**
 * Run one endpoint. site/api/<name>.php calls ssp_endpoint('<name>'), which runs ssp_api_<name>().
 * A returned array is sent as JSON; errors become the contract's error shape; anything unexpected
 * is logged privately and answered with a plain 500.
 */
function ssp_endpoint(string $name): void
{
    try {
        $fn = 'ssp_api_' . $name;
        if (!function_exists($fn)) {
            throw new SspApiError('not_found', 'Not found.', 404);
        }
        $res = $fn();
        if (is_array($res)) {
            ssp_send_json($res, 200);
        }
        if (random_int(1, 40) === 1) {
            ssp_purge();
        }
    } catch (SspApiError $e) {
        if ($e->retryAfter !== null && SSP_WEB && !headers_sent()) {
            header('Retry-After: ' . max(1, $e->retryAfter));
        }
        ssp_send_json(['ok' => false, 'error' => ['code' => $e->errCode, 'message' => $e->getMessage()]], $e->status);
    } catch (Throwable $e) {
        ssp_log_exception($e);
        ssp_send_json(['ok' => false, 'error' => ['code' => 'server_error', 'message' => 'Something went wrong on our side. Please try again.']], 500);
    }
}

/** Housekeeping, run now and then after a response: drop rows that no longer matter. */
function ssp_purge(): void
{
    try {
        $now = ssp_now();
        ssp_q('DELETE FROM rate_events WHERE expires_at < ?', [$now]);
        ssp_q('DELETE FROM sessions WHERE expires_at < ?', [$now]);
        ssp_q('DELETE FROM reset_tokens WHERE expires_at < ?', [$now - 7 * 86400]);
        ssp_q('DELETE FROM stripe_events WHERE received_at < ?', [$now - 90 * 86400]);
    } catch (Throwable $e) {
        ssp_log_exception($e);
    }
}

require __DIR__ . '/ratelimit.php';
require __DIR__ . '/auth.php';
require __DIR__ . '/access.php';
require __DIR__ . '/promo.php';
require __DIR__ . '/stripe.php';
require __DIR__ . '/data.php';
require __DIR__ . '/admin.php';
