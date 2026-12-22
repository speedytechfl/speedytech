# Accounts, trial, promo codes and payments: operator notes

Plain PHP 8.3 (extensions: `pdo_sqlite`, `curl`; `sodium` is used when present). No Composer, no
framework. The code is in `server/`, outside the web root. `site/api/*.php` are five-line entry
points that load it. Nothing in this repository holds a secret: every key, password hash and
setting lives in the private folder on the server.

## Where the state lives

Everything is under one private folder: `private/` in the repository root, or wherever the
environment variable `SSP_PRIVATE_DIR` points. It is created on first use with mode 0700 and is
git-ignored.

| Path | What it is |
| --- | --- |
| `private/ssp.sqlite` (plus `-wal`, `-shm`) | Accounts, sessions, promo codes, settings, the Stripe key and webhook secret |
| `private/data/*.json` | The data files, written by `deploy/fetch-data.sh` |
| `private/cache/` | Filtered copies of the data for free visitors. Safe to delete at any time |
| `private/php-error.log` | Errors. Visitors only ever see a plain "something went wrong" |

If you set `SSP_PRIVATE_DIR`, set it in all three places: the PHP-FPM pool (`env[SSP_PRIVATE_DIR] = ...`),
the cron job, and your shell when you run the tools in `deploy/`.

**One system user.** PHP-FPM, the cron job and anything you run by hand in `deploy/` must run as
the same user, because the private folder is readable by its owner only. If they differ, either
the site cannot open its database (every `api/` call answers 500 and the pages show no data) or
the data never arrives. Compare `ls -ld private` with the user shown by `ps -eo user,comm | grep php-fpm`. Over SSH use
`sudo -u <php user> ...` if you log in as someone else. `deploy/set-claim.php` refuses to run as
the wrong user.

## Going live, in order

1. Paste `deploy/nginx-rule.conf` into the host's custom nginx rule box and reload nginx.
   Check: `https://<site>/data/meta.json` must answer 404.
2. Run `bash deploy/fetch-data.sh` once as the PHP user. It fills `private/data/` and **removes
   `site/data/`**, the old public copy. Keep the cron job (every 5 minutes) pointing at the same script.
   Check: `https://<site>/api/data.php?f=meta` answers with JSON.
3. Become the admin (next section).
4. Connect Stripe in the admin page, with a test key first (section after that).

## The first admin

There is no default password. Over SSH, as the PHP user:

```
php deploy/set-claim.php
```

It asks for a code (12 characters or more; make up a long one) and stores only its SHA-256.
Then create an account on the site, open Account, and enter the code. That account becomes the
admin and the code is erased. While an admin exists the tool does nothing and the claim form is
closed. More admins are made from the admin page (Users). The last admin cannot be deleted or
demoted.

Locked out (the only admin forgot the password)? Remove the admin flag in the database, install
a new claim code, claim it with any account you can sign in to (a new one is fine), and then
make a reset link for the old account in the admin page.

```
php -r '(new PDO("sqlite:private/ssp.sqlite"))->exec("UPDATE users SET is_admin = 0");'
php deploy/set-claim.php
```

## The site address

Every link the server makes (password reset links, the pages Stripe sends a customer back to,
the webhook address registered at Stripe) starts with one stored address, the setting "site
address" in the admin page (`siteOrigin`, for example `https://www.example.com`). It is filled in
by itself the first time an admin claims the site or connects Stripe, from the address that
request came in on, and after that only the admin page changes it. The `Host` header of a
request never changes it, so nobody can make the site hand out links to another domain.

Check it once after going live. If the site moves to another domain: change the setting, then
connect Stripe again (same key) so the webhook moves to the new address. Only `https://...`
without a path is accepted (`http://` only for localhost).

## Password resets

The site sends no email. In the admin page, "reset link" on a user gives a link that works once,
for 24 hours. Send it to the customer yourself. Using it signs out every device of that account.

## Stripe

In the admin page paste the **secret key** (`sk_test_...` to try it out, `sk_live_...` for real
cards). The site must be on https. One click then does the rest in your Stripe account:

- finds or creates the product "Speedy Sports Props Premium" and a monthly USD price,
- registers the webhook `https://<site>/api/webhook.php` and stores its signing secret,
- sets up the customer portal (cancel at period end, update card).

The key is stored in `private/ssp.sqlite` and is never sent back to a browser (the admin page
shows the last 4 characters). Changing the price in the admin page creates a new Stripe price for
new subscribers; existing subscribers keep the price they signed up with.

