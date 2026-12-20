# Speedy Sports Props

A free, self-updating prop research board for the **NFL, NBA and MLB**, built only on public data.
It does what the paid tools do — hit rates against the line, matchup rankings, line movement,
injuries — and adds a pick'em edge finder for PrizePicks / Betr / Underdog.

## What you get

| Page | What it shows |
|---|---|
| **Props board** | Every posted DraftKings line with over-rates for last 5 / 10 / 20 / season, vs the opponent, home/away, streak, opponent rank vs position, the market's no-vig probability, a conservative record edge and one OVER / UNDER / NO LEAN tag from the weighed reasons. Filters for kickoff window (e.g. the Sunday 1:00 slate), games played, strong records and injury-listed players. |
| **Entry tray** | Press ＋ on any prop to build up to three six-pick pick'em entries: one pick per player, at least two teams, warnings for linked picks (same game, teammates, quarterback + receiver), export as JSON or Markdown. Saved in the browser. |
| **Pick'em edge** | Type the line your pick'em app shows; it is priced from the sportsbook's no-vig odds and alternate ladder and compared with your entry's break-even. |
| **Player page** | Game-by-game chart against any line you choose, every other stat's last 10 games, the reasons behind the lean, splits, what-ifs (without a teammate, full games only, with the likely quarterback), alternate lines with break-evens, full game log. |
| **Games & odds** | Spread, total, moneyline, where each opened, no-vig win %, weather, probable pitchers. |
| **Defense vs position** | What each team allows per game to each position, ranked. |
| **Injuries** | Current statuses and notes. |
| **Calculators** | De-vig, EV + Kelly, odds converter, parlay / pick'em entry. |

## Data sources

- ESPN public API: NBA/NFL schedules, box scores, odds, injuries, weather, and DraftKings prop lines
  (NBA with prices and alternate lines; NFL lines without prices).
- MLB Stats API: MLB schedule, box scores, probable pitchers.
- Optional: [The Odds API](https://the-odds-api.com) for more sportsbooks. Add the key as a repository
  secret named `ODDS_API_KEY`. The free tier (500 credits a month) only covers occasional pulls.
- PrizePicks, Betr and Underdog block automated access, so their lines are entered by hand on the Pick'em page.

## Put it online (free)

1. Merge this code into the `main` branch.
2. Repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. **Actions → Update data and publish → Run workflow**. The first run downloads the whole season (about a minute).

After that it rebuilds every 10–20 minutes on its own, and the page checks for new data every minute.
Share the Pages URL with friends; the site asks search engines not to index it.

## Run it locally

```
npm run update   # fetch data into site/data (Node 20+, no dependencies)
npm run serve    # http://localhost:8080
npm test
```

## Honest limits

- Hit rates describe the past. Sportsbooks price injuries and role changes faster than a hit rate shows them.
  The dependable edges are structural: a pick'em line softer than the sportsbook's no-vig price, or one book off the consensus.
- NFL box scores only list players who recorded a stat, so zero-touch games are missing from NFL logs.
  Games where a player barely took part are marked LOW-USE and left out of the lean; the "likely QB" is inferred
  from which quarterback has passing lines posted. Neither is confirmed by any feed.
- Line movement and (outside points / touchdown props) the game total are shown as context and do not move the lean.
- MLB sportsbook lines are not wired up yet: the feed could not be checked in the off-season.
- For research and entertainment. Not betting advice. 21+ where legal. Problem gambling help: 1-800-GAMBLER.
