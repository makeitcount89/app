// Turns odds from odds-api.io (used only for Bet365) into The Odds API's shape
// and adds them to the matching games, so every scan treats Bet365 like any
// other bookmaker. No server-only code here, so it can be tested directly.
import type { ApiBookmaker, ApiEvent, ApiMarket, ApiOutcome } from "./types";

/** An event from odds-api.io /events. */
export interface IoEvent {
  id: number | string;
  home: string;
  away: string;
  date: string;
  status?: string;
}

export interface IoOddsEntry {
  home?: string | number;
  away?: string | number;
  draw?: string | number;
  over?: string | number;
  under?: string | number;
  hdp?: number | string;
}

export interface IoMarket {
  name: string;
  updatedAt?: string;
  odds: IoOddsEntry[];
}

/** One game from odds-api.io /odds or /odds/multi. */
export interface IoOddsEvent {
  id: number | string;
  home: string;
  away: string;
  date: string;
  urls?: Record<string, string | null | undefined>;
  bookmakers?: Record<string, IoMarket[]>;
}

export const BET365_KEY = "bet365";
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

export const sameTeam = (a: string, b: string) => teamScore(a, b) > 0;

const MAX_START_GAP_MS = 30 * 60 * 1000;

export interface Match {
  event: ApiEvent;
  io: IoEvent;
  swapped: boolean; // odds-api.io lists the teams the other way round
}

/** Pairs each Odds API game with the odds-api.io game with the same teams starting within 30 minutes. */
export function matchEvents(events: ApiEvent[], ioEvents: IoEvent[]): Match[] {
  const out: Match[] = [];
  const used = new Set<string>();
  for (const event of events) {
    const start = Date.parse(event.commence_time);
    let best: Match | null = null;
    let bestScore = 0;
    for (const io of ioEvents) {
      if (used.has(String(io.id))) continue;
      const gap = Math.abs(Date.parse(io.date) - start);
      if (!(gap <= MAX_START_GAP_MS)) continue;
      // Both teams must match. Pick the closest names, then the closest start.
      const hh = teamScore(event.home_team, io.home), aa = teamScore(event.away_team, io.away);
      const ha = teamScore(event.home_team, io.away), ah = teamScore(event.away_team, io.home);
      const straight = hh && aa ? hh + aa : 0;
      const swapped = ha && ah ? ha + ah : 0;
      const score = Math.max(straight, swapped) * 1e9 - gap; // names first, then time
      if (Math.max(straight, swapped) > 0 && (best === null || score > bestScore)) {
        best = { event, io, swapped: swapped > straight };
        bestScore = score;
      }
    }
    if (best) {
      used.add(String(best.io.id));
      out.push(best);
    }
  }
  return out;
}

function price(v: string | number | undefined): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 1 ? n : null;
}

/**
 * Bet365's markets for one game, in The Odds API's shape.
 * - ML → h2h (with Draw when Bet365 prices one).
 * - Spread → spreads. hdp is taken as the home team's line.
 * - Totals → totals.
 */
export function toBookmaker(m: Match, io: IoOddsEvent, bookmakerName: string): ApiBookmaker | null {
  const markets = io.bookmakers?.[bookmakerName];
  if (!markets?.length) return null;
  const { home_team: home, away_team: away } = m.event;
  // The prices labelled home/away belong to odds-api.io's home/away teams.
  const ioHomeTeam = m.swapped ? away : home;
  const ioAwayTeam = m.swapped ? home : away;
  const url = io.urls?.[bookmakerName];
  const link = typeof url === "string" && /^https?:\/\//.test(url) ? url : null;

  const out: ApiMarket[] = [];
  let latest = "";
  for (const mk of markets) {
    const name = mk.name.toLowerCase();
    const outcomes: ApiOutcome[] = [];
    for (const o of mk.odds ?? []) {
      if (name === "ml") {
        const h = price(o.home), a = price(o.away), d = price(o.draw);
        if (h) outcomes.push({ name: ioHomeTeam, price: h });
        if (a) outcomes.push({ name: ioAwayTeam, price: a });
        if (d) outcomes.push({ name: "Draw", price: d });
      } else if (name === "spread") {
        const line = Number(o.hdp);
        const h = price(o.home), a = price(o.away);
        if (!Number.isFinite(line) || !h || !a) continue;
        outcomes.push({ name: ioHomeTeam, price: h, point: line });
        outcomes.push({ name: ioAwayTeam, price: a, point: line === 0 ? 0 : -line });
      } else if (name === "totals") {
        const line = Number(o.hdp);
        const ov = price(o.over), un = price(o.under);
        if (!Number.isFinite(line) || !ov || !un) continue;
        outcomes.push({ name: "Over", price: ov, point: line });
        outcomes.push({ name: "Under", price: un, point: line });
      }
    }
    if (!outcomes.length) continue;
    const key = name === "ml" ? "h2h" : name === "spread" ? "spreads" : "totals";
    if (out.some((x) => x.key === key)) continue; // keep the first market of each kind
    out.push({ key, last_update: mk.updatedAt, link, outcomes });
    if (mk.updatedAt && mk.updatedAt > latest) latest = mk.updatedAt;
  }
  if (!out.length) return null;
  return { key: BET365_KEY, title: BET365_TITLE, last_update: latest || undefined, link, markets: out };
}

/** Adds Bet365 to each matched game, replacing any Bet365 The Odds API already had. */
export function mergeBet365(events: ApiEvent[], matches: Match[], odds: IoOddsEvent[], bookmakerName: string): ApiEvent[] {
  const byId = new Map(odds.map((o) => [String(o.id), o]));
  const extra = new Map<string, ApiBookmaker>();
  for (const m of matches) {
    const io = byId.get(String(m.io.id));
    const book = io && toBookmaker(m, io, bookmakerName);
    if (book) extra.set(m.event.id, book);
  }
  return events.map((ev) => {
    const book = extra.get(ev.id);
    if (!book) return ev;
    return { ...ev, bookmakers: [...ev.bookmakers.filter((b) => b.key !== BET365_KEY), book] };
  });
}
