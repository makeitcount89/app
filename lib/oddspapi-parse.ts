// Turns OddsPapi v4 responses into the small shapes the scanner keeps. No
// server-only code here, so it can be tested directly.
import type { ExtFixture, ExtMarket, ExtOutcome, Side } from "./bet365";
import type { MarketKey } from "./types";

/** What a market ID means: our market, its line, and which side each outcome ID is. */
export interface MarketInfo {
  key: MarketKey;
  handicap: number;
  sides: Record<string, Side>;
  // Preference when a game has the same market under two period labels: lower
  // wins. Sports with overtime prefer labels that say they include it; soccer
  // prefers plain full time (90 minutes).
  rank?: number;
  sport?: number;
  period?: string;
}
export type MarketMap = Record<string, MarketInfo>;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Markets whose names say they're not the main full-game market.
const NOT_MAIN = /\b(team|player|corners?|cards?|bookings?|half|1st|2nd|quarter|period|innings?|sets?|minutes?|race|exact)\b/i;

/**
 * Whole-game periods only. OddsPapi labels soccer's "fulltime"; other sports
 * may use other labels (such as ones including overtime), so anything that
 * isn't a half, quarter, period, set, innings or regulation time counts.
 */
export function isFullGame(period: unknown): boolean {
  if (period === undefined || period === null) return true;
  const n = norm(period);
  return !/half|quarter|period|inning|set|regulation|regular|first|second|third|fourth|1st|2nd|3rd|4th|^q\d|^p\d|^h\d/.test(n);
}

/** True when a period label says it includes overtime or extra time. */
export const includesOvertime = (period: unknown) => /ot|overtime|extratime|incl|includ/.test(norm(period));

/**
 * Which of two labels for the same market to keep (lower wins). With overtime
 * (basketball, American football, ice hockey…): labelled as including it,
 * then plain full time, then anything else. Without (soccer): plain full time
 * first.
 */
export function periodRank(period: unknown, hasOvertime: boolean): number {
  const n = norm(period);
  const plain = n === "" || n === "fulltime";
  if (hasOvertime) return includesOvertime(period) ? 0 : plain ? 1 : 2;
  return plain ? 0 : 1;
}

interface RawMarket {
  marketId: number | string;
  marketName?: string;
  playerProp?: boolean;
  sportId?: number;
  handicap?: number;
  period?: string;
  marketType?: string;
  outcomes?: { outcomeId: number | string; outcomeName: string }[];
}

/**
 * Keeps only the full-game head to head, line and total markets of the given
 * sports. Soccer uses the 3-way 1X2 market for head to head (as The Odds API
 * does); other sports use the 2-way moneyline.
 */
export function compactMarkets(raw: unknown, sportIds: Set<number>, threeWaySports: Set<number>): MarketMap {
  const out: MarketMap = {};
  if (!Array.isArray(raw)) return out;
  for (const m of raw as RawMarket[]) {
    const sport = Number(m.sportId);
    if (!sportIds.has(sport) || m.playerProp) continue;
    if (!isFullGame(m.period)) continue;
    if (NOT_MAIN.test(m.marketName ?? "")) continue;
    const type = norm(m.marketType);
    const outs = m.outcomes ?? [];
    const sides: Record<string, Side> = {};
    let key: MarketKey | null = null;
    if ((type === "moneyline" && !threeWaySports.has(sport)) || (type === "1x2" && threeWaySports.has(sport))) {
      key = "h2h";
      for (const o of outs) {
        const n = norm(o.outcomeName);
        if (n === "1") sides[o.outcomeId] = "home";
        else if (n === "2") sides[o.outcomeId] = "away";
        else if (n === "x") sides[o.outcomeId] = "draw";
      }
    } else if (type === "totals" || type === "overunder") {
      key = "totals";
      for (const o of outs) {
        const n = norm(o.outcomeName);
        if (n === "over") sides[o.outcomeId] = "over";
        else if (n === "under") sides[o.outcomeId] = "under";
      }
    } else if ((type === "spreads" || type === "spread" || type === "asianhandicap") && outs.length === 2) {
      key = "spreads";
      for (const o of outs) {
        const n = norm(o.outcomeName);
        if (n === "1") sides[o.outcomeId] = "home";
        else if (n === "2") sides[o.outcomeId] = "away";
      }
    }
    if (!key || Object.keys(sides).length < 2) continue;
    const handicap = Number(m.handicap ?? 0);
    if (key !== "h2h" && !Number.isFinite(handicap)) continue;
    const rank = periodRank(m.period, !threeWaySports.has(sport));
    out[String(m.marketId)] = { key, handicap, sides, rank, sport, period: m.period === undefined ? undefined : String(m.period) };
  }
  return out;
}

