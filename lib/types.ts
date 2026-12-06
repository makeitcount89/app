// Shapes returned by The Odds API v4 /sports/{sport}/odds.
export interface ApiOutcome {
  name: string;
  price: number;
  point?: number;
}
export interface ApiMarket {
  key: string;
  last_update?: string;
  outcomes: ApiOutcome[];
}
export interface ApiBookmaker {
  key: string;
  title: string;
  last_update?: string;
  markets: ApiMarket[];
}
export interface ApiEvent {
  id: string;
  sport_key: string;
  sport_title: string;
  commence_time: string;
  home_team: string;
  away_team: string;
  bookmakers: ApiBookmaker[];
}

export type MarketKey = "h2h" | "spreads" | "totals";

export interface OtherPrice {
  bookmaker: string;
  price: number;
  effectivePrice: number;
  lastUpdate?: string;
}

/** One bet in an arb: the best available price for one outcome. */
export interface Leg {
  outcome: string; // e.g. "Houston Rockets", "Phoenix Suns +6.5", "Over 221.5"
  bookmaker: string;
  bookmakerKey: string;
  price: number; // odds as listed
  effectivePrice: number; // after exchange commission
  lastUpdate?: string;
  // The next best price for this outcome at a different bookmaker, and how
  // far above it this price is: (effective / next effective − 1) × 100.
  // Missing when no other bookmaker offers the outcome.
  nextBest?: OtherPrice;
  edgePct?: number;
  // Every other bookmaker's price for this outcome, best first.
  others?: OtherPrice[];
}

export interface Arb {
  id: string;
  sport: string;
  eventId: string;
  home: string;
  away: string;
  commenceTime: string;
  market: MarketKey;
  marketLabel: string; // "Head to head", "Line: Rockets -6.5", "Total 221.5"
  legs: Leg[];
  marketPct: number; // sum of 1/odds × 100; under 100 means arbitrage
  profitPct: number; // guaranteed profit on total stake, equal-profit split
}