Before taking real money, do one full round with a test key and Stripe's test card
`4242 4242 4242 4242`: subscribe, see Premium on the Account page, cancel in the portal, see the
end date. Then connect the live key. Switching between test and live, or to another Stripe
account, clears the stored subscription details of all users (they belong to the other side);
the admin page warns about it.

Access comes from Stripe's webhook, not from the browser returning from Checkout. If Premium does
not show up after a payment, look at Developers > Webhooks in the Stripe dashboard for failed
deliveries, and at `private/php-error.log`. The admin overview shows when the last webhook arrived.

Only subscriptions to the product "Speedy Sports Props Premium" give access here. The webhook
hears about everything in the Stripe account, so a subscription to any other product is ignored,
even if it names one of this site's users. If you ever create a subscription by hand in the
Stripe dashboard (a gift, an annual deal), use that product and the customer the site created.

Promo codes of the kind "discount" become Stripe coupons the first time someone checks out with
one. Codes of the kind "days" and "lifetime" never touch Stripe.

## One trial and one use of a code per person

Deleting an account and registering again does not give a second trial, and neither does
`name+anything@...` or, for Gmail, another placing of the dots (`googlemail.com` counts as
`gmail.com`). The second registration works normally; it just starts without a trial. The same
goes for a promo code: one use per person, also through a re-made account or an alias.

To know this after an account is deleted the database keeps two small tables, `trial_marks` and
`promo_marks`. They hold no addresses, only a keyed hash (HMAC-SHA256) of the simplified address;
the key is a random value made once and kept in the settings table (`mark_secret`). Without the
database file the hashes mean nothing. To give one person a second trial anyway, use "grant
days" on their account in the admin page.

## Backup

One file holds everything that cannot be rebuilt: `private/ssp.sqlite`. Copy it safely while the
site is running:

```
php -r '(new PDO("sqlite:private/ssp.sqlite"))->exec("VACUUM INTO \"/path/outside/the/web/root/ssp-backup.sqlite\"");'
```

(The target file must not exist yet. A plain `cp` of a live database can produce a broken copy.)
The backup contains password hashes and the Stripe secret key: keep it private and off the web
root. To restore: stop PHP-FPM, put the file back as `private/ssp.sqlite`, delete
`ssp.sqlite-wal` and `ssp.sqlite-shm`, start PHP-FPM. Data files and the cache need no backup.

## Visitor addresses and rate limits

Sign-up, login, trial and promo limits count per visitor address, taken from the connection
itself (`REMOTE_ADDR`); forwarded headers are ignored on purpose. Behind a CDN or proxy
(Cloudflare and the like) every visitor would appear to come from the proxy's address and the
limits would hit everybody at once, so nginx's `real_ip` module must put the visitor's address
back into `REMOTE_ADDR` (`set_real_ip_from` the proxy's ranges, `real_ip_header ...`; see
`deploy/nginx-rule.conf`). Do not change the PHP code to trust a header.

**To check it:** the admin overview shows `clientIp`, the address PHP saw for that very request.
Open the admin page from your own connection: it must show your own public address (compare with
any "what is my IP" page), not one of the proxy's. If it shows a proxy address, the `real_ip`
lines are missing or list the wrong ranges.

Wrong passwords: 10 per email from one visitor address in 15 minutes, 30 per address over all
emails, and 100 per email over all addresses together. Somebody guessing at an account therefore
does not lock its owner out, who signs in from another address; only a guessing run from very
many addresses closes an email for up to 15 minutes. A correct sign-in clears the count for that
email on that address.

## What free visitors can see

`site/api/data.php?f=<name>` is the only way to the data files. For Premium accounts it sends the
file as it is. For everyone else it removes every prop line that does not belong to the day's
free game(s) and empties the line history. The filter in `server/data.php` passes on only the
keys it knows (`SSP_LIVE_KEYS`, `SSP_LINES_META_KEYS`). **If the data pipeline adds a new key to
`<league>-live.json`, free visitors will not receive it until it is added there**, after deciding
whether it may be public. When the filter changes, raise `SSP_FILTER_VERSION` so cached copies
are rebuilt.

The track record (`f=track`) is public history plus the picks that are still open, and an open
pick is exactly what Premium sells. Free visitors therefore get every graded pick and all the
totals, but an open pick only when its game is one of the free games (the same games as in the
live files, so the track record follows the slate and the free-games setting). Open plays on
other games are left out, and an entry with an open leg on another game is cut down to its
counters and its already graded legs (`lockedLegs` says how many were withheld; its free-text
`theme` goes too, because it describes the legs). The same rule about new keys applies:
`SSP_TRACK_KEYS` for the top level, `SSP_TRACK_ENTRY_KEYS` for a cut-down entry. A pick counts
as graded only with result win, loss, push or void; any new result word is treated as open
until it is added to `SSP_TRACK_GRADED`.

