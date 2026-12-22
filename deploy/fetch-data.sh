#!/usr/bin/env bash
# Speedy Sports Props: bring the newest data files onto this web server.
#
# The page code comes from git. The data files (*.json) are built every ten minutes by the
# GitHub updater and published on the repository's public "live" branch. This script
# downloads that branch and swaps the files in, all at once, so a visitor never sees a
# half-written set. It is safe to run as often as you like: when nothing new has been
# published it stops after one small check.
#
# Where the files go: private/data/ (outside the web root). Visitors get them only through
# site/api/data.php, which decides what a free visitor may see. Because of that, once the
# files are in place this script REMOVES site/data/, the old public copy.
#
#   SSP_DATA_DIR=site/data bash deploy/fetch-data.sh   # no accounts: plain static site, files stay public
#   SSP_PRIVATE_DIR=/somewhere/private                 # same variable the PHP code reads
#   SSP_KEEP_SITE_DATA=1                               # do not remove site/data (development machines)
#
# Run by: the site's deploy script (after each code update) and a cron job (every 5 minutes).
# Run it as the same system user that PHP runs as, so both can read and write private/.
set -euo pipefail

REPO="${SSP_REPO:-speedytechfl/speedytech}"
BRANCH="${SSP_LIVE_BRANCH:-live}"
cd "$(dirname "$0")/.."

PRIVATE="${SSP_PRIVATE_DIR:-private}"
DATA="${SSP_DATA_DIR:-$PRIVATE/data}"
DATA="${DATA%/}"
if [ -z "$DATA" ] || [ "$DATA" = "." ] || [ "$DATA" = ".." ]; then echo "SSP_DATA_DIR is not usable"; exit 1; fi
# Every update replaces the whole target folder. A folder that holds anything but data files is
# not ours to replace: a mistyped SSP_DATA_DIR (the site itself, a home folder) must wipe nothing.
if [ -e "$DATA" ] || [ -L "$DATA" ]; then
  if [ ! -d "$DATA" ]; then echo "$DATA is not a folder; refusing to replace it"; exit 1; fi
  other="$(find "$DATA/" -mindepth 1 -maxdepth 1 \( ! -type f -o \( ! -name '*.json' ! -name '.live-sha' \) \) -print 2>/dev/null | head -n 1 || true)"
  if [ -n "$other" ]; then echo "$DATA holds files that are not data files ($(basename "$other")); refusing to replace it"; exit 1; fi
fi

# True when the target is the public folder itself (also through a symlink or a longer spelling).
same_dir() { [ -d "$1" ] && [ -d "$2" ] && [ "$(cd "$1" && pwd -P)" = "$(cd "$2" && pwd -P)" ]; }

# The ungated copies must not stay reachable once the gated ones are in place.
drop_public_copy() {
  if [ "${SSP_KEEP_SITE_DATA:-}" = "1" ] || [ ! -f "$DATA/meta.json" ]; then return 0; fi
  if [ -d site/data ] && ! same_dir "$DATA" site/data; then
    rm -rf site/data site/data.next site/data.prev
    echo "removed the public copy in site/data"
  fi
}

# One run at a time (cron and a deploy can overlap).
if command -v flock >/dev/null 2>&1; then
  exec 9>.live-lock
  if ! flock -n 9; then echo "another data update is running"; exit 0; fi
fi

new="$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" 2>/dev/null | cut -f1 || true)"
if [ -z "$new" ]; then echo "no published data yet (or GitHub unreachable); keeping what is here"; exit 0; fi
# Current only when THIS folder holds that version: the marker inside it travels with the files.
if [ -f .live-sha ] && [ "$(cat .live-sha)" = "$new" ] && [ -f "$DATA/meta.json" ] \
   && [ -f "$DATA/.live-sha" ] && [ "$(cat "$DATA/.live-sha")" = "$new" ]; then
  drop_public_copy
  echo "data already current"; exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp" "$DATA.next"' EXIT
curl -fsSL --max-time 120 "https://codeload.github.com/$REPO/tar.gz/$new" -o "$tmp/live.tgz"
tar -xzf "$tmp/live.tgz" -C "$tmp"
src="$(ls -d "$tmp"/*/data 2>/dev/null | head -n 1 || true)"
# Never swap in a set that is missing its index or is not valid JSON.
if [ -z "$src" ] || [ ! -s "$src/meta.json" ] || ! grep -q '"leagues"' "$src/meta.json"; then
  echo "published data looks incomplete; keeping what is here"; exit 0
fi
if command -v php >/dev/null 2>&1; then
  for f in "$src"/*.json; do
    if ! php -r 'exit(is_array(json_decode((string) file_get_contents($argv[1]), true)) ? 0 : 1);' "$f" >/dev/null 2>&1; then
      echo "published file $(basename "$f") is not valid JSON; keeping what is here"; exit 0
    fi
  done
fi

# The private folder is for this user only. Only set that when we are the ones creating it.
case "$DATA" in
  "$PRIVATE"/*) if [ ! -d "$PRIVATE" ]; then mkdir -p "$PRIVATE"; chmod 700 "$PRIVATE"; fi ;;
esac
mkdir -p "$(dirname "$DATA")"

rm -rf "$DATA.next"
mkdir -p "$DATA.next"
cp "$src"/*.json "$DATA.next/"
echo "$new" > "$DATA.next/.live-sha"
rm -rf "$DATA.prev"
if [ -d "$DATA" ]; then mv "$DATA" "$DATA.prev"; fi
mv "$DATA.next" "$DATA"
rm -rf "$DATA.prev"
echo "$new" > .live-sha
echo "data updated to $new"

drop_public_copy
# Filtered copies made from the previous files are of no use now (PHP rebuilds them on demand).
if [ -d "$PRIVATE/cache" ]; then
  find "$PRIVATE/cache" -maxdepth 1 -type f \( -name '*.json' -o -name '*.tmp' \) ! -newer "$DATA/.live-sha" -delete 2>/dev/null || true
fi
