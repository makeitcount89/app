# Arb scanner

Finds sports betting arbitrage: markets where backing every outcome at the best price across bookmakers adds up to less than 100%. Shows them most profitable first, and works out stakes when you click one. Built with Next.js for Vercel, using odds from [The Odds API](https://the-odds-api.com).

## What it shows

- **Sports** (collapsed until clicked): pick which sports to scan. Nothing is selected at first, and your choice is remembered in a browser cookie. Only the selected sports are requested from the API, so each one you leave off saves 3 credits per scan. Out-of-season sports can't be picked.
- **Bookmakers** (collapsed until clicked): untick any bookmaker you can't or don't want to use, or use the Select all / Deselect all button. Arbs are worked out again from the cached odds without them, so this costs no credits. Your choice is remembered in a cookie, and new bookmakers start included.
- **Back & lay (blue):** backs an outcome at a bookmaker and lays the same outcome on Betfair, with the lay stake set so the profit is the same either way after Betfair's commission. Not shown for ice hockey (`BACKLAY_EXCLUDED_SPORTS`): AU bookmakers often settle hockey head to head on the 60-minute result while Betfair includes overtime, so a tie after 60 minutes can lose both bets. Shown when the bookmaker's back price beats Betfair's lay price after commission. Lay prices come with head to head odds at no extra cost. The odds request also asks for bet limits (`includeBetLimits=true`), and where Betfair reports the money available at the lay price, it's shown as liquidity, with a warning when the lay stake needs more than that.
- **Middles (gold, at the top):** two bets on different lines of the same game, such as Over 220.5 at one bookmaker and Under 223.5 at another. If the result lands between the lines (221–223), both bets win; otherwise one wins and you still break even or better. Only middles that break even or make a profit even if they miss are shown (`MIDDLE_MAX_LOSS_PCT` = 0 in `config.ts`; raise it to also show middles that lose a little on a miss), sorted by the profit on a miss. Clicking one shows the stakes, the profit if the middle hits, and the loss if it misses.
- **List:** every arb across the selected sports, sorted by profit. Each row shows the bookmaker and odds for each outcome. Head to head, line (spreads) and totals markets are all checked. Games that have started are hidden.
- **Click a row** for stakes on the amount you enter (default $200). Each bet has a bookmaker dropdown: pick a different bookmaker (for example one you'd rather use) and the stakes and profit are worked out again at its price, with a warning if it's no longer an arb.
  Stake plans:
  - **Same profit whatever happens:** the bankroll split so every result pays the same.
  - **Break even on the least likely result:** just enough on the longest odds to get your money back if it wins, with the rest split so the other results pay more.
- Stakes can be rounded to $1, $5 or $10 (the choice is remembered in your browser). Each stake is tried rounded up and down, and the combination with the best guaranteed profit is shown. If rounding means a result would lose money, the page warns you.
- Bookmaker names in the stake tables link to the bet on the bookmaker's site, using the links The Odds API returns (`includeLinks=true`): the bet slip with the bet added where supported, otherwise the market or game page. Bookmakers with no link show plain text.
- Betfair odds are reduced by its commission (`BETFAIR_COMMISSION` in `config.ts`, 6%: the market base rate on the markets checked, minus any discount you have) before anything is calculated.
- Arbs over 10% profit are flagged: they are usually stale or mispriced odds.

## API credits

Each odds request costs **markets × regions** credits, and only sports that are in season are requested. With the default config, each selected sport costs 3 credits per scan (27 for all nine). The free plan gives 500 a month, so:

- Odds are cached for `CACHE_MINUTES` (default 60). The API is only called when someone opens the page after the cache has expired, or clicks **Refresh odds**.
- **Refresh odds** is ignored if the odds are less than 5 minutes old.
- The page shows how many credits are left.

To spend fewer credits, select fewer sports, or drop `spreads`/`totals` from `MARKETS` in `config.ts`.

## Setup

1. Import the repo in Vercel.
2. Add the environment variable `ODDS_API_KEY` with your Odds API key. Optionally add:
   - `ODDS_API_KEY_2`, `ODDS_API_KEY_3` … (up to `ODDS_API_KEY_9`): backup keys, tried in order. When a key returns out of credits (401) or rate limited (429), the same request is retried with the next one. The page shows the total credits left across all keys (each key's balance is read from the free /sports endpoint), and "using backup key" when it's in use.
   - `CACHE_MINUTES`.
   - `ODDS_API_IO_KEY`: adds Bet365, which The Odds API doesn't return for Australia, from [odds-api.io](https://odds-api.io). See below.
3. Deploy.

## Bet365 (odds-api.io)

With `ODDS_API_IO_KEY` set, each scanned sport also asks odds-api.io for Bet365's head to head, line and total prices. Bet365 then appears in every scan, in the Bookmakers list and in arbs, middles and back & lays like any other bookmaker.

- Games are matched to The Odds API's by both team names and a start time within 30 minutes. Games that don't match get no Bet365 prices. The footer shows how many games got them per sport.
- Requests per scanned sport: 1 to list games plus 1 per 10 matched games, cached for `CACHE_MINUTES` like the main odds.
- New free odds-api.io keys are paused, so this needs a paid plan with Bet365 among its selected bookmakers. Errors from odds-api.io are shown at the top of the page and the scan carries on without Bet365.
- odds-api.io's Bet365 isn't labelled as the Australian site. Check prices on bet365.com.au before betting.
- `ODDS_API_IO_BOOKMAKER` changes the bookmaker name requested (default `Bet365`, case-sensitive). Building doesn't call the API.

## Local development

```bash
npm install
cp .env.example .env.local   # add ODDS_API_KEY, or leave it empty to use the NBA sample
npm run dev
npm test
```
