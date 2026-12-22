#!/usr/bin/env bash
# Speedy Sports Props: run the site with its PHP backend on this machine.
#
#   scripts/dev-php.sh [port]          (default port 8094)
#
# State (the SQLite database, logs, cache) goes to private/ in the repository, or to the
# directory named by SSP_PRIVATE_DIR. Data is read from <private>/data, else from site/data.
# Several workers are started so one request can wait on another (as PHP-FPM allows).
set -euo pipefail
cd "$(dirname "$0")/.."
port="${1:-8094}"
case "$port" in ''|*[!0-9]*) echo "usage: scripts/dev-php.sh [port]" >&2; exit 2 ;; esac
export PHP_CLI_SERVER_WORKERS="${PHP_CLI_SERVER_WORKERS:-4}"
echo "Speedy Sports Props (PHP) on http://127.0.0.1:$port  private dir: ${SSP_PRIVATE_DIR:-$(pwd)/private}"
exec php -S "127.0.0.1:$port" -t site scripts/dev-router.php
