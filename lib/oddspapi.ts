import "server-only";
// Second odds source: OddsPapi v4 (https://oddspapi.io), used only for Bet365,
// which The Odds API doesn't return for Australia. Set ODDSPAPI_KEY to turn it
// on.
//
// The free plan has 250 requests a month, so every answer is cached, reduced to
// what the scanner uses (so it's small enough to cache):
// - sports, markets and leagues: 30 days (a few requests a month)
// - team names for a league's games: 7 days, or 1 day when new games appear
// - Bet365 odds: ODDSPAPI_CACHE_MINUTES, one request for up to 5 leagues
// /v4/account, which shows the requests left, is free.
import { unstable_cache } from "next/cache";
import { ODDSPAPI_CACHE_MINUTES, ODDSPAPI_RESERVE, SPORTS, type SportConfig } from "../config";
import { mergeBet365, type ExtFixture } from "./bet365";
import {
  compactMarkets,
  fixtureNames,
  marketCatalog,
  parseOdds,
  pickTournament,
  summarizeOdds,
  withNames,
  type FixtureNames,
  type MarketMap,
  type OddsFixture,
  type Tournament,
} from "./oddspapi-parse";
import type { ApiEvent } from "./types";

// ODDSPAPI_BASE is only for testing against a local stand-in.
const BASE = process.env.ODDSPAPI_BASE || "https://api.oddspapi.io/v4";
const BOOKMAKER = process.env.ODDSPAPI_BOOKMAKER?.trim() || "bet365";
export const ODDSPAPI_TAG = "oddspapi";
const DAY = 86400;
const TOURNAMENTS_PER_CALL = 5;

const apiKey = () => process.env.ODDSPAPI_KEY?.trim() || "";
export const oddspapiEnabled = () => Boolean(apiKey());

// Calls go one at a time, spaced out, across all endpoints: OddsPapi's limit
// isn't only per endpoint, and a rate-limited call still uses a request.
const GAP_MS = 1500;
const SLOW_GAP_MS: Record<string, number> = { fixtures: 2500 };
let lastCallAt = 0;
let queue: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function describe(status: number, body: unknown): string {
  const e = (body as { error?: { code?: string; message?: string } })?.error;
  const code = e?.code ?? "";
  if (code === "REQUEST_LIMIT_EXCEEDED") return "OddsPapi: this month's requests are used up. Bet365 returns when they reset on the 1st.";
  if (code === "RESTRICTED_ACCESS" || status === 403) return `OddsPapi: not included in your plan (403)${e?.message ? `: ${e.message}` : ""}.`;
  if (status === 401) return "OddsPapi rejected the key (401). Check ODDSPAPI_KEY.";
  return `OddsPapi error ${status}${e?.message ? `: ${e.message}` : code ? `: ${code}` : ""}`;
}

// After a rate limit that a retry didn't clear, no calls at all for a couple
// of minutes, so the rest of the scan doesn't spend requests being refused.
let rateLimitedAt = 0;

// After an error, the same call isn't repeated for a while, so a page reload
// doesn't spend another request on something that just failed. In memory only.
// Rate limits clear quickly, so those are retried sooner.
const ERROR_COOLDOWN_MS = 30 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 1000;
const recentErrors = new Map<string, { at: number; error: string }>();

/** Thrown inside cached functions so failures aren't cached. */
class CallError extends Error {}

/** Unwraps a call inside a cached function: errors are thrown, so they're not cached. */
function must<T>(r: Result<T>): T {
  if (!r.ok) throw new CallError(r.error);
  return r.data;
}

/** Runs a cached lookup, turning a thrown CallError back into a result. */
async function attempt<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// Identical calls already on their way share one request.
const inFlight = new Map<string, Promise<Result<unknown>>>();

/** One call: shared with an identical call in progress, queued, spaced out, retried once if rate limited. */
function call<T>(endpoint: string, params: Record<string, string>): Promise<Result<T>> {
  const id = `${endpoint}?${new URLSearchParams(params)}`;
  const pending = inFlight.get(id);
  if (pending) return pending as Promise<Result<T>>;
  const p = callOnce<T>(id, endpoint, params).finally(() => inFlight.delete(id));
  inFlight.set(id, p);
  return p;
}

async function callOnce<T>(id: string, endpoint: string, params: Record<string, string>): Promise<Result<T>> {
  const recent = recentErrors.get(id);
  const cooldown = recent && recent.error.includes(" 429") ? RATE_LIMIT_COOLDOWN_MS : ERROR_COOLDOWN_MS;
  if (recent && Date.now() - recent.at < cooldown) return { ok: false, error: recent.error };
  if (Date.now() - rateLimitedAt < RATE_LIMIT_COOLDOWN_MS) {
    return { ok: false, error: "OddsPapi is rate limiting requests. Bet365 will be fetched again in a couple of minutes." };
  }
  // One call at a time, even when two page loads arrive together.
  const run = queue.then(() => callNow<T>(endpoint, params));
  queue = run.catch(() => undefined);
  const r = await run;
  if (!r.ok && r.error.includes(" 429") && !r.error.includes("used up")) rateLimitedAt = Date.now();
  if (r.ok) recentErrors.delete(id);
  else recentErrors.set(id, { at: Date.now(), error: r.error });
  return r;
}

