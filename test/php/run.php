<?php
declare(strict_types=1);
/**
 * Speedy Sports Props: backend tests.   npm run test:php   (or: php test/php/run.php [filter])
 *
 * Starts the site on PHP's built-in server with a fresh temporary private directory and a fake
 * Stripe API, then drives everything over real HTTP. Nothing outside the temporary directory
 * is written, and no real network is used.
 */
if (PHP_SAPI !== 'cli') {
    exit(1);
}
error_reporting(E_ALL);
ini_set('display_errors', '1');
foreach (['curl', 'pdo_sqlite', 'json'] as $ext) {
    if (!extension_loaded($ext)) {
        fwrite(STDERR, "The PHP extension '$ext' is needed to run these tests.\n");
        exit(2);
    }
}

require __DIR__ . '/harness.php';
require __DIR__ . '/fixtures.php';

$root = dirname(__DIR__, 2);
$tmp = sys_get_temp_dir() . '/ssp-test-' . getmypid() . '-' . bin2hex(random_bytes(4));
mkdir($tmp, 0700, true);
Env::$root = $root;
Env::$tmp = $tmp;
Env::$priv = "$tmp/private";
Env::$stripeDir = "$tmp/stripe";
mkdir(Env::$priv, 0700);
mkdir(Env::$stripeDir, 0700);
mkdir("$tmp/unit", 0700);
T::$only = $argv[1] ?? null;
Env::$siteDataBefore = is_dir("$root/site/data") ? count(glob("$root/site/data/*.json")) : -1;

$cleanup = static function () use ($tmp): void {
    Env::stop();
    if (getenv('SSP_TEST_KEEP') !== '1') {
        exec('rm -rf ' . escapeshellarg($tmp));
    } else {
        echo "# kept $tmp\n";
    }
};
register_shutdown_function($cleanup);

// The server code itself, for calling its pure functions directly (its own private directory).
putenv('SSP_PRIVATE_DIR=' . "$tmp/unit");
require $root . '/server/bootstrap.php';
restore_error_handler();
restore_exception_handler();
ini_set('display_errors', '1');
ini_set('error_log', "$tmp/unit-error.log");

$started = microtime(true);
Fixtures::install(Env::$priv . '/data');
Env::$stripeBase = Env::serve([$root . '/test/php/fake-stripe.php'], ['FAKE_STRIPE_DIR' => Env::$stripeDir], "$tmp/stripe.log");
Env::$base = Env::serve(
    ['-t', $root . '/site', $root . '/scripts/dev-router.php'],
    ['SSP_PRIVATE_DIR' => Env::$priv, 'SSP_TEST_MODE' => '1', 'SSP_STRIPE_API_BASE' => Env::$stripeBase],
    "$tmp/site.log",
    8
);
echo '# site ' . Env::$base . '  fake stripe ' . Env::$stripeBase . "  private $tmp/private\n";
echo '# data under test: ' . Fixtures::$source . "\n";

$suites = glob(__DIR__ . '/suites/*.php');
sort($suites);
foreach ($suites as $suite) {
    echo '# ' . basename($suite, '.php') . "\n";
    require $suite;
}

$secs = round(microtime(true) - $started, 1);
echo "\n# tests " . T::$tests . "\n# pass " . (T::$tests - T::$failed) . "\n# fail " . T::$failed . "\n# checks " . T::$checks . "\n# seconds $secs\n";
if (T::$failed > 0) {
    echo "\nFailures:\n";
    foreach (T::$failures as $f) {
        echo "  - $f\n";
    }
}
exit(T::$failed > 0 ? 1 : 0);
