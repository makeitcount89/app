import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { BACKLAY_EXCLUDED_SPORTS, CACHE_MINUTES, MARKETS, MIDDLE_MAX_LOSS_PCT, OVERTIME_SPORTS, regulationTimeBooks, SPORTS } from "../config";
import { findArbs } from "./arbs";
import { findMiddles, type Middle } from "./middles";
import { findBackLays, type BackLay } from "./backlay";
import { addBet365, oddspapiEnabled, type Bet365Status } from "./oddspapi";
import type { ApiEvent, Arb } from "./types";

// ODDS_API_BASE is only for testing against a local stand-in.
const BASE = process.env.ODDS_API_BASE || "https://api.the-odds-api.com/v4";
export const ODDS_TAG = "odds";
export const SPORTS_COOKIE = "sports";
export const EXCLUDE_BOOKS_COOKIE = "excludeBooks";

export interface BookmakerOption {
  key: string;
  title: string;
}

export interface SportStatus {
  title: string;
  events: number;
  error?: string;
  bet365?: number; // games with Bet365 prices from OddsPapi
}

/** A sport you can pick in the selector. */
export interface SportOption {
  key: string;
  title: string;
  active: boolean; // in season, according to The Odds API
  cost: number; // credits per fetch: markets × regions
}

export interface KeyCredits {
  label: string; // "Key 1", "Key 2" ...
  remaining: number;
}

export interface Scan {
  arbs: Arb[];
  middles: Middle[];
  backLays: BackLay[];
  sports: SportStatus[];
  options: SportOption[];
  selected: string[];
  bookmakers: BookmakerOption[]; // every bookmaker in the fetched odds
  excludedBooks: string[];
  fetchedAt: string | null; // when the oldest cached response was fetched
  credits: KeyCredits[]; // credits left on each key that answered
  usedBackup: boolean; // some odds came from a key other than the first
  bet365: Bet365Status; // the OddsPapi source
  overtimeSports: string[]; // titles of sports whose markets include overtime
  sample: boolean;
  error?: string;
}

const overtimeTitles = () => SPORTS.filter((s) => OVERTIME_SPORTS.some((p) => s.key.startsWith(p))).map((s) => s.title);

const costOf = (regions: string) => MARKETS.length * regions.split(",").length;

/** Sport keys from the cookie, keeping only ones in config.ts. */
export function parseSelection(cookie: string | undefined): string[] {
  const wanted = new Set((cookie ?? "").split(",").map((s) => s.trim()));
  return SPORTS.filter((s) => wanted.has(s.key)).map((s) => s.key);
}

/** Bookmaker keys to leave out, from the cookie. */
export function parseExcludedBooks(cookie: string | undefined): string[] {
  return (cookie ?? "").split(",").map((s) => s.trim()).filter((s) => /^[a-z0-9_]+$/.test(s));
}

function bookmakersIn(events: ApiEvent[], into: Map<string, string>) {
  for (const ev of events) for (const b of ev.bookmakers) into.set(b.key, b.title);
}

function sortedBooks(m: Map<string, string>): BookmakerOption[] {
  return [...m].map(([key, title]) => ({ key, title })).sort((a, b) => a.title.localeCompare(b.title));
}

// API keys, tried in order: ODDS_API_KEY, then ODDS_API_KEY_2, ODDS_API_KEY_3 ...
// Each one is used only when every key before it is out of credits.
const MAX_KEYS = 9;

function apiKeyList(): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  for (let n = 1; n <= MAX_KEYS; n++) {
    const key = process.env[n === 1 ? "ODDS_API_KEY" : `ODDS_API_KEY_${n}`]?.trim();
    if (key) out.push({ key, label: `Key ${n}` });
  }
  return out;
}

/** 401 (out of credits, or a bad key) and 429 (rate limited) are worth retrying with the next key. */
const tryNextKey = (status: number) => status === 401 || status === 429;

/**
 * Fetch with each key in turn until one isn't out of credits. Each key's URL
 * is cached separately, so a key that has run out isn't retried until its
 * cached answer expires.
 */
