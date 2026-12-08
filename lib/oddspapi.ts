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
  parseOdds,
  pickTournament,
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

// Minimum gap between calls to the same endpoint, from OddsPapi's docs.
const GAP_MS: Record<string, number> = { fixtures: 2000 };
const lastCall = new Map<string, number>();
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

// After an error, the same call isn't repeated for a while, so a page reload
// doesn't spend another request on something that just failed. In memory only.
const ERROR_COOLDOWN_MS = 30 * 60 * 1000;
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

/** One call, spaced from the last call to the same endpoint, retried once if rate limited. */
async function call<T>(endpoint: string, params: Record<string, string>): Promise<Result<T>> {
  const id = `${endpoint}?${new URLSearchParams(params)}`;
  const recent = recentErrors.get(id);
  if (recent && Date.now() - recent.at < ERROR_COOLDOWN_MS) return { ok: false, error: recent.error };
  const r = await callNow<T>(endpoint, params);
  if (r.ok) recentErrors.delete(id);
  else recentErrors.set(id, { at: Date.now(), error: r.error });
  return r;
}

async function callNow<T>(endpoint: string, params: Record<string, string>): Promise<Result<T>> {
  const qs = new URLSearchParams({ ...params, apiKey: apiKey() });
  for (let attempt = 0; ; attempt++) {
    const wait = (lastCall.get(endpoint) ?? 0) + (GAP_MS[endpoint] ?? 1000) - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(endpoint, Date.now());
    try {
      const res = await fetch(`${BASE}/${endpoint}?${qs}`, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (res.ok) return { ok: true, data: body as T };
      const err = (body as { error?: { code?: string; retryMs?: number } })?.error;
      if (res.status === 429 && err?.code === "RATE_LIMITED" && attempt === 0) {
        await sleep(Math.min(Number(err.retryMs) || 1000, 5000));
        continue;
      }
      return { ok: false, error: describe(res.status, body) };
    } catch (e) {
      return { ok: false, error: `OddsPapi: ${e instanceof Error ? e.message : String(e)}` };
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
  async (sportIds: number[], threeWay: number[]): Promise<MarketMap> =>
    compactMarkets(must(await call<unknown>("markets", {})), new Set(sportIds), new Set(threeWay)),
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
  async (tournamentIds: string, markets: MarketMap): Promise<{ fetchedAt: string; fixtures: OddsFixture[] }> => ({
    fetchedAt: new Date().toISOString(),
    fixtures: parseOdds(must(await call<unknown>("odds-by-tournaments", { tournamentIds, bookmaker: BOOKMAKER })), markets, BOOKMAKER),
  }),
  ["oddspapi-odds"],
  { revalidate: ODDSPAPI_CACHE_MINUTES * 60, tags: [ODDSPAPI_TAG] },
);

/** Requests left this month, from the free /v4/account. Null if unknown. */
async function requestsLeft(): Promise<{ left: number | null; limit: number | null }> {
  try {
    const res = await fetch(`${BASE}/account?apiKey=${encodeURIComponent(apiKey())}`, { next: { revalidate: 300, tags: [ODDSPAPI_TAG] } });
    if (!res.ok) return { left: null, limit: null };
    const a = await res.json();
    const subs: Record<string, unknown>[] = Array.isArray(a?.subscriptions) ? a.subscriptions : [];
    const sub = subs.find((s) => s.subscription_id === a.current_subscription_id) ?? subs.find((s) => s.is_active) ?? subs[0];
    const limit = Number(sub?.request_limit), used = Number(sub?.request_count);
    if (!Number.isFinite(limit) || !Number.isFinite(used)) return { left: null, limit: null };
    return { left: Math.max(0, limit - used), limit };
  } catch {
    return { left: null, limit: null };
  }
}

export interface Bet365Status {
  enabled: boolean;
  requestsLeft: number | null;
  requestLimit: number | null;
  fetchedAt: string | null;
  errors: string[];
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
  const status: Bet365Status = { enabled: oddspapiEnabled(), requestsLeft: null, requestLimit: null, fetchedAt: null, errors: [] };
  if (!status.enabled) return { results: unchanged, status };

  const quota = await requestsLeft();
  status.requestsLeft = quota.left;
  status.requestLimit = quota.limit;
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
    if (t) tournamentOf.set(sport, t.id);
    else status.errors.push(`OddsPapi: couldn't find ${sport.title} ("${want.tournament}"). Set its tournamentId in config.ts.`);
  }
  if (!tournamentOf.size) return { results: unchanged, status };

  // Market IDs for every sport in config, so one cached copy serves any selection.
  const ids = [...new Set(SPORTS.map((s) => (s.oddspapi ? sportIdFor(sports.data, s.oddspapi.sport) : null)).filter((x): x is number => x !== null))];
  const soccer = sports.data.filter((s) => s.name.split("|").some((n) => norm(n) === "soccer")).map((s) => s.id);
  const markets = await attempt(() => getMarkets(ids.sort((a, b) => a - b), soccer.filter((id) => ids.includes(id)).sort((a, b) => a - b)));
  if (!markets.ok) return { results: unchanged, status: { ...status, errors: [...status.errors, markets.error] } };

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
