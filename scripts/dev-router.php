<?php
declare(strict_types=1);
/**
 * Router for PHP's built-in server (local use and the tests): php -S 127.0.0.1:8094 -t site scripts/dev-router.php
 * It behaves like the production nginx rule: site/api/*.php run, /data/ is never served from
 * disk, dotfiles and private file types are hidden, everything else is a static file.
 */
if (PHP_SAPI !== 'cli-server') {
    http_response_code(404);
    exit;
}

$root = realpath(__DIR__ . '/../site');
$path = rawurldecode((string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH));
$notFound = static function (): bool {
    http_response_code(404);
    header('Content-Type: text/plain; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    echo "not found\n";
    return true;
};

if ($root === false || $path === '' || $path[0] !== '/' || str_contains($path, "\0") || str_contains($path, '\\')) {
    return $notFound();
}
// Like production: the data files only come through api/data.php.
if ($path === '/data' || str_starts_with($path, '/data/')) {
    return $notFound();
}
// Dotfiles, databases and shell scripts are never served.
if (preg_match('#/\.#', $path) || preg_match('#\.(?:sqlite[^/]*|sh)$#i', $path)) {
    return $notFound();
}
if (preg_match('#^/api/([a-z]+)\.php$#', $path, $m)) {
    $script = $root . '/api/' . $m[1] . '.php';
    if (!is_file($script)) {
        return $notFound();
    }
    require $script;
    return true;
}
if (str_ends_with($path, '.php')) {
    return $notFound();
}
if (str_ends_with($path, '/')) {
    $path .= 'index.html';
}
$file = realpath($root . $path);
if ($file === false || !str_starts_with($file, $root . DIRECTORY_SEPARATOR) || !is_file($file)) {
    return $notFound();
}
$types = [
    'html' => 'text/html; charset=utf-8',
    'js' => 'text/javascript; charset=utf-8',
    'mjs' => 'text/javascript; charset=utf-8',
    'css' => 'text/css; charset=utf-8',
    'json' => 'application/json',
    'webmanifest' => 'application/manifest+json',
    'svg' => 'image/svg+xml',
    'png' => 'image/png',
    'jpg' => 'image/jpeg',
    'ico' => 'image/x-icon',
    'woff2' => 'font/woff2',
    'woff' => 'font/woff',
    'txt' => 'text/plain; charset=utf-8',
];
$ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
header('Content-Type: ' . ($types[$ext] ?? 'application/octet-stream'));
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-cache');
header('Content-Length: ' . filesize($file));
if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'HEAD') {
    readfile($file);
}
return true;
