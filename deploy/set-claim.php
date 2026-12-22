<?php
declare(strict_types=1);
/**
 * Speedy Sports Props: install the one-time code that lets the first admin claim the site.
 *
 *   php deploy/set-claim.php                 (type or pipe the code on standard input)
 *   php deploy/set-claim.php 'the code'      (works too, but leaves the code in shell history)
 *
 * Only the SHA-256 of the code is stored. Afterwards: create an account on the site, open the
 * Account page and enter the code there. The code stops working the moment it is used, and this
 * script does nothing once an admin exists.
 *
 * Run it as the same system user PHP-FPM runs the site as, so the database stays writable for
 * the site. Command line only: it refuses to run through a web server.
 */
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

$root = dirname(__DIR__);
$env = getenv('SSP_PRIVATE_DIR');
$private = is_string($env) && $env !== '' ? $env : $root . '/private';
$force = in_array('--force', $argv, true);
$args = array_values(array_filter(array_slice($argv, 1), static fn ($a) => $a !== '--force'));

// Files made by the wrong user would lock the site out of its own database.
if (function_exists('posix_geteuid') && !$force) {
    $me = posix_geteuid();
    $probe = is_dir($private) ? $private : $root . '/site';
    $owner = @fileowner($probe);
    if ($owner !== false && $owner !== $me) {
        $name = function_exists('posix_getpwuid') ? (posix_getpwuid($owner)['name'] ?? (string) $owner) : (string) $owner;
        fwrite(STDERR, "Refusing to run: $probe belongs to the user \"$name\", and you are someone else.\n"
            . "Run it as that user so the site can still write its database, for example:\n"
            . "  sudo -u $name php deploy/set-claim.php\n"
            . "(or add --force if you are sure).\n");
        exit(1);
    }
}

require $root . '/server/bootstrap.php';

try {
    if (ssp_admin_count() > 0) {
        echo "An admin account already exists. Nothing was changed.\n";
        exit(0);
    }
    if (isset($args[0])) {
        $code = $args[0];
    } else {
        if (function_exists('posix_isatty') && posix_isatty(STDIN)) {
            fwrite(STDERR, 'Claim code (at least 12 characters): ');
        }
        $code = (string) fgets(STDIN);
    }
    $code = trim($code);
    if (strlen($code) < 12 || strlen($code) > 200 || preg_match('/[^\x21-\x7e]/', $code)) {
        fwrite(STDERR, "The claim code must be 12 to 200 characters: letters, digits and symbols, no spaces.\n");
        exit(1);
    }
    ssp_set_setting('claim_hash', hash('sha256', $code));
    echo "Claim code installed. Sign in on the site, open Account and enter the code to become the admin.\n";
    exit(0);
} catch (Throwable $e) {
    fwrite(STDERR, 'Could not install the claim code: ' . $e->getMessage() . "\n");
    exit(1);
}
