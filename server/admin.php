<?php
declare(strict_types=1);
/**
 * api/admin.php: the owner's page. Signed out: 401. Signed in but not an admin: 403, whatever
 * the action. Reads are GET ?action=...; changes are POST { action: ... }.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

const SSP_ADMIN_PAGE_SIZE = 25;

function ssp_admin_settings(): array
{
    $support = ssp_setting('support_email');
    return [
        'trialDays' => ssp_trial_days(),
        'priceCents' => ssp_price_cents(),
        'freeGamesPerLeague' => ssp_free_games(),
        'supportEmail' => $support !== null && $support !== '' ? $support : null,
        // The address every generated link uses (Stripe return URLs, reset links). Null until an
        // admin claims the site or connects Stripe; after that only this setting changes it.
        'siteOrigin' => ssp_clean_origin(ssp_setting('site_origin')),
        'stripe' => ssp_stripe_public(),
    ];
}

function ssp_admin_overview(): array
{
    $now = ssp_now();
    $good = "('active', 'trialing', 'past_due')";
    $price = ssp_price_cents();
    return [
        'ok' => true,
        'stats' => [
            'users' => (int) ssp_val('SELECT COUNT(*) FROM users'),
            'trialsActive' => (int) ssp_val('SELECT COUNT(*) FROM users WHERE trial_until > ?', [$now]),
            'compActive' => (int) ssp_val('SELECT COUNT(*) FROM users WHERE lifetime = 1 OR comp_until > ?', [$now]),
            'subsActive' => (int) ssp_val("SELECT COUNT(*) FROM users WHERE sub_status IN $good"),
            'mrrCents' => (int) ssp_val("SELECT COALESCE(SUM(COALESCE(sub_price_cents, ?)), 0) FROM users WHERE sub_status = 'active'", [$price]),
            'signups7d' => (int) ssp_val('SELECT COUNT(*) FROM users WHERE created_at > ?', [$now - 7 * 86400]),
        ],
        // clientIp: the visitor address PHP sees for this very request (REMOTE_ADDR), which is what
        // the rate limits count. Behind a proxy it must be the visitor's, not the proxy's.
        'settings' => ssp_admin_settings() + ['clientIp' => ssp_client_ip()],
    ];
}

function ssp_admin_user_json(array $u): array
{
    $a = ssp_access($u);
    return [
        'id' => (int) $u['id'],
        'email' => (string) $u['email'],
        'admin' => (int) $u['is_admin'] === 1,
        'createdAt' => ssp_iso($u['created_at']),
        'lastSeenAt' => ssp_iso($u['last_seen_at']),
        'tier' => $a['tier'],
        'reason' => $a['reason'],
        'trialUntil' => ssp_iso($u['trial_until']),
        'compUntil' => ssp_iso($u['comp_until']),
        'lifetime' => (int) $u['lifetime'] === 1,
        'subStatus' => $u['sub_status'],
    ];
}

function ssp_admin_users(): array
{
    $q = is_string($_GET['q'] ?? null) ? strtolower(trim(substr($_GET['q'], 0, 254))) : '';
    $page = max(1, ssp_int($_GET['page'] ?? 1) ?? 1);
    $where = '';
    $args = [];
    if ($q !== '') {
        $where = "WHERE email LIKE ? ESCAPE '\\'";
        $args[] = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $q) . '%';
    }
    $total = (int) ssp_val("SELECT COUNT(*) FROM users $where", $args);
    $pages = max(1, (int) ceil($total / SSP_ADMIN_PAGE_SIZE));
    $page = min($page, $pages);
    $rows = ssp_q("SELECT * FROM users $where ORDER BY id DESC LIMIT ? OFFSET ?", [...$args, SSP_ADMIN_PAGE_SIZE, ($page - 1) * SSP_ADMIN_PAGE_SIZE])->fetchAll();
    return ['ok' => true, 'users' => array_map('ssp_admin_user_json', $rows), 'total' => $total, 'page' => $page, 'pages' => $pages];
}

/** The user an action names, or 404. */
function ssp_admin_target(array $b): array
{
    $id = ssp_int($b['id'] ?? null);
    $u = $id === null ? null : ssp_user_by_id($id);
    if ($u === null) {
        throw new SspApiError('not_found', 'That account does not exist.', 404);
    }
    return $u;
}

function ssp_admin_save_settings(array $b): array
{
    $set = [];
    if (array_key_exists('trialDays', $b)) {
        $n = ssp_int($b['trialDays']);
        if ($n === null || $n < 0 || $n > 365) {
            throw new SspApiError('bad_request', 'Trial days must be a whole number from 0 to 365.', 400);
        }
        $set['trial_days'] = (string) $n;
    }
    if (array_key_exists('freeGamesPerLeague', $b)) {
        $n = ssp_int($b['freeGamesPerLeague']);
        if ($n === null || $n < 0 || $n > 20) {
            throw new SspApiError('bad_request', 'Free games per league must be a whole number from 0 to 20.', 400);
        }
        $set['free_games_per_league'] = (string) $n;
    }
    if (array_key_exists('supportEmail', $b)) {
        $v = $b['supportEmail'];
        if ($v === null || $v === '') {
            $set['support_email'] = null;
        } else {
            $email = ssp_normalize_email($v);
            if ($email === null) {
                throw new SspApiError('invalid_email', 'Enter a valid support email address, or leave it empty.', 400);
            }
            $set['support_email'] = $email;
        }
    }
    if (array_key_exists('siteOrigin', $b)) {
        $origin = ssp_clean_origin($b['siteOrigin']);
        if ($origin === null) {
            throw new SspApiError('bad_request', 'The site address must look like https://www.example.com (no path). Plain http is only accepted for localhost.', 400);
        }
        $set['site_origin'] = $origin;
    }
    $cents = null;
    if (array_key_exists('priceCents', $b)) {
        $cents = ssp_int($b['priceCents']);
        if ($cents === null || $cents < 50 || $cents > 100000) {
            throw new SspApiError('bad_request', 'The price must be between $0.50 and $1,000.00, in cents.', 400);
        }
    }
    // The Stripe price first: when Stripe says no, nothing has changed here either.
    if ($cents !== null && $cents !== ssp_price_cents()) {
        ssp_stripe_reprice($cents);
    }
    if ($cents !== null) {
        $set['price_cents'] = (string) $cents;
    }
    ssp_tx(static function () use ($set): void {
        foreach ($set as $k => $v) {
            ssp_set_setting($k, $v);
        }
    });
    return ['ok' => true, 'settings' => ssp_admin_settings()];
}

