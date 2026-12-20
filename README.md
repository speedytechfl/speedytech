# Speedy Sports Props

A research tool for prop bettors. For every player prop on today's NFL, NBA and MLB slate it shows
how often the player has gone over that line, the matchup, injuries, line movement and what the
pick'em apps are hanging, then says plainly whether the evidence leans over, under or nowhere.
Every lean is written down before the game and graded after it, so the tool's own record is on the page.

It is a website with no server and no monthly bill. GitHub rebuilds it every 10 minutes and hosts it for free.

**Your site address:** https://speedytechfl.github.io/speedytech/ (works after the three steps below)

---

## Go live: three steps, about five minutes

Do these once, signed in to GitHub as the owner of `speedytechfl/speedytech`.

### 1. Turn on GitHub Pages

1. Open https://github.com/speedytechfl/speedytech
2. Click **Settings** (top row of the repository, far right).
3. In the left menu click **Pages**.
4. Under **Build and deployment**, open the **Source** dropdown and choose **GitHub Actions**.
   There is no Save button; it saves on its own. Do not choose "Deploy from a branch".

### 2. Add your Odds API key (optional, for PrizePicks / Underdog / Pick6 / ParlayPlay lines)

Without a key the site still works: stats, DraftKings lines, injuries and the track record. The key adds the pick'em app lines.

1. **Settings** → left menu **Secrets and variables** → **Actions**.
2. Click **New repository secret**.
3. **Name:** `ODDS_API_KEY` (exactly this, capitals and underscores).
4. **Secret:** paste the key from your the-odds-api.com account email.
5. Click **Add secret**.

That box is the only place the key ever goes. Never paste it into a file, a chat, an issue, the README or the website.
GitHub hides it from everyone, including you, once saved. To replace it, repeat these steps with the new key.

### 3. Run the first update

1. Click **Actions** (top row).
2. In the left list click **Update data and publish**.
3. Click **Run workflow** (right side), leave the branch as it is, click the green **Run workflow** button.
4. Wait for the green tick. The first run downloads three full seasons and takes about 3 to 5 minutes; later runs take about a minute.
5. Open https://github.com/speedytechfl/speedytech/settings/pages to see **"Your site is live at ..."**, or just open the address above.

If the run shows a red cross with "GitHub Pages is not turned on", step 1 was missed: do it, then run again.

### One thing to know about branches

GitHub only runs the every-10-minutes schedule from the repository's **default branch**.

- **Today** the default branch is `claude/intelligent-cori-bn2fa3`, the branch this work lives on, and it is the only branch. Nothing needs merging: once the latest work is pushed to it, the schedule runs.
- **If you ever create a `main` branch and make it the default**, merge `claude/intelligent-cori-bn2fa3` into it first (open a pull request on GitHub, then **Merge pull request**). A default branch without the file `.github/workflows/update.yml` means no automatic updates.

You can see which branch is the default under **Settings → General → Default branch**.

---

## Sharing it

Send friends the address: https://speedytechfl.github.io/speedytech/

Anyone with the link can open it; there is no login. It works on phones. The site asks search engines not to list it, but treat the link as public.
Each person's saved entries stay in their own browser; nobody sees anyone else's.

---

## What updates on its own, and how often

| What | How often |
|---|---|
| Schedules, scores, box scores, injuries, DraftKings prop lines | Every 10 minutes (GitHub sometimes runs a few minutes late) |
| The page in someone's browser | Checks for new data every minute; no refresh needed |
| Track record: new picks written down | Every update, only for games that have not started |
| Track record: grading | The update after a game goes final; re-checked for days in case of stat corrections |
| Pick'em app lines (needs the key) | Once a day per league, the first update after 9 am Eastern, for that day's games |

### Why app lines are only pulled once a day

The free Odds API plan gives **500 credits a month**. One game costs **4 credits** (4 stat types × 1 region). A full Sunday of NFL plus a night of NBA would be about 100 credits, so pulling everything every day is not possible on the free plan. The updater budgets instead:

- Each league is pulled **once per day**, for that day's games only. The other 143 updates that day spend nothing.
- 20 credits are always held back.
- Each day may spend only its share of what is left this month. Sundays get 5 shares, Thursdays 2, other days 1:
  `today's limit = (credits left − 20) × today's shares ÷ shares of all days left this month`
- In a normal month that is about **11 games on a Sunday, 4 on a Thursday, 2 on other days**, soonest kickoff first, NFL before NBA. About 120 games a month. Games over the limit are skipped and the page says so.
- Because the limit is always a fraction of what is left, automatic updates **cannot use up the month**. The updater reads the true balance from the API each time, so it cannot lose count.

Want a full slate right now? **Actions → Update data and publish → Run workflow**, tick **"Also pull pick'em app lines right now"**, run. That ignores the daily limit (still keeps the 20 back) and costs about 4 credits per game. A paid Odds API plan lifts all of this automatically: the budget scales with whatever balance the API reports.

---

## Run an update by hand

**Actions → Update data and publish → Run workflow → Run workflow.** Safe to press any time; it cannot break the site. If anything fails, nothing is published and the site already online stays exactly as it was.

---

## If something looks stale

Check in this order:

1. **The "updated" time at the top of the site.** It shows how long ago the data was rebuilt. Under 20 minutes is normal.
2. **Actions tab.** Look at the latest "Update data and publish" run.
   - **Green tick:** it is working. Hard-refresh the page (pull down on a phone, Ctrl+Shift+R on a computer).
   - **Red cross:** click it and read the red line. Usual causes: a sports data source was down (it fixes itself on the next run), or Pages was switched off.
   - **Yellow warning that one league failed:** that league shows its last good data until its source is back. The others are current.
   - **No runs for an hour or more:** press **Run workflow** yourself. If a yellow banner says scheduled workflows were disabled (GitHub does this after 60 days with no activity in a repository), click **Enable workflow**.