async function callNow<T>(endpoint: string, params: Record<string, string>): Promise<Result<T>> {
  const qs = new URLSearchParams({ ...params, apiKey: apiKey() });
  for (let attempt = 0; ; attempt++) {
    const wait = lastCallAt + (SLOW_GAP_MS[endpoint] ?? GAP_MS) - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    try {
      const res = await fetch(`${BASE}/${endpoint}?${qs}`, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (res.ok) return { ok: true, data: body as T };
      const err = (body as { error?: { code?: string; retryMs?: number } })?.error;
      // Any 429 except "monthly requests used up" is a short wait: retry once.
      if (res.status === 429 && err?.code !== "REQUEST_LIMIT_EXCEEDED" && attempt === 0) {
        await sleep(Math.min(Number(err?.retryMs) || 3000, 10000) + 250);
        lastCallAt = Date.now();
        continue;
      }
      return { ok: false, error: `${describe(res.status, body)} (${endpoint})` };
    } catch (e) {
      return { ok: false, error: `OddsPapi (${endpoint}): ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

const getSports = unstable_cache(
  async (): Promise<{ id: number; name: string }[]> => {
    const data = must(await call<{ sportId: number; slug?: string; sportName?: string }[]>("sports", {}));
    return (Array.isArray(data) ? data : []).map((s) => ({ id: s.sportId, name: `${s.slug ?? ""}|${s.sportName ?? ""}` }));
  },
  ["oddspapi-sports"],
  { revalidate: 30 * DAY, tags: [ODDSPAPI_TAG] },
);

function sportIdFor(list: { id: number; name: string }[], wanted: string): number | null {
  const w = norm(wanted);
  const hit =
    list.find((s) => s.name.split("|").some((n) => norm(n) === w)) ??
    (w === "aussierules" ? list.find((s) => /aussie|australianrules|afl/.test(norm(s.name))) : undefined);
  return hit?.id ?? null;
}

const getMarkets = unstable_cache(
  async (sportIds: number[], threeWay: number[]): Promise<{ map: MarketMap; catalog: Record<string, string> }> => {
    const raw = must(await call<unknown>("markets", {}));
    return { map: compactMarkets(raw, new Set(sportIds), new Set(threeWay)), catalog: marketCatalog(raw, new Set(sportIds)) };
  },
  ["oddspapi-markets"],
  { revalidate: 30 * DAY, tags: [ODDSPAPI_TAG] },
);

const getTournaments = unstable_cache(
  async (sportId: number): Promise<Tournament[]> => {
    const data = must(await call<Record<string, unknown>[]>("tournaments", { sportId: String(sportId) }));
    return (Array.isArray(data) ? data : []).map((t) => ({
      id: Number(t.tournamentId),
      name: String(t.tournamentName ?? ""),
      category: String(t.categoryName ?? ""),
      fixtures: Number(t.upcomingFixtures ?? 0) + Number(t.futureFixtures ?? 0),
    }));
  },
  ["oddspapi-tournaments"],
  { revalidate: 30 * DAY, tags: [ODDSPAPI_TAG] },
);

// `bucket` lets a fresh copy be fetched (once a day at most) when odds turn up
// for games the cached copy doesn't know.
const getFixtureNames = unstable_cache(
  async (tournamentId: number, _bucket: string): Promise<FixtureNames> =>
    fixtureNames(must(await call<unknown>("fixtures", { tournamentId: String(tournamentId), statusId: "0" }))),
  ["oddspapi-fixture-names"],
  { revalidate: 7 * DAY, tags: [ODDSPAPI_TAG] },
);

const getOdds = unstable_cache(
  async (
    tournamentIds: string,
    markets: { map: MarketMap; catalog: Record<string, string> },
  ): Promise<{ fetchedAt: string; fixtures: OddsFixture[]; summary: string }> => {
    const raw = must(await call<unknown>("odds-by-tournaments", { tournamentIds, bookmaker: BOOKMAKER }));
    return {
      fetchedAt: new Date().toISOString(),
      fixtures: parseOdds(raw, markets.map, BOOKMAKER),
      summary: summarizeOdds(raw, markets.map, BOOKMAKER, markets.catalog),
    };
  },
  ["oddspapi-odds"],
  { revalidate: ODDSPAPI_CACHE_MINUTES * 60, tags: [ODDSPAPI_TAG] },
);

// The account (requests left) is free, but still goes through the queue so it
// isn't sent at the same moment as another call. Kept for 5 minutes.
const getAccount = unstable_cache(
  async (): Promise<Record<string, unknown>> => must(await call<Record<string, unknown>>("account", {})),
  ["oddspapi-account"],
  { revalidate: 300, tags: [ODDSPAPI_TAG] },
);

/** Requests left this month, from the free /v4/account. Null if unknown. */
async function requestsLeft(): Promise<{ left: number | null; limit: number | null; bookmakers: string[] | null }> {
  const none = { left: null, limit: null, bookmakers: null };
  try {
    const r = await attempt(() => getAccount());
    if (!r.ok) return none;
    const a = r.data as { subscriptions?: unknown; current_subscription_id?: unknown };
    const subs: Record<string, unknown>[] = Array.isArray(a?.subscriptions) ? a.subscriptions : [];
    const sub = subs.find((s) => s.subscription_id === a.current_subscription_id) ?? subs.find((s) => s.is_active) ?? subs[0];
    const books = sub?.bookmakers;
    const bookmakers = books && typeof books === "object" ? Object.keys(books) : null;
    const limit = Number(sub?.request_limit), used = Number(sub?.request_count);
    if (!Number.isFinite(limit) || !Number.isFinite(used)) return { ...none, bookmakers };
    return { left: Math.max(0, limit - used), limit, bookmakers };
  } catch {
    return none;
  }
}

export interface Bet365Status {
  enabled: boolean;
  requestsLeft: number | null;
  requestLimit: number | null;
  fetchedAt: string | null;
  errors: string[];
  // How far it got, for the footer: which leagues were found, how many market
  // IDs were recognised, how many games had Bet365 odds, and how many had names.
  // name/category: the OddsPapi league picked (empty when set in config.ts).
  // games: games OddsPapi sent for it. alternatives: other leagues with a
  // similar name, listed when this one sent no games.
  leagues: { title: string; tournamentId: number; name: string; category: string; games: number | null; alternatives: string[] }[];
  markets: number | null;
  oddsGames: number | null;
  namedGames: number | null;
  planBookmakers: string[] | null; // bookmakers your OddsPapi plan includes, from /v4/account
  periods: string[]; // per scanned sport, the period labels of the markets used, preferred first
  oddsSummary: string[]; // what each odds response contained
}

/**
 * Adds Bet365 prices to every scanned sport's games. Never throws: on any
 * failure the games come back unchanged and the problem is listed in errors.
 * Returns the number of games per sport that got Bet365 prices.
 */
export async function addBet365(
  scanned: { sport: SportConfig; events: ApiEvent[] }[],
): Promise<{ results: { events: ApiEvent[]; matched: number }[]; status: Bet365Status }> {
  const unchanged = scanned.map((s) => ({ events: s.events, matched: 0 }));
  const status: Bet365Status = {
    enabled: oddspapiEnabled(),
    requestsLeft: null,
    requestLimit: null,
    fetchedAt: null,
    errors: [],
    leagues: [],
    markets: null,
    oddsGames: null,
    namedGames: null,
    planBookmakers: null,
    oddsSummary: [],
    periods: [],
  };
  if (!status.enabled) return { results: unchanged, status };

  const quota = await requestsLeft();
  status.requestsLeft = quota.left;
  status.requestLimit = quota.limit;
  status.planBookmakers = quota.bookmakers;
  const wanted = scanned.filter((s) => s.sport.oddspapi && s.events.length > 0);
  if (!wanted.length) return { results: unchanged, status };
  if (quota.left !== null && quota.left < ODDSPAPI_RESERVE) {
    status.errors.push(`OddsPapi: only ${quota.left} requests left this month, so Bet365 is paused until they reset on the 1st.`);
    return { results: unchanged, status };
  }

  // Sport IDs, then each sport's league.
  const sports = await attempt(() => getSports());
  if (!sports.ok) return { results: unchanged, status: { ...status, errors: [sports.error] } };
  const sportIdOf = new Map<SportConfig, number>();
  for (const { sport } of wanted) {
    const id = sportIdFor(sports.data, sport.oddspapi!.sport);
    if (id === null) status.errors.push(`OddsPapi: no sport called "${sport.oddspapi!.sport}" (${sport.title}).`);
    else sportIdOf.set(sport, id);
  }
  const tournamentOf = new Map<SportConfig, number>();
  const picked = new Map<SportConfig, { name: string; category: string; alternatives: string[] }>();
  for (const [sport, sportId] of sportIdOf) {
    const want = sport.oddspapi!;
    if (want.tournamentId) {
      tournamentOf.set(sport, want.tournamentId);
      continue;
    }
    const list = await attempt(() => getTournaments(sportId));
    if (!list.ok) {
      status.errors.push(list.error);
      continue;
    }
    const t = pickTournament(list.data, want);
    if (t) {
      tournamentOf.set(sport, t.id);
      const w = norm(want.tournament);
      const alternatives = list.data
        .filter((x) => x.id !== t.id && norm(x.name).includes(w))
        .sort((a, b) => b.fixtures - a.fixtures)
        .slice(0, 8)
        .map((x) => `#${x.id} ${x.name} (${x.category}, ${x.fixtures} upcoming)`);
      picked.set(sport, { name: `${t.name}`, category: t.category, alternatives });
    }
    else status.errors.push(`OddsPapi: couldn't find ${sport.title} ("${want.tournament}"). Set its tournamentId in config.ts.`);
  }
  status.leagues = [...tournamentOf].map(([sport, tournamentId]) => ({
    title: sport.title,
    tournamentId,
    name: picked.get(sport)?.name ?? "",
    category: picked.get(sport)?.category ?? "",
    games: null,
    alternatives: picked.get(sport)?.alternatives ?? [],
  }));
  if (!tournamentOf.size) return { results: unchanged, status };

  // Market IDs for every sport in config, so one cached copy serves any selection.
  const ids = [...new Set(SPORTS.map((s) => (s.oddspapi ? sportIdFor(sports.data, s.oddspapi.sport) : null)).filter((x): x is number => x !== null))];
  const soccer = sports.data.filter((s) => s.name.split("|").some((n) => norm(n) === "soccer")).map((s) => s.id);
  const markets = await attempt(() => getMarkets(ids.sort((a, b) => a - b), soccer.filter((id) => ids.includes(id)).sort((a, b) => a - b)));
  if (!markets.ok) return { results: unchanged, status: { ...status, errors: [...status.errors, markets.error] } };
  status.markets = Object.keys(markets.data.map).length;
  for (const id of new Set(sportIdOf.values())) {
    const labels = new Map<string, number>();
    for (const m of Object.values(markets.data.map)) {
      if (m.sport === id) labels.set(m.period ?? "no period", Math.min(labels.get(m.period ?? "no period") ?? 9, m.rank ?? 0));
    }
    const name = sports.data.find((x) => x.id === id)?.name.split("|").filter(Boolean).pop() ?? `sport ${id}`;
    const list = [...labels].sort((a, b) => a[1] - b[1]).map(([p]) => p);
    if (list.length) status.periods.push(`${name}: ${list.join(", ")}`);
  }

  // Bet365 odds, up to 5 leagues per request.
  const tids = [...new Set(tournamentOf.values())].sort((a, b) => a - b);
  const fixtures: OddsFixture[] = [];
  for (let i = 0; i < tids.length; i += TOURNAMENTS_PER_CALL) {
    const r = await attempt(() => getOdds(tids.slice(i, i + TOURNAMENTS_PER_CALL).join(","), markets.data));
    if (!r.ok) {
      status.errors.push(r.error);
      continue;
    }
    fixtures.push(...r.data.fixtures);
    status.oddsSummary.push(r.data.summary);
    if (!status.fetchedAt || r.data.fetchedAt < status.fetchedAt) status.fetchedAt = r.data.fetchedAt;
  }

  // Team names, when the odds don't include them.
  const names: FixtureNames = {};
  if (fixtures.some((f) => !f.home || !f.away)) {
    const week = `w${Math.floor(Date.now() / (7 * DAY * 1000))}`;
    const today = new Date().toISOString().slice(0, 10);
    for (const tid of tids) {
      const own = fixtures.filter((f) => f.tournamentId === undefined || f.tournamentId === tid);
      const missing = (n: FixtureNames) => own.some((f) => (!f.home || !f.away) && !n[f.id]);
      if (!missing(names)) continue;
      let r = await attempt(() => getFixtureNames(tid, week));
      if (r.ok && missing({ ...names, ...r.data })) r = await attempt(() => getFixtureNames(tid, today));
      if (r.ok) Object.assign(names, r.data);
      else status.errors.push(r.error);
    }
  }

  const ext: ExtFixture[] = withNames(fixtures, names, status.fetchedAt ?? new Date().toISOString());
  status.oddsGames = fixtures.length;
  for (const l of status.leagues) l.games = fixtures.filter((f) => f.tournamentId === l.tournamentId).length;
  status.namedGames = ext.length;
  const results = scanned.map((s) => {
    const tid = tournamentOf.get(s.sport);
    if (tid === undefined) return { events: s.events, matched: 0 };
    const own = ext.filter((f) => {
      const t = fixtures.find((x) => x.id === f.id)?.tournamentId;
      return t === undefined || t === tid;
    });
    return mergeBet365(s.events, own);
  });
  status.errors = [...new Set(status.errors)];
  return { results, status };
}
