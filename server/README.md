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
itself (`REMOTE_ADDR`); forwarded headers are ignored on purpose. If the site is ever put behind a
CDN or proxy (Cloudflare and the like), every visitor will appear to come from the proxy's
address and the limits will hit everybody at once. In that case configure nginx's `real_ip`
module (`set_real_ip_from` the proxy's ranges, `real_ip_header ...`) so that `REMOTE_ADDR` is the
visitor again. Do not change the PHP code to trust a header.

## What free visitors can see

`site/api/data.php?f=<name>` is the only way to the data files. For Premium accounts it sends the
file as it is. For everyone else it removes every prop line that does not belong to the day's
free game(s) and empties the line history. The filter in `server/data.php` passes on only the
keys it knows (`SSP_LIVE_KEYS`, `SSP_LINES_META_KEYS`). **If the data pipeline adds a new key to
`<league>-live.json`, free visitors will not receive it until it is added there**, after deciding
whether it may be public. When the filter changes, raise `SSP_FILTER_VERSION` so cached copies
are rebuilt.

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
