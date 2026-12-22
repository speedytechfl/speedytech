#!/usr/bin/env bash
# Speedy Sports Props: build the data ON THIS WEB SERVER and publish it to private/data/.
#
# This replaces the GitHub updater. Nothing is pushed anywhere: the pipeline (scripts/update.mjs)
# runs here, its output is checked (scripts/verify.mjs), and only a sound set is swapped into
# private/data/, which visitors reach only through site/api/data.php. If anything fails, the
# files that are being served stay exactly as they are and this script exits non-zero.
#
# Run it from cron as the site user (the same user PHP-FPM runs as), every 10 minutes:
#
#   3-59/10 * * * * cd /var/www/SITE && bash deploy/update-data.sh >> private/logs/cron.log 2>&1
#
# It works from any directory, prints ONE line per run, and writes the details to
# private/logs/update.log. A second copy started while one is running exits at once, silently.
#
# What it keeps under private/ (0700, git-ignored):
#   build/            the pipeline's own folder: every file between runs, the ledger included
#   pipeline-cache/   downloaded games (finished games never change) and The Odds API budget
#   data/             what PHP serves; replaced as a whole, only by a checked set
#   logs/             update.log (+ .1 .2 .3) and cron.log
#   backups/          daily copies made by deploy/backup.sh
#   node/             Node 22, installed here once when the server has none
#   env               optional, NAME=value lines, e.g. ODDS_API_KEY=... (never in git)
#
# Switches (environment variables, all optional):
#   SSP_PRIVATE_DIR=/path         the private folder (same variable the PHP code reads)
#   SSP_UPDATE_TIMEOUT=480        hard limit for the pipeline: seconds, or 15m / 1h
#   SSP_KEEP_SITE_DATA=1          do not remove site/data after publishing (development machines)
#   SSP_NODE_VERSION=22.x.y       install this Node 22 release instead of the pinned one
#   SSP_NODE_MAX_MB=1024          memory ceiling for the pipeline's JavaScript heap
#   SSP_MIN_FREE_MB=300           do not start when the disk has less free space than this
#   SSP_REFRESH_APP_LINES=1       this run only: pull pick'em app lines now (spends Odds API credits)
#   SSP_ALLOW_NEW_LEDGER=1        start a NEW track record when no copy can be found anywhere
#   SSP_REPO, SSP_DATA_BRANCH, SSP_LIVE_BRANCH   where the first run looks for the old public state
set -Eeuo pipefail
umask 077
export LC_ALL=C

# A cron job, never a web request: nothing a visitor sends can start it or steer it.
if [ -n "${GATEWAY_INTERFACE:-}" ] || [ -n "${REQUEST_METHOD:-}" ] || [ -n "${REQUEST_URI:-}" ]; then
  echo "update-data.sh does not run inside a web request" >&2
  exit 2
fi

# Newest Node 22 (LTS "Jod") on nodejs.org when this was written, with the SHA-256 of its
# official Linux tarballs. A download must match BOTH the release's SHASUMS256.txt and, for
# this version, the value written here.
NODE_PIN="22.24.0"
NODE_PIN_SHA_X64="041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463"
NODE_PIN_SHA_ARM64="c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85"

# The only names taken from private/env (the ones the pipeline documents). Research-archive
# settings are deliberately not here: the archive is not written from the web server.
ENV_ALLOW=" ODDS_API_KEY ODDS_API_PULL_HOUR_ET ODDS_API_LOOKAHEAD_HOURS ODDS_API_RESERVE ODDS_API_DAY_WEIGHTS ODDS_API_MARKETS_NFL ODDS_API_MARKETS_NBA ODDS_API_MARKETS_MLB ODDS_API_REGIONS LEAGUES "

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

# Test hooks work only together with SSP_TEST_MODE=1 (set by test/deploy-update.test.mjs).
# Outside it their mere presence stops the run, so a stray variable can never swap the pipeline.
TEST_MODE=0
if [ "${SSP_TEST_MODE:-}" = "1" ]; then TEST_MODE=1; fi
if [ "$TEST_MODE" != 1 ]; then
  for hook in SSP_PIPELINE_CMD SSP_TEST_NOW SSP_CODELOAD_BASE; do
    if [ -n "${!hook:-}" ]; then
      echo "$hook is a test hook and needs SSP_TEST_MODE=1; refusing to run" >&2
      exit 2
    fi
  done
fi

