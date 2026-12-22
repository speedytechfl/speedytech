#!/usr/bin/env bash
# Speedy Sports Props: dated backups of what cannot be rebuilt, into private/backups/ (0700).
#
#   ssp-YYYYMMDD-HHMMSS.sqlite        the accounts database (users, sessions, promo codes, settings,
#                                     the Stripe key). Made with SQLite's own "VACUUM INTO" through
#                                     PHP: a consistent copy while the site is running. The live
#                                     database is in WAL mode, so a plain cp could be a broken copy.
#   track-YYYYMMDD-HHMMSS.json        the track record (the ledger), from private/build, else private/data
#   linehist-YYYYMMDD-HHMMSS.json     the line history, same places
#
# The newest 14 of each are kept (SSP_BACKUP_KEEP). Times are UTC. deploy/update-data.sh runs
# this once a day; it is safe to run by hand at any time, as the site user:
#
#   bash deploy/backup.sh
#
# The copies are on the same disk as the originals: they protect against a bad write or a
# mistake, not against losing the server. Copy private/backups/ somewhere else now and then.
# The database copy holds password hashes and the Stripe secret key: keep it private.
set -euo pipefail
umask 077
export LC_ALL=C

if [ -n "${GATEWAY_INTERFACE:-}" ] || [ -n "${REQUEST_METHOD:-}" ] || [ -n "${REQUEST_URI:-}" ]; then
  echo "backup.sh does not run inside a web request" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PRIVATE="${SSP_PRIVATE_DIR:-$ROOT/private}"
case "$PRIVATE" in /*) ;; *) PRIVATE="$ROOT/$PRIVATE" ;; esac
PRIVATE="${PRIVATE%/}"
KEEP="${SSP_BACKUP_KEEP:-14}"
if [[ ! "$KEEP" =~ ^[1-9][0-9]*$ ]]; then echo "backup: SSP_BACKUP_KEEP must be a number above zero" >&2; exit 2; fi

first_file() { # the first of the given paths that is a non-empty plain file, or nothing
  local f
  for f in "$@"; do
    if [ -f "$f" ] && [ ! -L "$f" ] && [ -s "$f" ]; then printf '%s' "$f"; return 0; fi
  done
}
DB="$(first_file "$PRIVATE/ssp.sqlite")"
TRACK="$(first_file "$PRIVATE/build/track.json" "$PRIVATE/data/track.json")"
HIST="$(first_file "$PRIVATE/build/linehist.json" "$PRIVATE/data/linehist.json")"
if [ -z "$DB" ] && [ -z "$TRACK" ] && [ -z "$HIST" ]; then
  echo "backup: nothing to back up yet (no accounts database and no track record in $PRIVATE)"
  exit 0
fi

DEST="$PRIVATE/backups"
mkdir -p "$DEST"
chmod 700 "$DEST"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
failed=0

# Leftovers of a backup that was killed half way (older than an hour, so never one in progress).
find "$DEST" -maxdepth 1 -type f -name '.tmp-*' -mmin +60 -delete 2>/dev/null || true

prune() { # prune <name pattern>: keep the newest $KEEP (the names sort by time)
  local n=0 f
  while IFS= read -r f; do
    n=$((n + 1))
    if [ "$n" -gt "$KEEP" ]; then rm -f -- "$f"; fi
  done < <(find "$DEST" -maxdepth 1 -type f -name "$1" | sort -r)
}

# ---- the accounts database --------------------------------------------------------------------
if [ -n "$DB" ]; then
  tmp="$DEST/.tmp-ssp-$STAMP-$$.sqlite"
  rm -f "$tmp" "$tmp-wal" "$tmp-shm"
  if ! command -v php >/dev/null 2>&1; then
    echo "backup: FAILED for the accounts database: php is not installed" >&2
    failed=1
  elif info="$(php -d display_errors=stderr -r '
      [$src, $dst] = [$argv[1], $argv[2]];
      $opt = [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 30];
      try {
          $db = new PDO("sqlite:" . $src, null, null, $opt);
          $db->exec("PRAGMA busy_timeout = 30000");
          // A consistent snapshot taken inside one read transaction; writers are not blocked.
          $db->exec("VACUUM INTO " . $db->quote($dst));
          $db = null;
          $copy = new PDO("sqlite:" . $dst, null, null, $opt);
          $check = (string) $copy->query("PRAGMA integrity_check")->fetchColumn();
          if ($check !== "ok") {
              fwrite(STDERR, "the copy failed its integrity check: $check\n");
              exit(1);
          }
          $tables = (int) $copy->query("SELECT count(*) FROM sqlite_master WHERE type = \"table\"")->fetchColumn();
          // Same journal mode as the live database, so a restored copy behaves the same.
          $copy->query("PRAGMA journal_mode = WAL")->fetchColumn();
          $copy = null;
          echo "$tables tables, integrity ok";
      } catch (Throwable $e) {
          fwrite(STDERR, $e->getMessage() . "\n");
          exit(1);
      }' "$DB" "$tmp")"; then
    rm -f "$tmp-wal" "$tmp-shm"
    mv -f "$tmp" "$DEST/ssp-$STAMP.sqlite"
    echo "backup: ssp-$STAMP.sqlite ($(stat -c %s "$DEST/ssp-$STAMP.sqlite") bytes, $info)"
    prune 'ssp-*.sqlite'
  else
    rm -f "$tmp" "$tmp-wal" "$tmp-shm"
    echo "backup: FAILED for the accounts database (see the message above); older backups are untouched" >&2
    failed=1
  fi
fi

# ---- the track record and the line history ------------------------------------------------------
json_ok() { # json_ok <file> <ledger|any>: never rotate a good backup out for a file that does not parse
  if ! command -v php >/dev/null 2>&1; then return 0; fi
  php -d memory_limit=512M -r '
    $j = json_decode((string) file_get_contents($argv[1]), true);
    $ok = is_array($j) && ($argv[2] !== "ledger" || (isset($j["plays"]) && is_array($j["plays"])));
    exit($ok ? 0 : 1);' "$1" "$2" >/dev/null 2>&1
}
copy_json() { # copy_json <source file> <name> <ledger|any>
  local src="$1" name="$2" tmp="$DEST/.tmp-$2-$STAMP-$$.json"
  if [ -z "$src" ]; then return 0; fi
  if ! cp "$src" "$tmp" || ! json_ok "$tmp" "$3"; then
    rm -f "$tmp"
    echo "backup: FAILED for $name: ${src#"$PRIVATE/"} is not readable JSON; older backups are untouched" >&2
    failed=1
    return 0
  fi
  mv -f "$tmp" "$DEST/$name-$STAMP.json"
  echo "backup: $name-$STAMP.json ($(stat -c %s "$DEST/$name-$STAMP.json") bytes, from ${src#"$PRIVATE/"})"
  prune "$name-*.json"
}
copy_json "$TRACK" track ledger
copy_json "$HIST" linehist any
# Ledger copies deploy/update-data.sh set aside (it never throws one away) are bounded here too.
prune 'displaced-track-*.json'

if [ "$failed" != 0 ]; then exit 1; fi
exit 0
