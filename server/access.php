<?php
declare(strict_types=1);
/**
 * Who gets Premium, and the body of api/me.php.
 *
 * premium = admin OR subscription in (active, trialing, past_due) OR comp time left (or lifetime)
 *           OR trial time left.   Reason priority: admin > subscription > promo > trial.
 */

if (PHP_SAPI !== 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && @realpath((string) $_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}

/** Subscription states that give access. */
const SSP_SUB_GOOD = ['active', 'trialing', 'past_due'];
/** Subscription states that are over for good. */
const SSP_SUB_ENDED = ['canceled', 'incomplete_expired'];

/** The contract's "access" object for a user row (or null for a signed-out visitor). */
function ssp_access(?array $u): array
{
    $now = ssp_now();
    $none = [
        'tier' => 'free', 'reason' => 'none', 'until' => null,
        'trialUsed' => false, 'trialEndsAt' => null, 'compUntil' => null, 'lifetime' => false,
        'sub' => null, 'pendingDiscount' => null,
    ];
    if ($u === null) {
        return $none;
    }
    $status = $u['sub_status'] !== null ? (string) $u['sub_status'] : null;
    $periodEnd = $u['sub_period_end'] !== null ? (int) $u['sub_period_end'] : null;
    $cancels = (int) $u['sub_cancel_at_period_end'] === 1;
    $subGood = $status !== null && in_array($status, SSP_SUB_GOOD, true);
    $lifetime = (int) $u['lifetime'] === 1;
    $compUntil = $u['comp_until'] !== null ? (int) $u['comp_until'] : null;
    $trialUntil = $u['trial_until'] !== null ? (int) $u['trial_until'] : null;
    $compOn = $lifetime || ($compUntil !== null && $compUntil > $now);
    $trialOn = $trialUntil !== null && $trialUntil > $now;

    $a = $none;
    $a['trialUsed'] = $u['trial_started_at'] !== null;
    $a['trialEndsAt'] = ssp_iso($trialUntil);
    $a['compUntil'] = ssp_iso($compUntil);
    $a['lifetime'] = $lifetime;
    if ($status !== null) {
        $a['sub'] = [
            'status' => $status,
            'renewsAt' => $subGood && !$cancels ? ssp_iso($periodEnd) : null,
            'cancelAtPeriodEnd' => $cancels,
            'periodEnd' => ssp_iso($periodEnd), // extra to the contract: end of the paid period either way
        ];
    }
    if ($u['pending_code_id'] !== null) {
        $code = ssp_row('SELECT * FROM promo_codes WHERE id = ? AND kind = ?', [$u['pending_code_id'], 'discount']);
        if ($code !== null) {
            $a['pendingDiscount'] = ['code' => $code['code'], 'label' => ssp_code_label($code)];
        }
    }

    if ((int) $u['is_admin'] === 1) {
        $a['tier'] = 'premium';
        $a['reason'] = 'admin';
    } elseif ($subGood) {
        $a['tier'] = 'premium';
        $a['reason'] = 'subscription';
        $a['until'] = $cancels ? ssp_iso($periodEnd) : null;
    } elseif ($compOn) {
        $a['tier'] = 'premium';
        $a['reason'] = 'promo';
        $a['until'] = $lifetime ? null : ssp_iso($compUntil);
    } elseif ($trialOn) {
        $a['tier'] = 'premium';
        $a['reason'] = 'trial';
        $a['until'] = ssp_iso($trialUntil);
    }
    return $a;
}

function ssp_is_premium(?array $u): bool
{
    return ssp_access($u)['tier'] === 'premium';
}

function ssp_price_label(int $cents): string
{
    return '$' . number_format($cents / 100, 2, '.', ',');
}

/** The whole me.php body. */
function ssp_me_body(?array $u): array
{
    $cents = ssp_price_cents();
    $support = ssp_setting('support_email');
    return [
        'ok' => true,
        'backend' => 1,
        'user' => $u === null ? null : [
            'id' => (int) $u['id'],
            'email' => (string) $u['email'],
            'admin' => (int) $u['is_admin'] === 1,
            'createdAt' => ssp_iso($u['created_at']),
        ],
        'access' => ssp_access($u),
        'plan' => [
            'priceCents' => $cents,
            'priceLabel' => ssp_price_label($cents),
            'interval' => 'month',
            'trialDays' => ssp_trial_days(),
            'paymentsOn' => ssp_stripe_connected(),
        ],
        'free' => ['gamesPerLeague' => ssp_free_games()],
        'supportEmail' => $support !== null && $support !== '' ? $support : null,
        'adminClaimOpen' => ssp_claim_open(),
    ];
}

function ssp_api_me(): array
{
    ssp_require_method('GET', 'HEAD');
    $u = ssp_current_user();
    if ($u !== null && ssp_stripe_connected()) {
        $sync = ($_GET['sync'] ?? null) === '1';
        if (ssp_stripe_refresh_user($u, $sync)) {
            $u = ssp_reload_user();
        }
    }
    return ssp_me_body($u);
}