interface RawPlayer {
  active?: boolean;
  price?: number | string;
  betslip?: string | null;
}
interface RawBookmakerOdds {
  bookmakerIsActive?: boolean;
  suspended?: boolean;
  fixturePath?: string | null;
  markets?: Record<string, { marketActive?: boolean; outcomes?: Record<string, { players?: Record<string, RawPlayer> }> }>;
}
interface RawFixture {
  fixtureId?: string;
  tournamentId?: number | string;
  startTime?: string;
  participant1Name?: string;
  participant2Name?: string;
  bookmakerOdds?: Record<string, RawBookmakerOdds>;
}

/** Odds responses come as an array, or an object holding one; accept any of them. */
export function fixtureList(raw: unknown): RawFixture[] {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const o = raw as Record<string, unknown>;
  for (const k of ["events", "fixtures", "data"]) if (Array.isArray(o[k])) return o[k] as RawFixture[];
  if (typeof o.fixtureId === "string") return [o as RawFixture];
  const vals = Object.values(o);
  if (vals.length && vals.every((v) => v && typeof v === "object" && "fixtureId" in (v as object))) return vals as RawFixture[];
  return [];
}

/** A fixture's Bet365 prices, before team names are known. */
export interface OddsFixture {
  id: string;
  tournamentId?: number;
  date: string;
  home?: string;
  away?: string;
  link?: string | null;
  markets: ExtMarket[];
}

/**
 * Reads one bookmaker's prices from an odds response. Lines: the market's
 * handicap is the total for totals, and the home team's line for spreads (so
 * the away team gets the opposite).
 */
export function parseOdds(raw: unknown, markets: MarketMap, bookmaker: string): OddsFixture[] {
  const out: OddsFixture[] = [];
  for (const fx of fixtureList(raw)) {
    const bo = fx.bookmakerOdds?.[bookmaker];
    if (!fx.fixtureId || !fx.startTime || !bo || bo.suspended || bo.bookmakerIsActive === false) continue;
    const byKey = new Map<MarketKey, ExtMarket>();
    // Plain full-time markets first, so if a game has the same market under
    // two labels, the plain one is kept.
    const seen = new Set<string>();
    const entries = Object.entries(bo.markets ?? {})
      .filter(([id]) => markets[id])
      .sort(([a], [b]) => (markets[a].rank ?? 0) - (markets[b].rank ?? 0) || Number(a) - Number(b));
    const h2hFrom = new Set<string>(); // head to head comes from one market only
    for (const [marketId, m] of entries) {
      const info = markets[marketId];
      if (!info || m.marketActive === false) continue;
      if (info.key === "h2h" && h2hFrom.size && !h2hFrom.has(marketId)) continue;
      for (const [outcomeId, o] of Object.entries(m.outcomes ?? {})) {
        const side = info.sides[outcomeId];
        const players = o.players ?? {};
        const p = players["0"] ?? Object.values(players)[0];
        if (!side || !p || p.active === false) continue;
        const price = Number(p.price);
        if (!Number.isFinite(price) || price <= 1) continue;
        const point =
          info.key === "totals" ? info.handicap : info.key === "spreads" ? (side === "home" ? info.handicap : -info.handicap || 0) : undefined;
        const dup = `${info.key}|${side}|${point ?? ""}`;
        if (seen.has(dup)) continue;
        seen.add(dup);
        if (info.key === "h2h") h2hFrom.add(marketId);
        let mk = byKey.get(info.key);
        if (!mk) byKey.set(info.key, (mk = { key: info.key, outcomes: [] }));
        const out: ExtOutcome = point === undefined ? { side, price } : { side, price, point };
        if (typeof p.betslip === "string" && p.betslip) out.link = p.betslip;
        mk.outcomes.push(out);
      }
    }
    if (!byKey.size) continue;
    out.push({
      id: fx.fixtureId,
      tournamentId: fx.tournamentId === undefined ? undefined : Number(fx.tournamentId),
      date: fx.startTime,
      home: fx.participant1Name,
      away: fx.participant2Name,
      link: bo.fixturePath ?? null,
      markets: [...byKey.values()],
    });
  }
  return out;
}

/** Fixture ID → team names, from /v4/fixtures. */
export type FixtureNames = Record<string, { home: string; away: string }>;

export function fixtureNames(raw: unknown): FixtureNames {
  const out: FixtureNames = {};
  for (const f of fixtureList(raw) as (RawFixture & { participant1Name?: string })[]) {
    if (f.fixtureId && f.participant1Name && f.participant2Name) out[f.fixtureId] = { home: f.participant1Name, away: f.participant2Name };
  }
  return out;
}

