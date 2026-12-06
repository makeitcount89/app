import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CACHE_MINUTES, MARKETS, SPORTS } from "../config";
import { findArbs } from "./arbs";
import type { ApiEvent, Arb } from "./types";

const BASE = "https://api.the-odds-api.com/v4";
export const ODDS_TAG = "odds";
export const SPORTS_COOKIE = "sports";

export interface SportStatus {
  title: string;
  events: number;
  error?: string;
}

/** A sport you can pick in the selector. */
export interface SportOption {
  key: string;
  title: string;
  active: boolean; // in season, according to The Odds API
  cost: number; // credits per fetch: markets × regions
}

export interface Scan {
  arbs: Arb[];
  sports: SportStatus[];
  options: SportOption[];
  selected: string[];
  fetchedAt: string | null; // when the oldest cached response was fetched
  creditsRemaining: number | null;
  sample: boolean;
  error?: string;
}

const costOf = (regions: string) => MARKETS.length * regions.split(",").length;

/** Sport keys from the cookie, keeping only ones in config.ts. */
export function parseSelection(cookie: string | undefined): string[] {
  const wanted = new Set((cookie ?? "").split(",").map((s) => s.trim()));
  return SPORTS.filter((s) => wanted.has(s.key)).map((s) => s.key);
}

function apiKey(): string | undefined {
  return process.env.ODDS_API_KEY?.trim() || undefined;
}

function emptyScan(selected: string[], options: SportOption[], sample: boolean): Scan {
  return { arbs: [], sports: [], options, selected, fetchedAt: null, creditsRemaining: null, sample };
}

function sampleScan(selected: string[]): Scan {
  const options = SPORTS.map((s) => ({ key: s.key, title: s.title, active: s.key === "basketball_nba", cost: costOf(s.regions) }));
  if (!selected.includes("basketball_nba")) return emptyScan(selected, options, true);
  const file = path.join(process.cwd(), "data", "sample-nba.json");
  const events: ApiEvent[] = JSON.parse(readFileSync(file, "utf8"));
  return {
    ...emptyScan(selected, options, true),
    arbs: findArbs(events, "NBA"),
    sports: [{ title: "NBA (sample data)", events: events.length }],
  };
}

function describeError(status: number, body: string): string {
  if (status === 401) return "API key rejected (401). Check ODDS_API_KEY.";
  if (status === 429) return "Out of API credits or rate limited (429).";
  try {
    return `API error ${status}: ${JSON.parse(body).message ?? body}`;
  } catch {
    return `API error ${status}`;
  }
}

/** Sports that are in season. This endpoint costs no credits. */
async function activeSportKeys(key: string): Promise<Set<string> | null> {
  const res = await fetch(`${BASE}/sports?apiKey=${key}`, {
    next: { revalidate: 6 * 3600, tags: [ODDS_TAG] },
  });
  if (!res.ok) return null;
  const list: { key: string; active: boolean }[] = await res.json();
  return new Set(list.filter((s) => s.active).map((s) => s.key));
}

/** Scan the selected sports. Sports that aren't selected cost nothing. */
export async function getScan(selected: string[]): Promise<Scan> {
  const key = apiKey();
  if (!key || process.env.USE_SAMPLE_DATA === "1") return sampleScan(selected);

  const active = await activeSportKeys(key);
  const options: SportOption[] = SPORTS.map((s) => ({
    key: s.key,
    title: s.title,
    active: active ? active.has(s.key) : true,
    cost: costOf(s.regions),
  }));
  if (!active) {
    return { ...emptyScan(selected, options, false), error: "Couldn't reach The Odds API. Check ODDS_API_KEY." };
  }

  const chosen = SPORTS.filter((s) => selected.includes(s.key));
  const fetchedTimes: number[] = [];
  const remaining: number[] = [];
  const sports: SportStatus[] = [];
  const arbs: Arb[] = [];

  await Promise.all(
    chosen.map(async (sport, i) => {
      if (!active.has(sport.key)) {
        sports[i] = { title: sport.title, events: 0, error: "Not in season" };
        return;
      }
      const url =
        `${BASE}/sports/${sport.key}/odds?regions=${sport.regions}` +
        `&markets=${MARKETS.join(",")}&oddsFormat=decimal&apiKey=${key}`;
      try {
        const res = await fetch(url, { next: { revalidate: CACHE_MINUTES * 60, tags: [ODDS_TAG] } });
        const left = Number(res.headers.get("x-requests-remaining"));
        if (res.headers.has("x-requests-remaining") && Number.isFinite(left)) remaining.push(left);
        const date = Date.parse(res.headers.get("date") ?? "");
        fetchedTimes.push(Number.isFinite(date) ? date : Date.now());

        if (!res.ok) {
          sports[i] = { title: sport.title, events: 0, error: describeError(res.status, await res.text()) };
          return;
        }
        const events: ApiEvent[] = await res.json();
        sports[i] = { title: sport.title, events: events.length };
        arbs.push(...findArbs(events, sport.title));
      } catch (e) {
        sports[i] = { title: sport.title, events: 0, error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );

  arbs.sort((a, b) => b.profitPct - a.profitPct);
  return {
    arbs,
    sports,
    options,
    selected,
    fetchedAt: fetchedTimes.length ? new Date(Math.min(...fetchedTimes)).toISOString() : null,
    creditsRemaining: remaining.length ? Math.min(...remaining) : null,
    sample: false,
  };
}