3. **App lines missing or old.** The site prints when they were pulled. They only refresh once a day after 9 am Eastern. Check the secret is named exactly `ODDS_API_KEY`, and your balance at the-odds-api.com. Out of credits means no new app lines until the 1st of the month; everything else keeps working.
4. **Track record looks short.** It is stored in three places (a `data` branch in this repository, GitHub's cache, and the live site) and the updater refuses to publish a copy with less history than the one it started from. Do not delete the `data` branch.

---

## How the track record is graded

- A pick is saved once, before kickoff, with the line at that moment. It is never edited afterwards; only its result is filled in.
- **Win / loss:** against the saved line, from the final box score of that exact game.
- **Push:** landed exactly on the line. Counted separately, not as a win or a loss.
- **Void (left out of accuracy):** the player did not play, a listed starting pitcher did not start, or the game was postponed.
- **NFL only:** box scores list just the players who recorded a stat. If a player has no line, ESPN's game roster decides: played with no stat is graded as 0; did not play is void. If that roster cannot be read, or cannot settle that player, the pick is void and marked "not confirmed" rather than guessed. Five states are kept apart everywhere: played with a stat line, confirmed played with zero, confirmed did not play, unknown, and missing data. Unknown is never turned into a zero or a did-not-play.
- **NFL game logs** use the same rosters: a player who played and recorded nothing gets an all-zero game in his log, so a hit rate is no longer taken only from the games where he happened to catch a pass. Two exceptions: a quarterback with no pass and no run is "unknown" (the roster marks dressed backups as having played), and games whose roster could not be read are left out of hit rates and counted per player.
- Accuracy is wins ÷ (wins + losses). Under 30 graded picks is labelled "too few to judge".
- **Every number is forward-tested:** each pick was written down before its game and graded after it. Nothing is a backtest. A recorded pick is append-only: later runs may add its closing line and its result, never change the pick. Each pick stores a prediction id, the model version, the platform, the line, both prices, when the price was seen, the model's probability and the market's no-vig probability (blank when there was no two-sided price; never guessed, and −110 is never assumed).
- **Closing line value** compares the saved line with the last line the same sportsbook hung before the start. **Flat-unit profit** assumes 1 unit on every pick that had a price, at that price; picks without a price are left out.
- **Break-even and sample size** are calculated, not typed in: a 6-pick flex paying 25× / 2× / 0.4× breaks even at 54.206% per leg, and telling a true 56% from that takes about 4,757 independent picks (one-sided 5% test, 80% power) or 6,041 (two-sided). Picks on the same game move together, so the real number is higher.
- Saved entries in the `picks/` folder are graded the same way, leg by leg (win / loss / tie / did not play). An entry that stores its own payout table is paid from that table, including the reduced table for a tie or a did-not-play if the entry stores one. An entry without a table is read against the built-in one and labelled "assumed payout table"; with a tie or a did-not-play and no stored rule it is "needs manual check" and the payout is not guessed. Entry returns are reported separately from leg accuracy.

New entries can carry their own table (all of this is optional; existing files keep working):

```json
{ "name": "A", "platform": "PrizePicks", "entryType": "flex", "stake": 1,
  "payout": { "asOf": "2026-12-20", "source": "entry slip",
              "table": { "6": 25, "5": 2, "4": 0.4 },
              "reduced": { "5": { "5": 10, "4": 2, "3": 0.4 } } },
  "legs": [ ... ] }
```

`table` is hits → multiple of the stake; `reduced` is the table the app pays when a tie or a did-not-play leaves that many live picks.

---

## Where the data comes from

- **ESPN public feeds:** NFL and NBA schedules, box scores, game odds, injuries, weather, DraftKings prop lines.
- **MLB Stats API:** MLB schedule, box scores, probable pitchers.
- **The Odds API** (optional key): pick'em app lines.

No accounts are scraped and nothing is placed anywhere. The site only reads.

## Honest limits

- Hit rates describe the past. Books price injuries and role changes faster than a hit rate shows them.
- App lines move during the day and are pulled once. Always check the line in your app before you enter.
- If rosters and an app disagree about which team a player is on, that app line is left off rather than shown as sound.
- MLB prop lines are not wired up yet (off-season; the feed could not be checked).
- For research and entertainment. Not betting advice. 21+ where legal. Problem gambling help: 1-800-GAMBLER.

---

## Private research archive (optional, free)

This repository is **public**, and so is everything in it: every branch (including `data`), the published site, workflow logs and run summaries. The research archive is therefore kept somewhere else: a separate **private** repository. Until you set it up the archive is simply off (each run logs `research archive not configured`) and the site works as before.

**What goes where**

| Public (this repository, the site) | Private (the archive repository only) |
|---|---|
| The site, the board, hit rates | Every offered player-market, recorded before its game (not only the picks) |
| The track record of public picks (`track.json`) | Market snapshots: first seen, 24 h, 6 h, 90 min, 30 min, 5 min before, and closing |
| Line history of current lines (`linehist.json`) | Experimental ("shadow") model probabilities and the experiment registry |
| Odds API usage for the day | Lab reports and the archive health report |

Nothing from the right-hand column is written under `site/`, to any branch of this repository, to its caches, logs or run summaries. The pre-publish check refuses to publish if such a file ever appears under `site/`. A public run shows one line only: `archive: written, N records, integrity ok`.

**Cost:** nothing. A private GitHub repository is free, and the archive grows by roughly 10 to 30 MB a month (a few hundred MB a year; GitHub asks repositories to stay under about 1 GB, so plan a tidy-up or a move after two to three years). No paid service is used or switched on.

### Set it up: four steps, about ten minutes

**1. The private repository.** Create `speedytech-archive` under the same account, **Private**, empty (no README). Leave everything else as it is.

**2. A token that can write to that one repository and nothing else.**
GitHub (top right, your picture) → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
- Token name: `speedy archive writer`. Expiration: up to one year (put a reminder in your calendar; when it expires the site keeps its last published state and a warning appears until you replace it).
- Resource owner: the account that owns `speedytech-archive`.
- Repository access: **Only select repositories** → pick `speedytech-archive` and nothing else.
- Permissions → Repository permissions → **Contents: Read and write**. Leave every other permission at "No access".
- **Generate token** and copy it. Paste it only into the GitHub box in step 3. Never into a chat, an email or a file.

**3. An environment that only the default branch can use.** In **this** repository: **Settings** → **Environments** → **New environment** → name it exactly `archive` → **Configure environment**.
- **Deployment branches and tags** → choose **Selected branches and tags** → **Add deployment branch or tag rule** → type the name of this repository's default branch exactly (today that is `claude/intelligent-cori-bn2fa3`; see **Settings → General → Default branch**) → **Add rule**. No other branch, no pull request and no fork can then read the token. If you later change the default branch, change this rule to match, or the update job will be refused.
- **Environment secrets** → **Add environment secret** → Name: `ARCHIVE_TOKEN` → Value: paste the token → **Add secret**.
- Do not add required reviewers (the update runs on a timer and would wait for a click every time).

**4. Tell the workflow where the archive is.** **Settings** → **Secrets and variables** → **Actions** → **Variables** tab → **New repository variable** → Name: `ARCHIVE_REPO` → Value: `speedytechfl/speedytech-archive` → **Add variable**.

Then **Actions → Update data and publish → Run workflow**.

**Check the first write.** Open that run and scroll to its summary: it must say `archive: written, N records, integrity ok` (N is at least 1). Then open the private repository: it now has `index.json`, `HEALTH.md`, `registry.json` and an `archive/` folder, and a second branch named `backup`. Nothing about its contents appears in the public run.

### How it protects itself

- **Append-only.** Each run adds one small compressed file under `archive/YYYY-MM/` and one line to that month's `manifest.jsonl` (record counts, the file's SHA-256, and a hash chained to the line before it). Files are never rewritten and the repository is never force-pushed, so its commit history is itself a record. (One file per run rather than one growing file per month: rewriting a month's file every ten minutes would bloat the repository by hundreds of MB a day.)
- **Checked every run.** Before writing and again after, the manifests, file hashes and the chain are verified. A cut-short file, a missing file, an edited record or a removed line is caught.
- **Backup inside the private repository.** The `backup` branch moves forward only after a run has passed its integrity check, and each finished month gets a tag (`month-2026-12`). If a bad commit lands on `main`, the next run restores from `backup` (as a new commit; nothing is erased) and says so.
- **Fail closed.** If the archive is set up and a write fails (token expired, GitHub down, integrity check failed), that run publishes **nothing new**: the site and the track record stay exactly as they were, a warning says why, and the next run tries again. A pick can never be published without its original prediction being archived.
- **Second copy as a workflow artifact:** only when this workflow runs in a *private* repository (kept 90 days, the maximum). In this public repository the step never runs, because artifacts of a public repository can be downloaded by any signed-in GitHub user.
- **A copy outside GitHub** (your computer, or a storage bucket) is a sensible later addition: `git clone` the private repository on a schedule. Not set up, and nothing paid is needed for it.

### Looking at it (on your own computer, never in the workflow)

```
git clone https://github.com/speedytechfl/speedytech-archive.git ../speedytech-archive
npm run archive:verify -- --dir ../speedytech-archive    # integrity of files, manifests and the hash chain
npm run archive:health -- --dir ../speedytech-archive    # the health report (also in HEALTH.md there)
npm run lab -- --dir ../speedytech-archive               # internal model comparison
```

The health report shows: unique props recorded, market snapshots, graded predictions, missing-data percentage (by snapshot mark and by participation state), last successful write, integrity status, estimated monthly growth from the last 7 days, and Odds API credits used this month with credits remaining. These commands refuse to run inside a workflow and refuse a folder inside this project.

**Model lab rules.** A model is registered in the private `registry.json` *before* its results are looked at (definition, primary metric = log loss against the no-vig market, eligible universe, forward start date, minimum sample; a blank template is in `scripts/lab/registry.template.json`). Results before a model's forward date are labelled exploratory and cannot justify anything. The report gives coverage and abstention next to accuracy, scores every model on the same predictions, uses intervals that resample whole games, corrects for every model ever registered (Holm), and prints "promote" only when every criterion holds after that correction. The same prop on a sportsbook and four apps counts once.

### Market snapshots and credits

Sportsbook lines come free with every update (about every ten minutes), so their snapshots are usually filled. A mark is filled only by a real observation close to it (within a quarter of its distance, at least ten minutes) and is stored with its actual time; otherwise it is recorded as missing. Nothing is interpolated.

Pick'em app lines are pulled once a day, so most app marks are missing by design. Fuller app snapshots would cost **markets × regions credits per game per pull**: with 4 stat types and 1 region that is 4 credits a game, so six snapshots for a 13-game NFL Sunday would be about 312 credits, most of a free month. The budget is unchanged; this needs a paid plan and your decision (see the roadmap).

---

## Before charging for anything (roadmap; each item needs your approval, nothing is switched on)

1. **Move the site off GitHub Pages.** GitHub Pages is not allowed to be used as free hosting for an online business or paid service. Before taking money, move the site to commercial hosting (Cloudflare Pages, Netlify, Vercel or similar; free and low-cost tiers exist). The site is plain files, so the move is small; the updater can stay on GitHub Actions or move with it.
2. **Data licensing review.** The site reads ESPN's public feeds, the MLB Stats API and The Odds API. Their terms for commercial use differ from personal use; have them checked, and replace any source that does not allow it with a licensed feed.
3. **A paid odds plan**, if you want snapshots of app lines through the day or more books. The updater's budget scales with the balance the API reports; no code change is needed.
4. **Move the repository (or at least the updater) private**, so the prediction engine itself is not public. The archive is already private; this would also allow the 90-day artifact copy.
5. **An off-GitHub copy of the archive** on a schedule.
6. **Legal basics** for a paid picks product: terms, age and location rules, responsible-gambling wording.

---

## For a developer

Node 22, no dependencies.

```
npm run update   # fetch data into site/data (set ODDS_API_KEY in the environment to include app lines)
npm run serve    # http://localhost:8080
npm test
npm run verify   # the same pre-publish check the workflow runs
npm run lab | archive:verify | archive:health -- --dir <checkout of the private archive>
```

- Archive settings: repository variable `ARCHIVE_REPO` (`owner/name`), environment secret `ARCHIVE_TOKEN` in the environment `archive`. For local work: `ARCHIVE_DIR` alone makes a plain-folder archive outside the project; `ARCHIVE_REMOTE` points at any git remote (tests use a local bare repository). `scripts/lib/archive.mjs` writes it, `scripts/lib/linehist.mjs` keeps line history, `scripts/lib/stats.mjs` holds the scoring arithmetic, `scripts/lib/lab.mjs` the model lab.
- `MODEL_VERSION` in `scripts/lib/track.mjs` must be raised whenever anything that changes a probability or a lean changes (the rule is written above the constant).

- `scripts/update.mjs` fetches and builds; `scripts/lib/track.mjs` records and grades; `scripts/lib/oddsapi.mjs` holds the credit budget.
- `scripts/state.mjs` carries the track record between runs; `scripts/verify.mjs` is the gate before publishing.
- `.github/workflows/update.yml` runs it all. The `data` branch is machine-written state; leave it alone.
- Budget knobs (environment variables, all optional): `ODDS_API_PULL_HOUR_ET` (9), `ODDS_API_LOOKAHEAD_HOURS` (18), `ODDS_API_RESERVE` (20), `ODDS_API_DAY_WEIGHTS` (`5,1,1,1,2,1,1`, Sunday first), `ODDS_API_MARKETS_NFL` / `_NBA` / `_MLB`, `ODDS_API_REGIONS` (`us_dfs`).
