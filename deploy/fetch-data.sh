#!/usr/bin/env bash
# Speedy Sports Props: bring the newest data files onto this web server.
#
# The page code comes from git. The data files (site/data/*.json) are built every ten
# minutes by the GitHub updater and published on the repository's public "live" branch.
# This script downloads that branch and swaps the files in, all at once, so a visitor
# never sees a half-written set. It is safe to run as often as you like: when nothing
# new has been published it stops after one small check.
#
# Run by: the site's deploy script (after each code update) and a cron job (every 5 minutes).
set -euo pipefail

REPO="${SSP_REPO:-speedytechfl/speedytech}"
BRANCH="${SSP_LIVE_BRANCH:-live}"
cd "$(dirname "$0")/.."

new="$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" 2>/dev/null | cut -f1 || true)"
if [ -z "$new" ]; then echo "no published data yet (or GitHub unreachable); keeping what is here"; exit 0; fi
if [ -f .live-sha ] && [ "$(cat .live-sha)" = "$new" ] && [ -f site/data/meta.json ]; then echo "data already current"; exit 0; fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp" site/data.next' EXIT
curl -fsSL --max-time 120 "https://codeload.github.com/$REPO/tar.gz/$new" -o "$tmp/live.tgz"
tar -xzf "$tmp/live.tgz" -C "$tmp"
src="$(ls -d "$tmp"/*/data 2>/dev/null | head -n 1 || true)"
# Never swap in a set that is missing its index or is not valid JSON.
if [ -z "$src" ] || [ ! -s "$src/meta.json" ] || ! grep -q '"leagues"' "$src/meta.json"; then
  echo "published data looks incomplete; keeping what is here"; exit 0
fi

rm -rf site/data.next
mkdir -p site/data.next
cp "$src"/*.json site/data.next/
rm -rf site/data.prev
if [ -d site/data ]; then mv site/data site/data.prev; fi
mv site/data.next site/data
rm -rf site/data.prev
echo "$new" > .live-sha
echo "data updated to $new"