async function fetchWithFallback(
  keys: string[],
  urlFor: (key: string) => string,
  init: RequestInit,
  credits: Map<number, number>,
): Promise<{ res: Response; keyIndex: number }> {
  for (let i = 0; ; i++) {
    const res = await fetch(urlFor(keys[i]), init);
    const left = Number(res.headers.get("x-requests-remaining"));
    if (res.headers.has("x-requests-remaining") && Number.isFinite(left)) {
      credits.set(i, Math.min(left, credits.get(i) ?? Infinity));
    }
    if (i < keys.length - 1 && tryNextKey(res.status)) continue;
    return { res, keyIndex: i };
  }
}

function emptyScan(selected: string[], excludedBooks: string[], options: SportOption[], sample: boolean): Scan {
  return { arbs: [], middles: [], backLays: [], sports: [], options, selected, bookmakers: [], excludedBooks, fetchedAt: null, credits: [], usedBackup: false, overtimeSports: overtimeTitles(), bet365: { enabled: oddspapiEnabled() && !sample, requestsLeft: null, requestLimit: null, fetchedAt: null, errors: [], leagues: [], markets: null, oddsGames: null, namedGames: null, planBookmakers: null, oddsSummary: [], periods: [] }, sample };
}

function sampleScan(selected: string[], excludedBooks: string[]): Scan {
  const options = SPORTS.map((s) => ({ key: s.key, title: s.title, active: s.key === "basketball_nba", cost: costOf(s.regions) }));
  if (!selected.includes("basketball_nba")) return emptyScan(selected, excludedBooks, options, true);
  const file = path.join(process.cwd(), "data", "sample-nba.json");
  const events: ApiEvent[] = JSON.parse(readFileSync(file, "utf8"));
  const books = new Map<string, string>();
  bookmakersIn(events, books);
  return {
    ...emptyScan(selected, excludedBooks, options, true),
    bookmakers: sortedBooks(books),
    arbs: findArbs(events, "NBA", new Set(excludedBooks)),
    middles: findMiddles(events, "NBA", new Set(excludedBooks), MIDDLE_MAX_LOSS_PCT),
    backLays: findBackLays(events, "NBA", new Set(excludedBooks)),
    sports: [{ title: "NBA (sample data)", events: events.length }],
  };
}

function describeError(status: number, body: string): string {
  if (status === 401) return "Out of API credits, or the key was rejected (401). Check your ODDS_API_KEY variables.";
  if (status === 429) return "Rate limited (429). Try again shortly.";
  try {
    return `API error ${status}: ${JSON.parse(body).message ?? body}`;
  } catch {
    return `API error ${status}`;
  }
}

/** Sports that are in season. This endpoint costs no credits. */
/**
 * Asks every key for the list of sports. This endpoint costs no credits, but
 * its response says how many credits each key has left, so the page can show
 * both balances even while the backup key isn't being used.
 */
async function activeSportKeys(keys: string[], credits: Map<number, number>): Promise<Set<string> | null> {
  const responses = await Promise.all(
    keys.map(async (key, i) => {
      try {
        const res = await fetch(`${BASE}/sports?apiKey=${key}`, {
          next: { revalidate: CACHE_MINUTES * 60, tags: [ODDS_TAG] },
        });
        const left = Number(res.headers.get("x-requests-remaining"));
        if (res.headers.has("x-requests-remaining") && Number.isFinite(left)) {
          credits.set(i, Math.min(left, credits.get(i) ?? Infinity));
        }
        return res;
      } catch {
        return null;
      }
    }),
  );
  const ok = responses.find((r) => r?.ok);
  if (!ok) return null;
  const list: { key: string; active: boolean }[] = await ok.json();
  return new Set(list.filter((s) => s.active).map((s) => s.key));
}