Remember that the data is also published on the repository's public `live` branch, which the
gate cannot hide.

## Local development and tests

```
scripts/dev-php.sh            # http://127.0.0.1:8094, PHP's built-in server, same 404 rules as production
npm run test:php              # the PHP test suite (own temp folder, own fake Stripe; about 15 seconds)
```

Without `private/data/` the local server reads `site/data/`. `deploy/fetch-data.sh` deletes
`site/data/` by design; on a development machine use `SSP_DATA_DIR=site/data` (static site) or
`SSP_KEEP_SITE_DATA=1`.

The test suite moves the clock with a file in its temp private folder. That switch exists only
when PHP runs from the command line with `SSP_TEST_MODE=1` in the process environment. It cannot
be turned on under PHP-FPM, by a request, or by a header.

## Data built on this server: `deploy/update-data.sh` (operator notes)

`deploy/update-data.sh` runs the data pipeline on the web server and writes straight into
`private/data/`. Nothing is pushed to GitHub and nothing is published anywhere else. It takes
the place of the GitHub updater plus `deploy/fetch-data.sh`; where the sections above say the
data comes from `deploy/fetch-data.sh` or the public `live` branch, that describes the old setup.

### The cron line

As the site user (the user PHP-FPM runs as), `crontab -e`:

```
3-59/10 * * * * cd /var/www/SITE && bash deploy/update-data.sh >> private/logs/cron.log 2>&1
```

Run it once by hand first: `private/logs/` does not exist before the first run, and the first run
has more to do (it installs Node 22 when the server has none, and downloads the season's box
scores: about 830 MB of requests, 40 seconds on a fast line). The pipeline is stopped after 8
minutes by default; a first run that is cut off keeps what it downloaded and the next one
continues, but you can simply give it more time once:

```
cd /var/www/SITE && SSP_UPDATE_TIMEOUT=45m bash deploy/update-data.sh
```

Every run prints one line (`update-data ok in 6s: published 9 files ...` or
`update-data FAILED in ...: <why>; the served data is unchanged`) and exits non-zero on failure.
The details are in `private/logs/update.log`. A run that starts while another is still going
exits at once and prints nothing. To get mail only when something is wrong, use this line
instead (cron mails whatever a job prints):

```
3-59/10 * * * * cd /var/www/SITE && out="$(bash deploy/update-data.sh 2>&1)" || echo "$out"
```

**When you switch over**, take `deploy/fetch-data.sh` out of cron (and out of the site's deploy
script). Until the public `live` branch stops changing, a `fetch-data.sh` run replaces
`private/data/` with the public copy; the next `update-data.sh` run notices, says so in its
summary line (`private/data had been replaced by another script`), and publishes its own set
again. The two scripts share a lock, so they never write the folder at the same moment.

### What is in `private/`

| Path | What it is |
| --- | --- |
| `private/data/` | What PHP serves. Replaced as a whole, and only by a set that passed every check |
| `private/build/` | The pipeline's own folder: the ledger `track.json`, `linehist.json` and every other file between runs. The source of truth; do not delete |
| `private/pipeline-cache/` | Downloaded games (finished games never change) and The Odds API budget. Safe to delete: the next run downloads the season again |
| `private/logs/` | `update.log` (rotated at about 1 MB, three old files kept) and `cron.log` (same) |
| `private/backups/` | Daily copies made by `deploy/backup.sh`, newest 14 of each kind |
| `private/node/` | Node 22, downloaded from nodejs.org on the first run when the server has no Node 22 or newer; its SHA-256 is checked before it is unpacked. Delete the folder to have the version pinned in the script installed afresh |
| `private/env` | Optional settings for the pipeline (next section) |
| `private/cache/` | PHP's filtered copies for free visitors; cleared after every publish |
| `private/.update-lock`, `.last-publish`, `.backup-day` | The lock, what was last published and when, the day of the last backup |

`site/data/` is removed after the first good publish: it is a copy anyone could download
without an account. On a development machine set `SSP_KEEP_SITE_DATA=1`.

### Settings and keys: `private/env`

Optional. Without the file the pipeline runs with free sources only. To add pick'em app lines:

```
printf 'ODDS_API_KEY=%s\n' 'paste-the-key-here' > private/env && chmod 600 private/env
```

