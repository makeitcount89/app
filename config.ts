/**
 * Scanner settings. Edit, commit, and Vercel redeploys.
 *
 * Credits: every odds request to The Odds API costs (markets × regions)
 * credits, and only sports that are in season are requested. With all of the
 * sports below in season, one full scan costs about 27 credits. The free plan
 * gives 500 credits a month.
 */

export interface SportConfig {
  key: string; // The Odds API sport key
  title: string;
  regions: string; // comma-separated bookmaker regions: au, us, uk, eu
  // Where to find the same league on OddsPapi (Bet365 prices). The league is
  // looked up by name the first time; set tournamentId to skip the lookup or
  // to fix a wrong pick.
  oddspapi?: { sport: string; tournament: string; category?: string; tournamentId?: number };
}

export const SPORTS: SportConfig[] = [
  { key: "basketball_nbl", title: "NBL", regions: "au", oddspapi: { sport: "basketball", tournament: "NBL", category: "Australia" } },
  { key: "basketball_nba", title: "NBA", regions: "au", oddspapi: { sport: "basketball", tournament: "NBA", category: "USA" } },
  { key: "americanfootball_nfl", title: "NFL", regions: "au", oddspapi: { sport: "american football", tournament: "NFL", category: "USA" } },
  { key: "basketball_ncaab", title: "NCAAB", regions: "au", oddspapi: { sport: "basketball", tournament: "NCAA", category: "USA" } },
  { key: "americanfootball_ncaaf", title: "NCAAF", regions: "au", oddspapi: { sport: "american football", tournament: "NCAA", category: "USA" } },
  { key: "icehockey_nhl", title: "NHL", regions: "au", oddspapi: { sport: "ice hockey", tournament: "NHL", category: "USA" } },
  { key: "soccer_australia_aleague", title: "A-League", regions: "au", oddspapi: { sport: "soccer", tournament: "A-League", category: "Australia" } },
  { key: "soccer_epl", title: "EPL", regions: "au", oddspapi: { sport: "soccer", tournament: "Premier League", category: "England", tournamentId: 17 } },
  { key: "aussierules_afl", title: "AFL", regions: "au", oddspapi: { sport: "aussie rules", tournament: "AFL", category: "Australia" } },
];

// Markets to request. Each one multiplies the credit cost.
export const MARKETS = ["h2h", "spreads", "totals"] as const;

// Default amount to spread across the bets in an arb.
export const DEFAULT_BANKROLL = 200;

// Stakes are rounded to this many dollars (1 = whole dollars).
export const STAKE_ROUNDING = 1;

// Odds are cached for this long before a page visit fetches new ones.
// Overridable with the CACHE_MINUTES environment variable.
export const CACHE_MINUTES = Number(process.env.CACHE_MINUTES) || 60;

// The "Refresh odds" button is ignored if the odds are newer than this.
export const MIN_REFRESH_MINUTES = 5;

// Betfair's commission on net winnings: the market base rate (6% on the
// markets checked), minus your discount. Lower it to your discounted rate.
export const BETFAIR_COMMISSION = 0.06;

// Exchanges take commission on winnings, so their odds are reduced to what
// you actually receive: 1 + (odds - 1) × (1 - commission).
export function commissionFor(bookmakerKey: string): number {
  if (bookmakerKey.startsWith("betfair_ex")) return BETFAIR_COMMISSION;
  if (bookmakerKey === "matchbook") return 0.02;
  if (bookmakerKey === "smarkets") return 0.02;
  return 0;
}

// Arbs above this profit are usually stale or mispriced odds: flag them.
export const SUSPICIOUS_PROFIT_PCT = 10;

// Middles are shown when the loss if the result misses the gap is at most
// this % of the total stake. 0 = only middles that break even or make a profit
// even if they miss.
export const MIDDLE_MAX_LOSS_PCT = 0;

// Sports left out of the back-and-lay scan because bookmakers and Betfair
// settle head to head differently. Ice hockey: AU bookmakers often price the
// 60-minute result, while Betfair's market includes overtime and shootouts, so
// a tie after 60 minutes can lose both bets. Matched by sport key prefix.
export const BACKLAY_EXCLUDED_SPORTS = ["icehockey_"];

// Overtime: The Odds API's head to head, line and total markets for these
// sports include overtime, and so do OddsPapi markets chosen for them. Arbs and
// middles in them get an "OT" reminder to check each bookmaker settles the same
// way. Matched by sport key prefix.
export const OVERTIME_SPORTS = ["basketball_", "americanfootball_", "icehockey_"];

// Bookmakers whose prices for a sport are regulation time only (no overtime),
// so they can't be compared with prices that include it. Their prices for that
// sport are left out of arbs, middles and back & lays. Key: sport key prefix;
// value: The Odds API bookmaker keys. Unibet and TABtouch price NHL on 60 minutes.
export const REGULATION_TIME_BOOKS: Record<string, string[]> = {
  icehockey_: ["unibet", "tabtouch"],
};

/** Bookmaker keys to leave out for a sport because they settle on regulation time. */
export function regulationTimeBooks(sportKey: string): string[] {
  return Object.entries(REGULATION_TIME_BOOKS).flatMap(([prefix, books]) => (sportKey.startsWith(prefix) ? books : []));
}

// OddsPapi (Bet365 prices, set ODDSPAPI_KEY). The free plan has 250 requests a
// month, so its odds are kept longer than The Odds API's and "Refresh odds"
// doesn't refetch them. Overridable with ODDSPAPI_CACHE_MINUTES.
export const ODDSPAPI_CACHE_MINUTES = Number(process.env.ODDSPAPI_CACHE_MINUTES) || 120;

// Stop asking OddsPapi for odds when this few requests are left this month.
export const ODDSPAPI_RESERVE = 5;