/** Scan the selected sports. Sports that aren't selected cost nothing. */
export async function getScan(selected: string[], excludedBooks: string[] = []): Promise<Scan> {
  const keyList = apiKeyList();
  const keys = keyList.map((k) => k.key);
  if (keys.length === 0 || process.env.USE_SAMPLE_DATA === "1") return sampleScan(selected, excludedBooks);

  const credits = new Map<number, number>();
  const active = await activeSportKeys(keys, credits);
  const options: SportOption[] = SPORTS.map((s) => ({
    key: s.key,
    title: s.title,
    active: active ? active.has(s.key) : true,
    cost: costOf(s.regions),
  }));
  if (!active) {
    return { ...emptyScan(selected, excludedBooks, options, false), error: "Couldn't reach The Odds API. Check ODDS_API_KEY." };
  }

  const chosen = SPORTS.filter((s) => selected.includes(s.key));
  const fetchedTimes: number[] = [];
  let usedBackup = false;
  const sports: SportStatus[] = [];
  const arbs: Arb[] = [];
  const middles: Middle[] = [];
  const backLays: BackLay[] = [];
  const books = new Map<string, string>();
  const exclude = new Set(excludedBooks);
  const fetched: { sport: (typeof chosen)[number]; events: ApiEvent[]; i: number }[] = [];

  await Promise.all(
    chosen.map(async (sport, i) => {
      if (!active.has(sport.key)) {
        sports[i] = { title: sport.title, events: 0, error: "Not in season" };
        return;
      }
      const urlFor = (key: string) =>
        `${BASE}/sports/${sport.key}/odds?regions=${sport.regions}` +
        `&markets=${MARKETS.join(",")}&oddsFormat=decimal&includeLinks=true&includeBetLimits=true&apiKey=${key}`;
      try {
        const { res, keyIndex } = await fetchWithFallback(
          keys,
          urlFor,
          { next: { revalidate: CACHE_MINUTES * 60, tags: [ODDS_TAG] } },
          credits,
        );
        if (keyIndex > 0 && res.ok) usedBackup = true;
        const date = Date.parse(res.headers.get("date") ?? "");
        fetchedTimes.push(Number.isFinite(date) ? date : Date.now());

        if (!res.ok) {
          sports[i] = { title: sport.title, events: 0, error: describeError(res.status, await res.text()) };
          return;
        }
        const events: ApiEvent[] = await res.json();
        sports[i] = { title: sport.title, events: events.length };
        fetched.push({ sport, events, i });
      } catch (e) {
        sports[i] = { title: sport.title, events: 0, error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );

  // Bet365 from OddsPapi, added to all sports at once (one request covers up to 5 leagues).
  const { results, status: bet365 } = await addBet365(fetched.map((f) => ({ sport: f.sport, events: f.events })));
  fetched.forEach(({ sport, i }, n) => {
    const { events, matched } = results[n];
    if (bet365.enabled && sport.oddspapi) sports[i] = { ...sports[i], bet365: matched };
    bookmakersIn(events, books);
    // Also leave out bookmakers that price this sport on regulation time only.
    const reg = regulationTimeBooks(sport.key);
    const skip = reg.length ? new Set([...exclude, ...reg]) : exclude;
    arbs.push(...findArbs(events, sport.title, skip));
    middles.push(...findMiddles(events, sport.title, skip, MIDDLE_MAX_LOSS_PCT));
    if (!BACKLAY_EXCLUDED_SPORTS.some((p) => sport.key.startsWith(p))) {
      backLays.push(...findBackLays(events, sport.title, skip));
    }
  });

  arbs.sort((a, b) => b.profitPct - a.profitPct);
  middles.sort((x, y) => y.missPct - x.missPct || y.hits - x.hits);
  backLays.sort((a, b) => b.profitPct - a.profitPct);
  return {
    arbs,
    middles,
    backLays,
    sports,
    options,
    selected,
    bookmakers: sortedBooks(bet365.enabled && !books.has("bet365") ? books.set("bet365", "Bet365 (no prices yet)") : books),
    excludedBooks,
    fetchedAt: fetchedTimes.length ? new Date(Math.min(...fetchedTimes)).toISOString() : null,
    credits: [...credits].sort(([a], [b]) => a - b).map(([i, remaining]) => ({ label: keyList[i].label, remaining })),
    usedBackup,
    overtimeSports: overtimeTitles(),
    bet365,
    sample: false,
  };
}
