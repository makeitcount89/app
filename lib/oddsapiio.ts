import "server-only";
// Second odds source: odds-api.io, used only for Bet365, which The Odds API
// doesn't return for Australia. Set ODDS_API_IO_KEY to turn it on.
//
// Per sport and scan this makes one /events request, plus one /odds/multi
// request per 10 matched games. Responses are cached like The Odds API's.
import { CACHE_MINUTES } from "../config";
import { matchEvents, mergeBet365, type IoEvent, type IoOddsEvent } from "./bet365";
import type { ApiEvent } from "./types";

// ODDS_API_IO_BASE is only for testing against a local stand-in.
const BASE = process.env.ODDS_API_IO_BASE || "https://api.odds-api.io/v3";
// The bookmaker name exactly as odds-api.io spells it (case-sensitive).
const BOOKMAKER = process.env.ODDS_API_IO_BOOKMAKER?.trim() || "Bet365";
const MULTI_MAX = 10;

export const bet365Enabled = () => Boolean(process.env.ODDS_API_IO_KEY?.trim());

// The Odds API sport key prefix → odds-api.io sport slug.
const SPORT_SLUGS: [string, string][] = [
  ["basketball_", "basketball"],
  ["americanfootball_", "american-football"],
  ["icehockey_", "ice-hockey"],
  ["soccer_", "football"],
  ["aussierules_", "aussie-rules"],
  ["rugbyleague_", "rugby"],
  ["baseball_", "baseball"],
];

export function ioSportFor(sportKey: string): string | null {
  return SPORT_SLUGS.find(([p]) => sportKey.startsWith(p))?.[1] ?? null;
}

export interface Bet365Result {
  events: ApiEvent[]; // The Odds API games, with Bet365 added where found
  matched: number; // games Bet365 had prices for
  error?: string;
}

function describe(status: number, body: string): string {
  let msg = "";
  try {
    const j = JSON.parse(body);
    msg = j.error ?? j.message ?? "";
  } catch {}
  if (status === 401) return "Bet365: odds-api.io rejected the key (401). Check ODDS_API_IO_KEY.";
  if (status === 403) return `Bet365: not on your odds-api.io plan (403)${msg ? `: ${msg}` : ""}.`;
  if (status === 429) return "Bet365: odds-api.io rate limit reached (429). Try again later.";
  return `Bet365: odds-api.io error ${status}${msg ? `: ${msg}` : ""}`;
}

/**
 * Adds Bet365 prices to one sport's games. Never throws: on failure the games
 * come back unchanged with an error to show.
 */
export async function addBet365(sportKey: string, events: ApiEvent[]): Promise<Bet365Result> {
  const key = process.env.ODDS_API_IO_KEY?.trim();
  const sport = ioSportFor(sportKey);
  if (!key || !sport || events.length === 0) return { events, matched: 0 };
  const init = { next: { revalidate: CACHE_MINUTES * 60, tags: ["odds"] } };
  try {
    // Without a league, one request covers the whole sport, and the same
    // cached answer serves every league of that sport (NBA, NBL, NCAAB...).
    const evRes = await fetch(
      `${BASE}/events?sport=${sport}&status=pending&bookmaker=${encodeURIComponent(BOOKMAKER)}&apiKey=${key}`,
      init,
    );
    if (!evRes.ok) return { events, matched: 0, error: describe(evRes.status, await evRes.text()) };
    const ioEvents: IoEvent[] = await evRes.json();
    const matches = matchEvents(events, Array.isArray(ioEvents) ? ioEvents : []);
    if (!matches.length) return { events, matched: 0 };

    // Sorted ids so the same games give the same cached URL.
    const ids = [...new Set(matches.map((m) => String(m.io.id)))].sort();
    const odds: IoOddsEvent[] = [];
    let error: string | undefined;
    for (let i = 0; i < ids.length; i += MULTI_MAX) {
      const res = await fetch(
        `${BASE}/odds/multi?eventIds=${ids.slice(i, i + MULTI_MAX).join(",")}` +
          `&bookmakers=${encodeURIComponent(BOOKMAKER)}&apiKey=${key}`,
        init,
      );
      if (!res.ok) {
        error = describe(res.status, await res.text());
        break;
      }
      const body = await res.json();
      odds.push(...(Array.isArray(body) ? body : [body]));
    }
    const merged = mergeBet365(events, matches, odds, BOOKMAKER);
    const matched = merged.filter((ev, i) => ev !== events[i]).length;
    return { events: merged, matched, error };
  } catch (e) {
    return { events, matched: 0, error: `Bet365: ${e instanceof Error ? e.message : String(e)}` };
  }
}