One `NAME=value` per line, `#` starts a comment. The file is read as text, never run as a
script. Only these names are passed to the pipeline: `ODDS_API_KEY`, `ODDS_API_PULL_HOUR_ET`,
`ODDS_API_LOOKAHEAD_HOURS`, `ODDS_API_RESERVE`, `ODDS_API_DAY_WEIGHTS`, `ODDS_API_MARKETS_NFL`,
`ODDS_API_MARKETS_NBA`, `ODDS_API_MARKETS_MLB`, `ODDS_API_REGIONS`, `LEAGUES`. A value may hold
letters, digits and `_ . , : / @ % + = -` only. Any other line is ignored, and the summary line
says how many were. A key set in the shell or in the crontab is not used: the file is the only
place. The key never appears in a log; a data file that contains it is never published.

To pull app lines right now (the old "refresh app lines" button; it spends credits):
`SSP_REFRESH_APP_LINES=1 bash deploy/update-data.sh`.

The private research archive (`ARCHIVE_REPO`, `ARCHIVE_TOKEN`) is not written from this
server; those names are ignored here.

### The track record is protected

The first run seeds `private/build/` from the best copy of the ledger that exists
(`private/data/`, then `site/data/`; with neither, the public `data` and `live` branches are
downloaded once) and says which one in the log (`SEED: ...`). With no copy anywhere it refuses
to run rather than start from zero (`SSP_ALLOW_NEW_LEDGER=1` overrides that for a new site).

Every run compares the new ledger with the one it started from and with the one being served,
using the rules of `scripts/lib/ledger.mjs`. If picks were lost or the revision went down, the
run is not published, the previous ledger is put back in `private/build/`, and the summary line
starts with `TRACK RECORD WENT BACKWARDS`. A ledger copy that is set aside is never deleted: it
goes to `private/backups/displaced-track-*.json`.

### Backups and restoring

`deploy/backup.sh` runs once a day (first good update after 08:00 UTC) and can be run by hand
at any time. It writes to `private/backups/` (times in the names are UTC):

- `ssp-<date>-<time>.sqlite`: the accounts database, copied with SQLite's `VACUUM INTO` and
  checked with `PRAGMA integrity_check`
- `track-<date>-<time>.json`, `linehist-<date>-<time>.json`: the ledger and the line history

The copies are on the same disk as the originals. Copy `private/backups/` off the server
regularly; the database copy holds password hashes and the Stripe key.

Restore the ledger (as the site user):

```
cd /var/www/SITE
B=private/backups/track-YYYYMMDD-HHMMSS.json
flock private/.update-lock sh -c "cp $B private/build/track.json && cp $B private/data/track.json"
bash deploy/update-data.sh                         # must print "update-data ok"
```

`flock` holds the updater's own lock while the two files are copied (it waits for a run in
progress; a cron run that starts meanwhile exits quietly). Both copies are replaced on purpose:
an older ledger in `private/build/` alone would lose to the newer one being served. The run
after a restore adds `private/data had been replaced by another script` to its summary line;
that is this restore. `linehist-*.json` goes back the same way (`private/build/linehist.json`). Restore the database as described under "Backup" above: stop
PHP-FPM, copy `private/backups/ssp-....sqlite` to `private/ssp.sqlite`, delete
`private/ssp.sqlite-wal` and `private/ssp.sqlite-shm`, start PHP-FPM.

### Forcing a run, and other switches

```
bash deploy/update-data.sh                         # a run right now (waits for nothing; exits quietly if one is running)
tail -n 60 private/logs/update.log                 # what the last run did
SSP_UPDATE_TIMEOUT=45m bash deploy/update-data.sh  # more time, e.g. after deleting private/pipeline-cache
LEAGUES=nba bash deploy/update-data.sh             # one league only; the others keep their files
bash deploy/backup.sh                              # a backup right now
```

Other switches: `SSP_PRIVATE_DIR` (same meaning as for PHP), `SSP_NODE_VERSION=22.x.y`,
`SSP_NODE_MAX_MB` (memory ceiling of the pipeline, default 1024), `SSP_MIN_FREE_MB` (the run
does not start with less free disk space, default 300), `SSP_BACKUP_KEEP` (default 14).

When a run fails, the summary line says why and visitors keep the previous data. Common ones:
`the pipeline hit the time limit` (slow or blocked source; the next run continues),
`the check before publishing failed: ...` (`scripts/verify.mjs` refused the set),
`only N MB free on the disk`, `Node was not installed` (nodejs.org unreachable or a checksum
mismatch; nothing was unpacked). One league failing is not a failed run: that league keeps its
last good files and the line reads `nfl FAILED, still showing data from <time>`.

The tests for all of this are `test/deploy-update.test.mjs` (part of `npm test`). They run the
two scripts in a temporary copy of the repository with a stand-in pipeline.
