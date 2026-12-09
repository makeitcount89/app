// Adds Bet365 prices from a second odds source to the matching games from The
// Odds API, so every scan treats Bet365 like any other bookmaker. No
// server-only code here, so it can be tested directly.
import type { ApiBookmaker, ApiEvent, ApiMarket, MarketKey } from "./types";

export type Side = "home" | "away" | "draw" | "over" | "under";

export interface ExtOutcome {
  side: Side; // home/away are the source's own home/away teams
  price: number;
  link?: string | null; // bet slip link for this price, when the source has one
  point?: number; // this outcome's own line (spreads) or the total (totals)
}

export interface ExtMarket {
  key: MarketKey;
  outcomes: ExtOutcome[];
}

/** One game from the second source, already reduced to the markets we use. */
export interface ExtFixture {
  id: string;
  home: string;
  away: string;
  date: string; // start time, ISO
  link?: string | null;
  lastUpdate?: string;
  markets: ExtMarket[];
}

export const BET365_KEY = "bet365";
const BET365_AU = "https://www.bet365.com.au";

/**
 * A Bet365 link that opens on the Australian site. Full links to any bet365
 * domain get the .com.au host (the page path and #/... route are kept);
 * links given as a path or #/... route are completed with it. Anything else
 * is dropped.
 */
export function bet365Link(u: unknown): string | null {
  if (typeof u !== "string" || !u.trim()) return null;
  const s = u.trim();
  try {
    if (s.startsWith("#")) return `${BET365_AU}/${s}`;
    if (s.startsWith("/")) return new URL(s, BET365_AU).href;
    const url = new URL(s);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (/(^|\.)bet365\.[a-z.]+$/.test(url.hostname)) {
      url.protocol = "https:";
      url.host = "www.bet365.com.au";
    }
    return url.href;
  } catch {
    return null;
  }
}
export const BET365_TITLE = "Bet365";

// Words that don't tell two teams apart.
const FILLER = new Set(["fc", "afc", "cf", "sc", "the", "of", "and", "city", "united", "utd", "club", "football", "state", "university", "st"]);

function words(team: string): string[] {
  return team
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && !FILLER.has(w));
}

/**
 * How alike two spellings of a team name are: 100 when identical, otherwise
 * the number of distinctive words they share (0 = different teams).
 */
export function teamScore(a: string, b: string): number {
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, "");
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (x && x === y) return 100;
  const wa = new Set(words(a));
  return new Set(words(b).filter((w) => wa.has(w))).size;
}

const MAX_START_GAP_MS = 30 * 60 * 1000;

export interface Match {
  event: ApiEvent;
  fixture: ExtFixture;
  swapped: boolean; // the second source lists the teams the other way round
}

/** Pairs each Odds API game with the fixture with the same teams starting within 30 minutes. */
export function matchEvents(events: ApiEvent[], fixtures: ExtFixture[]): Match[] {
  const out: Match[] = [];
  const used = new Set<string>();
  for (const event of events) {
    const start = Date.parse(event.commence_time);
    let best: Match | null = null;
    let bestScore = 0;
    for (const fx of fixtures) {
      if (used.has(fx.id)) continue;
      const gap = Math.abs(Date.parse(fx.date) - start);
      if (!(gap <= MAX_START_GAP_MS)) continue;
      // Both teams must match. Pick the closest names, then the closest start.
      const hh = teamScore(event.home_team, fx.home), aa = teamScore(event.away_team, fx.away);
      const ha = teamScore(event.home_team, fx.away), ah = teamScore(event.away_team, fx.home);
      const straight = hh && aa ? hh + aa : 0;
      const swapped = ha && ah ? ha + ah : 0;
      const score = Math.max(straight, swapped) * 1e9 - gap; // names first, then time
      if (Math.max(straight, swapped) > 0 && (best === null || score > bestScore)) {
        best = { event, fixture: fx, swapped: swapped > straight };
        bestScore = score;
      }
    }
    if (best) {
      used.add(best.fixture.id);
      out.push(best);
    }
  }
  return out;
}

/** One matched fixture as a Bet365 bookmaker entry in The Odds API's shape. */
export function toBookmaker(m: Match): ApiBookmaker | null {
  const { home_team: home, away_team: away } = m.event;
  const teamFor = { home: m.swapped ? away : home, away: m.swapped ? home : away };
  const fx = m.fixture;
  const link = bet365Link(fx.link);
  const markets: ApiMarket[] = [];
  for (const mk of fx.markets) {
    const outcomes = mk.outcomes
      .filter((o) => Number.isFinite(o.price) && o.price > 1)
      .filter((o) => mk.key === "h2h" || Number.isFinite(o.point))
      .map((o) => {
        const name = o.side === "home" || o.side === "away" ? teamFor[o.side] : o.side === "draw" ? "Draw" : o.side === "over" ? "Over" : "Under";
        const slip = bet365Link(o.link);
        const base = mk.key === "h2h" ? { name, price: o.price } : { name, price: o.price, point: o.point };
        return slip ? { ...base, link: slip } : base;
      });
    if (!outcomes.length) continue;
    const existing = markets.find((x) => x.key === mk.key);
    if (existing) existing.outcomes.push(...outcomes);
    else markets.push({ key: mk.key, last_update: fx.lastUpdate, link, outcomes });
  }
  if (!markets.length) return null;
  return { key: BET365_KEY, title: BET365_TITLE, last_update: fx.lastUpdate, link, markets };
}

/** Adds Bet365 to each matched game, replacing any Bet365 The Odds API already had. */
export function mergeBet365(events: ApiEvent[], fixtures: ExtFixture[]): { events: ApiEvent[]; matched: number } {
  const extra = new Map<string, ApiBookmaker>();
  for (const m of matchEvents(events, fixtures)) {
    const book = toBookmaker(m);
    if (book) extra.set(m.event.id, book);
  }
  return {
    matched: extra.size,
    events: events.map((ev) => {
      const book = extra.get(ev.id);
      if (!book) return ev;
      return { ...ev, bookmakers: [...ev.bookmakers.filter((b) => b.key !== BET365_KEY), book] };
    }),
  };
}