/** Adds team names and turns OddsPapi fixtures into the shape the merge uses. Fixtures without names are dropped. */
export function withNames(fixtures: OddsFixture[], names: FixtureNames, lastUpdate: string): ExtFixture[] {
  const out: ExtFixture[] = [];
  for (const f of fixtures) {
    const home = f.home ?? names[f.id]?.home;
    const away = f.away ?? names[f.id]?.away;
    if (!home || !away) continue;
    out.push({ id: f.id, home, away, date: f.date, link: f.link, lastUpdate, markets: f.markets });
  }
  return out;
}

export interface Tournament {
  id: number;
  name: string;
  category: string;
  fixtures: number; // upcoming + future
}

export interface TournamentWanted {
  tournament: string; // e.g. "NBA"
  category?: string; // e.g. "USA"
  tournamentId?: number; // skips the lookup
}

/** Picks the tournament for a sport: exact name first, then names starting with it; ties go to the one with more fixtures. */
export function pickTournament(list: Tournament[], want: TournamentWanted): Tournament | null {
  const name = norm(want.tournament);
  const inCategory = list.filter((t) => !want.category || norm(t.category).includes(norm(want.category)));
  const byFixtures = (a: Tournament, b: Tournament) => b.fixtures - a.fixtures;
  const exact = inCategory.filter((t) => norm(t.name) === name).sort(byFixtures);
  if (exact.length) return exact[0];
  const prefix = inCategory.filter((t) => norm(t.name).startsWith(name)).sort(byFixtures);
  return prefix[0] ?? null;
}

/** Market ID → "name (type, period)" for the given sports, to describe IDs that weren't recognised. */
export function marketCatalog(raw: unknown, sportIds: Set<number>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (const m of raw as RawMarket[]) {
    if (!sportIds.has(Number(m.sportId)) || m.playerProp) continue;
    out[String(m.marketId)] = `${m.marketName ?? "?"} (${m.marketType ?? "?"}, ${m.period ?? "no period"}${m.handicap ? `, ${m.handicap}` : ""})`;
  }
  return out;
}

/**
 * A one-line description of an odds response, for working out why no prices
 * came through: its shape, the games in it, which bookmakers they had, and how
 * many of the chosen bookmaker's market IDs were recognised.
 */
export function summarizeOdds(raw: unknown, markets: MarketMap, bookmaker: string, catalog: Record<string, string> = {}): string {
  const shape = Array.isArray(raw)
    ? `a list of ${raw.length}`
    : raw && typeof raw === "object"
      ? `an object with keys ${Object.keys(raw).slice(0, 8).join(", ") || "(none)"}`
      : `${typeof raw}`;
  const list = fixtureList(raw);
  const books = new Map<string, number>();
  const leagues = new Map<string, number>();
  const ids = new Set<string>();
  let withBook = 0;
  let sampleLink = "";
  let sampleSlip = "";
  for (const fx of list) {
    const t = String(fx.tournamentId ?? "?");
    leagues.set(t, (leagues.get(t) ?? 0) + 1);
    for (const k of Object.keys(fx.bookmakerOdds ?? {})) books.set(k, (books.get(k) ?? 0) + 1);
    const bo = fx.bookmakerOdds?.[bookmaker];
    if (bo) {
      withBook++;
      if (!sampleLink && bo.fixturePath) sampleLink = String(bo.fixturePath);
      if (!sampleSlip) {
        for (const m of Object.values(bo.markets ?? {})) {
          for (const o of Object.values(m.outcomes ?? {})) {
            const slip = Object.values(o.players ?? {}).find((p) => p.betslip)?.betslip;
            if (slip) sampleSlip = String(slip);
            if (sampleSlip) break;
          }
          if (sampleSlip) break;
        }
      }
      for (const id of Object.keys(bo.markets ?? {})) ids.add(id);
    }
  }
  const known = [...ids].filter((id) => markets[id]);
  const unknown = [...ids].filter((id) => !markets[id]).slice(0, 6);
  const parts = [`response was ${shape}`, `${list.length} games found`];
  if (leagues.size) parts.push(`by league: ${[...leagues].map(([t, n]) => `#${t} ${n}`).join(", ")}`);
  parts.push(books.size ? `bookmakers in it: ${[...books].map(([k, n]) => `${k} (${n})`).slice(0, 8).join(", ")}` : "no bookmaker odds in it");
  if (withBook) {
    parts.push(`${bookmaker} on ${withBook} games with ${ids.size} market IDs, ${known.length} recognised`);
    parts.push(`game link e.g. ${sampleLink || "none"}`, `bet slip e.g. ${sampleSlip || "none"}`);
    if (!known.length && unknown.length) parts.push(`e.g. ${unknown.map((id) => (catalog[id] ? `${id} = ${catalog[id]}` : `${id} (not in market list)`)).join(", ")}`);
  }
  return parts.join("; ");
}