function ssp_admin_action(array $admin, array $b): array
{
    $action = $b['action'] ?? null;
    switch ($action) {
        case 'code_create':
            return ['ok' => true, 'code' => ssp_code_json(ssp_code_create($b))];

        case 'code_update':
            return ['ok' => true, 'code' => ssp_code_json(ssp_tx(static fn () => ssp_code_update($b)))];

        case 'code_delete':
            $id = ssp_int($b['id'] ?? null);
            if ($id === null || ssp_q('DELETE FROM promo_codes WHERE id = ?', [$id])->rowCount() !== 1) {
                throw new SspApiError('not_found', 'That code does not exist.', 404);
            }
            return ['ok' => true];

        case 'user_grant':
            $u = ssp_admin_target($b);
            $days = ssp_int($b['days'] ?? 0);
            if ($days === null || $days < -3650 || $days > 3650) {
                throw new SspApiError('bad_request', 'Days must be a whole number from -3650 to 3650.', 400);
            }
            ssp_tx(static function () use ($u, $days, $b): void {
                $now = ssp_now();
                if ($days > 0) {
                    ssp_q('UPDATE users SET comp_until = MAX(COALESCE(comp_until, 0), ?) + ? WHERE id = ?', [$now, $days * 86400, $u['id']]);
                } elseif ($days < 0) {
                    // Taking days away; comp time that ends up in the past is simply cleared.
                    ssp_q('UPDATE users SET comp_until = comp_until + ? WHERE id = ? AND comp_until IS NOT NULL', [$days * 86400, $u['id']]);
                    ssp_q('UPDATE users SET comp_until = NULL WHERE id = ? AND comp_until <= ?', [$u['id'], $now]);
                }
                if (array_key_exists('lifetime', $b) && is_bool($b['lifetime'])) {
                    ssp_q('UPDATE users SET lifetime = ? WHERE id = ?', [$b['lifetime'] ? 1 : 0, $u['id']]); // extra to the contract
                }
            });
            return ['ok' => true, 'user' => ssp_admin_user_json(ssp_user_by_id((int) $u['id']))];

        case 'user_reset_link':
            $u = ssp_admin_target($b);
            $origin = ssp_site_origin();
            $token = bin2hex(random_bytes(32));
            ssp_tx(static function () use ($u, $token): void {
                $now = ssp_now();
                ssp_q('UPDATE reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL', [$now, $u['id']]); // one live link per account
                ssp_q('INSERT INTO reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [hash('sha256', $token), $u['id'], $now, $now + 86400]);
            });
            return ['ok' => true, 'url' => $origin . '/#/reset/' . $token];

        case 'user_delete':
            $u = ssp_admin_target($b);
            ssp_delete_user($u);
            if ((int) $u['id'] === (int) $admin['id']) {
                ssp_session_end();
            }
            return ['ok' => true];

        case 'user_admin':
            $u = ssp_admin_target($b);
            if (!is_bool($b['admin'] ?? null)) {
                throw new SspApiError('bad_request', 'Admin must be true or false.', 400);
            }
            $make = $b['admin'];
            ssp_tx(static function () use ($u, $make): void {
                if (!$make && (int) $u['is_admin'] === 1 && ssp_admin_count() <= 1) {
                    throw new SspApiError('last_admin', 'This is the only admin account. Make another account an admin first.', 409);
                }
                ssp_q('UPDATE users SET is_admin = ? WHERE id = ?', [$make ? 1 : 0, $u['id']]);
            });
            return ['ok' => true, 'user' => ssp_admin_user_json(ssp_user_by_id((int) $u['id']))];

        case 'settings':
            return ssp_admin_save_settings($b);

        case 'stripe_connect':
            $warning = ssp_stripe_connect($b['secretKey'] ?? null);
            return ['ok' => true, 'stripe' => ssp_stripe_public(), 'warning' => $warning];

        case 'stripe_disconnect':
            ssp_stripe_disconnect();
            return ['ok' => true, 'stripe' => ssp_stripe_public()];

        default:
            throw new SspApiError('bad_request', 'Unknown action.', 400);
    }
}

function ssp_api_admin(): array
{
    $method = ssp_require_method('GET', 'HEAD', 'POST');
    $body = $method === 'POST' ? ssp_post_json() : [];
    $user = ssp_require_user();
    if ((int) $user['is_admin'] !== 1) {
        throw new SspApiError('forbidden', 'This page is for the site owner.', 403);
    }
    if ($method === 'POST') {
        return ssp_admin_action($user, $body);
    }
    switch ($_GET['action'] ?? null) {
        case 'overview':
            return ssp_admin_overview();
        case 'users':
            return ssp_admin_users();
        case 'codes':
            return ['ok' => true, 'codes' => array_map('ssp_code_json', ssp_q('SELECT * FROM promo_codes ORDER BY id DESC')->fetchAll())];
        default:
            throw new SspApiError('bad_request', 'Unknown action.', 400);
    }
}