PRIVATE="${SSP_PRIVATE_DIR:-$ROOT/private}"
case "$PRIVATE" in /*) ;; *) PRIVATE="$ROOT/$PRIVATE" ;; esac
if [ ! -d "$PRIVATE" ]; then mkdir -p "$PRIVATE"; chmod 700 "$PRIVATE"; fi
PRIVATE="$(cd "$PRIVATE" && pwd -P)"
case "$PRIVATE/" in
  "$ROOT/site/"*) echo "the private folder must not be inside the web root (site/)" >&2; exit 2 ;;
esac

BUILD="$PRIVATE/build"
PCACHE="$PRIVATE/pipeline-cache"
DATA="$PRIVATE/data"
LOGS="$PRIVATE/logs"
BACKUPS="$PRIVATE/backups"
LOG="$LOGS/update.log"
LIB="$ROOT/deploy/updater-lib.mjs"
mkdir -p "$BUILD" "$PCACHE" "$LOGS"

# ---------------------------------------------------------------------------------------------
# Logging: details to private/logs/update.log, one summary line to stdout. Secrets never appear.
# ---------------------------------------------------------------------------------------------
SECRETS=()
REPLY=""
scrub() { # scrub <text>: result in REPLY, every known secret value replaced by ***
  REPLY="$1"
  local s
  for s in ${SECRETS[@]+"${SECRETS[@]}"}; do REPLY="${REPLY//"$s"/***}"; done
}
log() {
  local ts
  TZ=UTC printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1
  scrub "$*"
  printf '%s %s\n' "$ts" "$REPLY" >> "$LOG"
}
# Reads a command's output and appends it to the log with a time stamp. With a file name as the
# first argument the plain lines are also kept there (to quote a reason in the summary).
stamp_to_log() {
  local keep="${1:-}" line ts n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    if [ "$n" -gt 4000 ]; then continue; fi # a runaway command cannot fill the disk through the log
    TZ=UTC printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1
    scrub "$line"
    printf '%s   | %s\n' "$ts" "$REPLY" >> "$LOG"
    if [ -n "$keep" ]; then printf '%s\n' "$REPLY" >> "$keep"; fi
  done
  if [ "$n" -gt 4000 ]; then log "  | ($((n - 4000)) more lines not logged)"; fi
}
rotate() { # rotate <file>: at about 1 MB the file becomes .1, the older ones move up, three are kept
  local f="$1" max="${SSP_LOG_MAX_BYTES:-1048576}" size i
  if [ ! -f "$f" ]; then return 0; fi
  size="$(stat -c %s "$f" 2>/dev/null || echo 0)"
  if [ "$size" -lt "$max" ]; then return 0; fi
  for i in 2 1; do
    if [ -f "$f.$i" ]; then mv -f "$f.$i" "$f.$((i + 1))"; fi
  done
  mv -f "$f" "$f.1"
}

STARTED="$(date +%s)"
SUMMARY_DONE=0
RUN_TMP=""
OWN_NEXT=0
ERR_LINE="?"
NOTES=""
note() { NOTES="$NOTES; $1"; }
finish() { # finish <exit code> <one line>: the run's single summary line, then exit
  local rc="$1" word="ok" ts
  if [ "$rc" != 0 ]; then word="FAILED"; fi
  TZ=UTC printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1
  scrub "update-data $word in $(( $(date +%s) - STARTED ))s: $2$NOTES"
  printf '%s == %s\n' "$ts" "$REPLY" >> "$LOG" 2>/dev/null || true
  printf '%s %s\n' "$ts" "$REPLY"
  SUMMARY_DONE=1
  exit "$rc"
}
on_exit() {
  local rc=$?
  trap - EXIT
  if [ -n "$RUN_TMP" ]; then rm -rf "$RUN_TMP"; fi
  if [ "$OWN_NEXT" = 1 ]; then rm -rf "$PRIVATE/data.next"; fi
  if [ "$SUMMARY_DONE" != 1 ]; then
    if [ "$rc" = 0 ]; then rc=1; fi
    local ts
    TZ=UTC printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1
    printf '%s == update-data FAILED: stopped unexpectedly near line %s (exit %s); the served data is unchanged\n' "$ts" "$ERR_LINE" "$rc" >> "$LOG" 2>/dev/null || true
    printf '%s update-data FAILED: stopped unexpectedly near line %s (exit %s); the served data is unchanged; see %s\n' "$ts" "$ERR_LINE" "$rc" "$LOG"
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'ERR_LINE=$LINENO' ERR
trap 'finish 143 "stopped by a signal; the served data is unchanged"' TERM INT HUP

# ---------------------------------------------------------------------------------------------
# One run at a time.
# ---------------------------------------------------------------------------------------------
if ! command -v flock >/dev/null 2>&1; then finish 1 "flock is not installed (package util-linux); refusing to run without a lock"; fi
exec 9>"$PRIVATE/.update-lock"
if ! flock -n 9; then
  log "another update is still running; this one stops here"
  SUMMARY_DONE=1
  exit 0
fi

rotate "$LOG"
rotate "$LOGS/cron.log"
log "---- run starts (pid $$) in $ROOT"

for tool in timeout curl tar sha256sum cmp find df; do
  if ! command -v "$tool" >/dev/null 2>&1; then finish 1 "$tool is not installed"; fi
done

LIMIT="${SSP_UPDATE_TIMEOUT:-480}"
if [[ ! "$LIMIT" =~ ^[0-9]+[smh]?$ ]]; then finish 1 "SSP_UPDATE_TIMEOUT must be seconds or like 8m / 1h"; fi
MIN_FREE_MB="${SSP_MIN_FREE_MB:-300}"
if [[ ! "$MIN_FREE_MB" =~ ^[0-9]+$ ]]; then finish 1 "SSP_MIN_FREE_MB must be a number"; fi
NODE_MAX_MB="${SSP_NODE_MAX_MB:-1024}"
if [[ ! "$NODE_MAX_MB" =~ ^[0-9]+$ ]]; then finish 1 "SSP_NODE_MAX_MB must be a number"; fi

# A full disk hurts every site on the server: stop before adding to it.
free_kb="$(df -Pk "$PRIVATE" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
if [[ "$free_kb" =~ ^[0-9]+$ ]] && [ "$free_kb" -lt $((MIN_FREE_MB * 1024)) ]; then
  finish 1 "only $((free_kb / 1024)) MB free on the disk (need $MIN_FREE_MB MB); nothing was downloaded, the served data is unchanged"
fi

# Leftovers of a run that was killed. We hold the lock, so nothing else is using them.
rm -rf "$PRIVATE"/.run.* "$PRIVATE"/.node-install.*
find "$BUILD" -maxdepth 1 -type f -name '*.tmp' -delete 2>/dev/null || true
RUN_TMP="$(mktemp -d "$PRIVATE/.run.XXXXXX")"

# The lock deploy/fetch-data.sh takes. Held around every change to private/data so the two
# scripts can never interleave their swaps (both use private/data.next and private/data.prev).
LIVE_LOCKED=0
live_lock() {
  # A repository folder we cannot write to has no fetch-data.sh running in it either.
  if ! { exec 8>"$ROOT/.live-lock"; } 2>/dev/null; then LIVE_LOCKED=0; return 0; fi
  if ! flock -w 90 8; then exec 8>&-; return 1; fi
  LIVE_LOCKED=1
}
live_unlock() {
  if [ "$LIVE_LOCKED" = 1 ]; then flock -u 8 2>/dev/null || true; exec 8>&-; LIVE_LOCKED=0; fi
}

# A swap that was cut between its two renames leaves data.prev and no data: put it back.
if [ ! -d "$DATA" ] && [ -d "$PRIVATE/data.prev" ]; then
  if live_lock; then
    if [ ! -d "$DATA" ] && [ -d "$PRIVATE/data.prev" ]; then
      mv "$PRIVATE/data.prev" "$DATA"
      log "WARNING: private/data was missing and private/data.prev was there (an interrupted swap): the previous set was put back"
    fi
    live_unlock
  fi
fi

# ---------------------------------------------------------------------------------------------
# Node 22: private/node if it works, else a system node >= 22, else download and verify once.
# ---------------------------------------------------------------------------------------------
NODE=""
NODE_DESC=""
fetch() { # fetch <url> <file> <max seconds>
  local proto="=https"
  if [ "$TEST_MODE" = 1 ]; then proto="=https,file"; fi
  curl -fsSL --proto "$proto" --proto-redir "$proto" --retry 2 --connect-timeout 20 --max-time "$3" --max-filesize 200000000 -o "$2" "$1"
}
install_node() {
  local ver="${SSP_NODE_VERSION:-$NODE_PIN}" base="${SSP_NODE_DIST_BASE:-https://nodejs.org/dist}" arch pin name tmp want got v
  case "$(uname -m)" in
    x86_64|amd64) arch="x64"; pin="$NODE_PIN_SHA_X64" ;;
    aarch64|arm64) arch="arm64"; pin="$NODE_PIN_SHA_ARM64" ;;
    *) finish 1 "no Node download for this machine type ($(uname -m)); install Node 22 by hand" ;;
  esac
  if [[ ! "$ver" =~ ^22\.[0-9]+\.[0-9]+$ ]]; then finish 1 "SSP_NODE_VERSION must be a Node 22 release such as $NODE_PIN"; fi
  if [ "$TEST_MODE" != 1 ] && [[ "$base" != https://* ]]; then finish 1 "SSP_NODE_DIST_BASE must be an https address"; fi
  name="node-v$ver-linux-$arch"
  tmp="$(mktemp -d "$PRIVATE/.node-install.XXXXXX")"
  log "node: none usable here; downloading $name.tar.gz from $base"
  if ! fetch "$base/v$ver/SHASUMS256.txt" "$tmp/SHASUMS256.txt" 60 2>>"$LOG"; then
    rm -rf "$tmp"; finish 1 "could not download the Node $ver checksum list from $base; Node was not installed"
  fi
  want="$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt" | head -n 1)"
  if [[ ! "$want" =~ ^[0-9a-f]{64}$ ]]; then
    rm -rf "$tmp"; finish 1 "the Node $ver checksum list has no entry for $name.tar.gz; Node was not installed"
  fi
  if [ "$ver" = "$NODE_PIN" ] && [ "$want" != "$pin" ]; then
    rm -rf "$tmp"; finish 1 "the Node $ver checksum list does not match the checksum pinned in deploy/update-data.sh; Node was not installed"
  fi
  if ! fetch "$base/v$ver/$name.tar.gz" "$tmp/node.tar.gz" 600 2>>"$LOG"; then
    rm -rf "$tmp"; finish 1 "could not download $name.tar.gz from $base; Node was not installed"
  fi
  got="$(sha256sum "$tmp/node.tar.gz" | cut -d ' ' -f 1)"
  if [ "$got" != "$want" ]; then
    rm -rf "$tmp"; finish 1 "the downloaded $name.tar.gz does not match its SHA-256 (got $got, expected $want); it was deleted and Node was not installed"
  fi
  log "node: SHA-256 verified ($got)"
  # Only the program itself is unpacked (no npm, no headers): this project has no dependencies.
  mkdir "$tmp/node"
  if ! tar -xzf "$tmp/node.tar.gz" -C "$tmp/node" --strip-components=1 --no-same-owner "$name/bin/node" "$name/LICENSE" 2>>"$LOG"; then
    rm -rf "$tmp"; finish 1 "could not unpack $name.tar.gz; Node was not installed"
  fi
  v="$("$tmp/node/bin/node" --version 2>/dev/null || true)"
  if [ "$v" != "v$ver" ]; then
    rm -rf "$tmp"; finish 1 "the unpacked Node does not run here (it reported '${v:-nothing}'); Node was not installed"
  fi
  # Into place by rename: private/node is either the old one, or the complete new one.
  rm -rf "$PRIVATE/node.old"
  if [ -e "$PRIVATE/node" ]; then mv "$PRIVATE/node" "$PRIVATE/node.old"; fi
  mv "$tmp/node" "$PRIVATE/node"
  rm -rf "$PRIVATE/node.old" "$tmp"
  NODE="$PRIVATE/node/bin/node"
  NODE_DESC="private/node $v (installed now, checksum verified)"
  note "installed Node $v"
}
find_node() {
  local v sys
  if [ -x "$PRIVATE/node/bin/node" ]; then
    v="$("$PRIVATE/node/bin/node" --version 2>/dev/null || true)"
    if [[ "$v" =~ ^v22\.[0-9]+\.[0-9]+$ ]]; then NODE="$PRIVATE/node/bin/node"; NODE_DESC="private/node $v"; return 0; fi
    log "node: private/node is not a working Node 22 (it reported '${v:-nothing}')"
  fi
  sys="$(command -v node 2>/dev/null || true)"
  if [ -n "$sys" ]; then
    v="$("$sys" --version 2>/dev/null || true)"
    if [[ "$v" =~ ^v([0-9]+)\.[0-9]+\.[0-9]+ ]] && [ "${BASH_REMATCH[1]}" -ge 22 ]; then NODE="$sys"; NODE_DESC="system node $v ($sys)"; return 0; fi
    log "node: the system node ($sys, ${v:-no version}) is older than 22"
  fi
  install_node
}
find_node
log "node: $NODE_DESC"
# The helper's answers are read from its standard output only; anything Node itself prints
# (warnings) goes to the log, so it can never be mistaken for an answer.
helper() { NODE_NO_WARNINGS=1 "$NODE" "$LIB" "$@" 2>>"$LOG"; }

# Be a good neighbour: lowest CPU and disk priority that still gets the work done.
RUN=()
if command -v nice >/dev/null 2>&1; then RUN+=(nice -n 10); fi
if command -v ionice >/dev/null 2>&1 && ionice -c2 -n7 true >/dev/null 2>&1; then RUN+=(ionice -c2 -n7); fi

# ---------------------------------------------------------------------------------------------
# Optional settings from private/env. Parsed, never executed: NAME=value lines, known names only.
# ---------------------------------------------------------------------------------------------
PIPE_NAMES=()
PIPE_VALUES=()
load_env_file() {
  local file="$PRIVATE/env" line name value n=0 ignored=0 mode
  local line_re='^([A-Za-z_][A-Za-z0-9_]*)=(.*)$' value_re='^[A-Za-z0-9_.,:/@%+=-]*$' skip_re='^[[:space:]]*(#.*)?$'
  if [ ! -f "$file" ]; then return 0; fi
  mode="$(stat -c %a "$file" 2>/dev/null || echo "")"
  case "$mode" in
    ""|?00) ;;
    *) log "WARNING: private/env can be read by other users (mode $mode); run: chmod 600 private/env" ;;
  esac
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    if [[ "$line" =~ $skip_re ]]; then continue; fi
    if [[ ! "$line" =~ $line_re ]]; then
      ignored=$((ignored + 1)); log "private/env line $n ignored: not of the form NAME=value"; continue
    fi
    name="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    if [[ "$ENV_ALLOW" != *" $name "* ]]; then
      ignored=$((ignored + 1)); log "private/env line $n ignored: $name is not a setting the pipeline reads"; continue
    fi
    # One pair of plain quotes around the whole value is tolerated; what is inside must still pass.
    if [ "${#value}" -ge 2 ]; then
      case "$value" in
        \"*\") value="${value:1:${#value}-2}" ;;
        \'*\') value="${value:1:${#value}-2}" ;;
      esac
    fi
    if [ "${#value}" -gt 512 ] || [[ ! "$value" =~ $value_re ]]; then
      ignored=$((ignored + 1)); log "private/env line $n ignored: the value of $name has a character that is not allowed (letters, digits and _ . , : / @ % + = - only)"; continue
    fi
    if [ -z "$value" ]; then continue; fi
    PIPE_NAMES+=("$name")
    PIPE_VALUES+=("$value")
    case "$name" in
      *KEY*|*TOKEN*|*SECRET*) if [ "${#value}" -ge 6 ]; then SECRETS+=("$value"); fi ;;
    esac
  done < "$file"
  log "private/env: ${#PIPE_NAMES[@]} setting(s) read (${PIPE_NAMES[*]:-none})"
  if [ "$ignored" -gt 0 ]; then note "private/env: $ignored line(s) ignored, see the log"; fi
}
# Secrets come from private/env only; the research archive and GitHub's own switches stay off.
unset ODDS_API_KEY ODDS_API_FORCE ARCHIVE_REPO ARCHIVE_TOKEN ARCHIVE_DIR ARCHIVE_REMOTE GITHUB_ACTIONS GITHUB_OUTPUT GITHUB_STEP_SUMMARY
load_env_file
has_key=0
for name in ${PIPE_NAMES[@]+"${PIPE_NAMES[@]}"}; do
  if [ "$name" = "ODDS_API_KEY" ]; then has_key=1; fi
done
if [ "${SSP_REFRESH_APP_LINES:-}" = "1" ]; then
  if [ "$has_key" = 1 ]; then PIPE_NAMES+=("ODDS_API_FORCE"); PIPE_VALUES+=("1"); log "app lines: forced refresh asked for this run"
  else log "SSP_REFRESH_APP_LINES=1 ignored: private/env has no ODDS_API_KEY"; fi
fi
# with_pipeline_env <command...>: the command with the pipeline's settings in its environment.
# Exported inside a subshell, so a key never appears on a command line (ps) or in this shell.
with_pipeline_env() {
  (
    for i in "${!PIPE_NAMES[@]}"; do export "${PIPE_NAMES[$i]}=${PIPE_VALUES[$i]}"; done
    export OUT_DIR="$BUILD" CACHE_DIR="$PCACHE"
    exec "$@"
  )
}

# ---------------------------------------------------------------------------------------------
# The track record. First run: seed private/build from what already exists, so the ledger is
# never restarted from zero. Every run: continue from the best copy and remember where we began.
# ---------------------------------------------------------------------------------------------
copy_json() { # copy_json <from dir> <to dir> all|missing   (plain files only, never links)
  local f
  if [ ! -d "$1" ]; then return 0; fi
  for f in "$1"/*.json; do
    if [ ! -f "$f" ] || [ -L "$f" ]; then continue; fi
    if [ "$3" = "missing" ] && [ -e "$2/$(basename "$f")" ]; then continue; fi
    cp "$f" "$2/$(basename "$f").seed.tmp"
    mv -f "$2/$(basename "$f").seed.tmp" "$2/$(basename "$f")"
  done
}
put_file() { cp "$1" "$2.put.tmp"; mv -f "$2.put.tmp" "$2"; } # whole file or nothing
keep_displaced() { # a ledger copy we are not continuing from is kept, never thrown away
  mkdir -p "$BACKUPS"
  local to
  to="$BACKUPS/displaced-track-$(date -u +%Y%m%d-%H%M%S)-$1.json"
  cp "$2" "$to"
  log "  that copy was kept as ${to#"$PRIVATE/"}"
}

SEEDED=""
seed_from_github() {
  local repo="${SSP_REPO:-speedytechfl/speedytech}" base="https://codeload.github.com" branch dir got=""
  if [ "$TEST_MODE" = 1 ] && [ -n "${SSP_CODELOAD_BASE:-}" ]; then base="$SSP_CODELOAD_BASE"; fi
  if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then log "SEED: SSP_REPO is not owner/name"; return 1; fi
  for branch in "${SSP_DATA_BRANCH:-data}" "${SSP_LIVE_BRANCH:-live}"; do
    if [[ ! "$branch" =~ ^[A-Za-z0-9_.-]+$ ]]; then continue; fi
    dir="$RUN_TMP/seed-$branch"
    mkdir -p "$dir"
    if fetch "$base/$repo/tar.gz/refs/heads/$branch" "$dir.tgz" 120 2>>"$LOG" \
       && tar -xzf "$dir.tgz" -C "$dir" --no-same-owner --no-same-permissions 2>>"$LOG"; then
      got="$got $branch"
      log "SEED: downloaded the public '$branch' branch of $repo"
    else
      log "SEED: the public '$branch' branch of $repo could not be downloaded"
    fi
  done
  if [ -z "$got" ]; then return 1; fi
  # The live branch holds the whole board under data/; the data branch holds the ledger, the
  # line history and The Odds API budget at its top. scripts/state.mjs merges them the way
  # the workflow did (most history wins; "actions cache" in its output = the live branch copy).
  dir="$(find "$RUN_TMP/seed-${SSP_LIVE_BRANCH:-live}" -mindepth 2 -maxdepth 2 -type d -name data 2>/dev/null | head -n 1 || true)"
  if [ -n "$dir" ]; then copy_json "$dir" "$BUILD" missing; fi
  dir="$(find "$RUN_TMP/seed-${SSP_DATA_BRANCH:-data}" -mindepth 2 -maxdepth 2 -type f -name track.json 2>/dev/null | head -n 1 || true)"
  if [ -n "$dir" ]; then
    with_pipeline_env "$NODE" scripts/state.mjs restore --branch-dir "$(dirname "$dir")" 2>&1 | stamp_to_log || true
  fi
  if ! helper ledger "$BUILD/track.json" >/dev/null 2>&1; then return 1; fi
  SEEDED="GitHub (public branches:$got)"
}
seed_build() {
  local out best src other
  out="$(helper pick "private/data=$DATA/track.json" "site/data=$ROOT/site/data/track.json" || true)"
  best="${out%%$'\n'*}"
  log "SEED: private/build has no track record yet; looking for one to continue from"
  if [ -n "$out" ]; then printf '%s\n' "$out" | tail -n +2 | stamp_to_log; fi
  src=""
  case "$best" in
    "private/data "*) src="$DATA"; other="$ROOT/site/data" ;;
    "site/data "*) src="$ROOT/site/data"; other="$DATA" ;;
  esac
  # A local copy with a broken seal is the last resort: try the public copy first.
  if [ -n "$src" ] && [ "${best##* }" = "corrupt" ]; then
    if seed_from_github; then src=""; else log "SEED: WARNING: continuing from a local copy whose seal is broken (nothing better was found)"; fi
  fi
  if [ -n "$src" ]; then
    copy_json "$src" "$BUILD" all
    copy_json "$other" "$BUILD" missing
    SEEDED="${best% *}"
  elif [ -z "$SEEDED" ]; then
    seed_from_github || true
  fi
  if [ -n "$SEEDED" ]; then
    log "SEED: private/build seeded from $SEEDED: $(helper ledger "$BUILD/track.json" || true)"
    note "track record seeded from $SEEDED"
    return 0
  fi
  if [ "${SSP_ALLOW_NEW_LEDGER:-}" = "1" ]; then
    log "SEED: WARNING: no track record found anywhere; SSP_ALLOW_NEW_LEDGER=1, so a NEW one starts now"
    note "NEW track record started (SSP_ALLOW_NEW_LEDGER=1)"
    return 0
  fi
  finish 1 "no track record to continue from (none in private/data or site/data, and the public copy could not be downloaded); nothing was run. Put track.json into private/build/, or set SSP_ALLOW_NEW_LEDGER=1 to start a new one"
}

SUPERSEDED_SUM=""
reconcile_ledger() {
  local mine="$BUILD/track.json" served="$DATA/track.json" out best
  if [ ! -f "$served" ] || cmp -s "$served" "$mine"; then return 0; fi
  out="$(helper pick "build=$mine" "served=$served" || true)"
  best="${out%%$'\n'*}"
  case "$best" in
    "served "*)
      log "WARNING: the track record being served (private/data) is ahead of the one in private/build; continuing from the served one"
      printf '%s\n' "$out" | tail -n +2 | stamp_to_log
      if [ -f "$mine" ]; then keep_displaced build "$mine"; fi
      put_file "$served" "$mine"
      note "continued from the served track record"
      ;;
    "build "*)
      # Normally the build copy is simply newer. If it would also LOSE something against the
      # served copy, the two have diverged (deploy/fetch-data.sh put another copy there):
      # the build copy wins by the ledger rules, and the served copy is kept on the side.
      if ! helper check "$served" "$mine" >/dev/null 2>&1; then
        log "WARNING: the track record in private/data is a different line of history than private/build (was deploy/fetch-data.sh run?); private/build is kept"
        printf '%s\n' "$out" | tail -n +2 | stamp_to_log
        keep_displaced served "$served"
        SUPERSEDED_SUM="$(sha256sum "$served" | cut -d ' ' -f 1)"
        note "private/data held a different track record (kept in backups)"
      fi
      ;;
  esac
}

if ! helper ledger "$BUILD/track.json" >/dev/null 2>&1; then
  if [ -e "$BUILD/track.json" ]; then
    mkdir -p "$BACKUPS"
    cp "$BUILD/track.json" "$BACKUPS/displaced-track-$(date -u +%Y%m%d-%H%M%S)-unreadable.json"
    log "WARNING: private/build/track.json is not a readable track record; it was kept in backups and a good copy is looked for"
  fi
  seed_build
fi
# private/.last-publish remembers what this script put into private/data (time and fingerprint).
# Nothing of ours is kept inside private/data itself: that folder holds data files only.
data_print() { cat "$DATA/meta.json" "$DATA/track.json" 2>/dev/null | sha256sum | cut -d ' ' -f 1; }
if [ -f "$DATA/meta.json" ] && [ -f "$PRIVATE/.last-publish" ]; then
  if [ "$(cut -d ' ' -f 2 "$PRIVATE/.last-publish" 2>/dev/null || true)" != "$(data_print)" ]; then
    log "WARNING: private/data was changed by something other than this script since the last publish (deploy/fetch-data.sh still in cron?)"
    note "private/data had been replaced by another script"
  fi
fi
reconcile_ledger
BEFORE="$RUN_TMP/track-before.json"
if [ -f "$BUILD/track.json" ]; then
  cp "$BUILD/track.json" "$BEFORE"
  log "track record at start: $(helper ledger "$BEFORE" || true)"
fi

# ---------------------------------------------------------------------------------------------
# The pipeline: the workflow's build steps, in its order. scripts/update.mjs downloads, builds
# and runs the tracker itself; then the ledger guard; then scripts/verify.mjs.
# ---------------------------------------------------------------------------------------------
PIPELINE=("$NODE" "--max-old-space-size=$NODE_MAX_MB" scripts/update.mjs)
if [ "$TEST_MODE" = 1 ] && [ -n "${SSP_PIPELINE_CMD:-}" ]; then PIPELINE=("$SSP_PIPELINE_CMD"); fi
log "pipeline starts (limit $LIMIT, ${RUN[*]:-no nice})"
set +e
with_pipeline_env ${RUN[@]+"${RUN[@]}"} timeout -k 20 "$LIMIT" "${PIPELINE[@]}" 2>&1 | stamp_to_log "$RUN_TMP/pipeline.out"
pipe_rc="${PIPESTATUS[0]}"
set -e

# Protect the track record whatever else happened (the workflow's "guard" step).
guard_out="$(helper check "$BEFORE" "$BUILD/track.json")" && guard_rc=0 || guard_rc=$?
if [ "$guard_rc" != 0 ]; then
  if [ -f "$BEFORE" ]; then
    put_file "$BEFORE" "$BUILD/track.json"
    log "TRACK RECORD PROTECTED: $guard_out. The previous track record was put back in private/build; nothing is published from this run."
  else
    log "TRACK RECORD PROBLEM: $guard_out"
  fi
fi
if [ "$pipe_rc" != 0 ]; then
  why="the pipeline failed (exit $pipe_rc)"
  if [ "$pipe_rc" = 124 ] || [ "$pipe_rc" = 137 ]; then why="the pipeline hit the time limit ($LIMIT) and was stopped; what it downloaded is kept and the next run continues from there"; fi
  last="$(grep -v '^[[:space:]]*$' "$RUN_TMP/pipeline.out" 2>/dev/null | tail -n 1 | cut -c 1-160 || true)"
  finish 1 "$why; the served data is unchanged${last:+ (last output: $last)}"
fi
if [ "$guard_rc" != 0 ]; then
  if [ -f "$BEFORE" ]; then put_back="the previous track record was put back in private/build and "; else put_back=""; fi
  finish 1 "TRACK RECORD WENT BACKWARDS: $guard_out; the run was not published, ${put_back}the served data is unchanged"
fi

# Check exactly the bytes that will be served: a copy of the build, laid out as a site.
STAGE="$RUN_TMP/site"
mkdir -p "$STAGE/data"
copy_json "$BUILD" "$STAGE/data" all
for page in index.html app.js app.css; do
  if [ -f "$ROOT/site/$page" ]; then cp "$ROOT/site/$page" "$STAGE/$page"; fi
done
set +e
with_pipeline_env env "SITE_DIR=$STAGE" timeout -k 10 180 "$NODE" scripts/verify.mjs 2>&1 | stamp_to_log "$RUN_TMP/verify.out"
verify_rc="${PIPESTATUS[0]}"
set -e
if [ "$verify_rc" != 0 ]; then
  first="$(grep -m 1 '^ERROR: ' "$RUN_TMP/verify.out" 2>/dev/null | cut -c 8-200 || true)"
  finish 1 "the check before publishing failed${first:+: $first}; the served data is unchanged"
fi

# ---------------------------------------------------------------------------------------------
# Publish: only a set that passed everything, swapped in as a whole.
# ---------------------------------------------------------------------------------------------
if ! live_lock; then finish 1 "deploy/fetch-data.sh held its lock for 90 seconds; not published this run, the served data is unchanged"; fi
prev_track="-"
if [ -f "$DATA/track.json" ]; then
  prev_track="$DATA/track.json"
  if [ -n "$SUPERSEDED_SUM" ] && [ "$(sha256sum "$DATA/track.json" | cut -d ' ' -f 1)" = "$SUPERSEDED_SUM" ]; then prev_track="$BEFORE"; fi
fi
summary="$(helper prepublish "$STAGE/data" "$prev_track" "$DATA")" && pre_rc=0 || pre_rc=$?
if [ "$pre_rc" = 3 ]; then
  log "TRACK RECORD PROTECTED: against the served copy, $summary. Nothing is published."
  finish 1 "TRACK RECORD WENT BACKWARDS against the served copy: $summary; not published, the served data is unchanged"
elif [ "$pre_rc" != 0 ]; then
  finish 1 "the new set is not sound: $summary; the served data is unchanged"
fi

rm -rf "$PRIVATE/data.next"
OWN_NEXT=1
mkdir "$PRIVATE/data.next"
cp "$STAGE/data"/*.json "$PRIVATE/data.next/"
# deploy/fetch-data.sh calls the folder current when this marker equals the public branch's
# commit. Carrying it forward keeps a leftover fetch-data.sh run from overwriting these files
# with the old public copy; data.php does not read it.
if [ -f "$DATA/.live-sha" ] && [ ! -L "$DATA/.live-sha" ]; then cp -p "$DATA/.live-sha" "$PRIVATE/data.next/.live-sha"; fi
: > "$RUN_TMP/publish-stamp"
if ! swap_out="$(helper swap "$DATA" "$PRIVATE/data.next" "$PRIVATE/data.prev")"; then
  live_unlock
  finish 1 "the swap into private/data failed: $swap_out"
fi
OWN_NEXT=0
live_unlock
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(data_print)" > "$PRIVATE/.last-publish.tmp"
mv -f "$PRIVATE/.last-publish.tmp" "$PRIVATE/.last-publish"
log "published: $summary"

# Filtered copies PHP made from the previous files are of no use now (it rebuilds them on demand).
if [ -d "$PRIVATE/cache" ]; then
  find "$PRIVATE/cache" -maxdepth 1 -type f \( -name '*.json' -o -name '*.tmp' \) ! -newer "$RUN_TMP/publish-stamp" -delete 2>/dev/null || true
fi

# site/data is a copy anyone can download without an account: it goes once the gated set is in place.
if [ "${SSP_KEEP_SITE_DATA:-}" != "1" ] && [ -f "$DATA/meta.json" ] && [ -d "$ROOT/site/data" ]; then
  if [ "$(cd "$ROOT/site/data" && pwd -P)" != "$DATA" ]; then
    rm -rf "$ROOT/site/data" "$ROOT/site/data.next" "$ROOT/site/data.prev"
    log "removed the public copy in site/data"
    note "removed site/data"
  fi
fi

# ---------------------------------------------------------------------------------------------
# Once a day, on the first good run after 08:00 UTC: backups and a little housekeeping.
# ---------------------------------------------------------------------------------------------
now="$(date -u +%s)"
if [ "$TEST_MODE" = 1 ] && [[ "${SSP_TEST_NOW:-}" =~ ^[0-9]+$ ]]; then now="$SSP_TEST_NOW"; fi
today="$(date -u -d "@$now" +%Y-%m-%d)"
hour="$(date -u -d "@$now" +%H)"
if [ "$((10#$hour))" -ge 8 ] && [ "$(cat "$PRIVATE/.backup-day" 2>/dev/null || true)" != "$today" ]; then
  find "$PCACHE" -type f -name '*.tmp' -mmin +120 -delete 2>/dev/null || true
  set +e
  SSP_PRIVATE_DIR="$PRIVATE" timeout -k 10 600 bash "$ROOT/deploy/backup.sh" 2>&1 | stamp_to_log
  backup_rc="${PIPESTATUS[0]}"
  set -e
  if [ "$backup_rc" = 0 ]; then
    printf '%s\n' "$today" > "$PRIVATE/.backup-day"
    note "daily backup made"
  else
    log "WARNING: deploy/backup.sh failed (exit $backup_rc); it is tried again on the next run"
    note "DAILY BACKUP FAILED (see the log)"
  fi
fi

finish 0 "published $summary"
