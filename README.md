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
- **NFL only:** box scores list just the players who recorded a stat. If a player has no line, ESPN's game roster decides: played with no stat is graded as 0; did not play is void. If that roster cannot be read, the pick is void and marked "not confirmed" rather than guessed.
- Accuracy is wins ÷ (wins + losses). Under 30 graded picks is labelled "too few to judge".
- Saved entries in the `picks/` folder are graded the same way. An entry with a push or a void is marked "needs manual check" because pick'em apps reduce those payouts and the reduced payout is not guessed.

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

## For a developer

Node 22, no dependencies.

```
npm run update   # fetch data into site/data (set ODDS_API_KEY in the environment to include app lines)
npm run serve    # http://localhost:8080
npm test
npm run verify   # the same pre-publish check the workflow runs
```

- `scripts/update.mjs` fetches and builds; `scripts/lib/track.mjs` records and grades; `scripts/lib/oddsapi.mjs` holds the credit budget.
- `scripts/state.mjs` carries the track record between runs; `scripts/verify.mjs` is the gate before publishing.
- `.github/workflows/update.yml` runs it all. The `data` branch is machine-written state; leave it alone.
- Budget knobs (environment variables, all optional): `ODDS_API_PULL_HOUR_ET` (9), `ODDS_API_LOOKAHEAD_HOURS` (18), `ODDS_API_RESERVE` (20), `ODDS_API_DAY_WEIGHTS` (`5,1,1,1,2,1,1`, Sunday first), `ODDS_API_MARKETS_NFL` / `_NBA` / `_MLB`, `ODDS_API_REGIONS` (`us_dfs`).
