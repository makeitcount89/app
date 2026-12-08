import { commissionFor } from "../config.ts";
import type { ApiEvent, Arb, Leg, LinkKind, MarketKey, OtherPrice } from "./types.ts";

const MARKETS: MarketKey[] = ["h2h", "spreads", "totals"];

/** Only plain web links from the API are used. */
function safeUrl(u: string | null | undefined): string | undefined {
  if (!u) return undefined;
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The most specific link available: bet slip, then market, then game. */
export function bestLink(
  outcome: string | null | undefined,
  market: string | null | undefined,
  event: string | null | undefined,
): { link?: string; linkKind?: LinkKind } {
  const o = safeUrl(outcome);
  if (o) return { link: o, linkKind: "betslip" };
  const m = safeUrl(market);
  if (m) return { link: m, linkKind: "market" };
  const e = safeUrl(event);
  if (e) return { link: e, linkKind: "event" };
  return {};
}

export function effectivePrice(price: number, commission: number): number {
  return 1 + (price - 1) * (1 - commission);
}

function fmtPoint(p: number): string {
  return p > 0 ? `+${p}` : `${p}`;
}

/**
 * Every bookmaker's price for each outcome of one market, grouped by line:
 * groupKey -> side -> prices. groupKey is "" for h2h, the home team's line for
 * spreads, and the total for totals.
 */
export function collectPrices(ev: ApiEvent, market: MarketKey, excludeBooks: ReadonlySet<string>) {
  const groups = new Map<string, Map<string, Leg[]>>();
  const h2hSides = new Set<string>();

  for (const book of ev.bookmakers) {
    if (excludeBooks.has(book.key)) continue;
    const m = book.markets.find((x) => x.key === market);
    if (!m) continue;
    const commission = commissionFor(book.key);

    for (const o of m.outcomes) {
      if (!(o.price > 1)) continue;
      let groupKey = "";
      let side = o.name;
      let label = o.name;

      if (market === "h2h") {
        h2hSides.add(o.name);
      } else if (market === "spreads") {
        if (o.point === undefined) continue;
        if (o.name !== ev.home_team && o.name !== ev.away_team) continue;
        const homeLine = o.name === ev.home_team ? o.point : -o.point;
        groupKey = String(homeLine);
        label = `${o.name} ${fmtPoint(o.point)}`;
      } else {
        if (o.point === undefined) continue;
        if (o.name !== "Over" && o.name !== "Under") continue;
        groupKey = String(o.point);
        label = `${o.name} ${o.point}`;
      }

      const leg: Leg = {
        outcome: label,
        bookmaker: book.title,
        bookmakerKey: book.key,
        price: o.price,
        effectivePrice: effectivePrice(o.price, commission),
        lastUpdate: m.last_update ?? book.last_update,
        ...bestLink(o.link, m.link, book.link),
      };

      let group = groups.get(groupKey);
      if (!group) groups.set(groupKey, (group = new Map()));
      const list = group.get(side);
      if (list) list.push(leg);
      else group.set(side, [leg]);
    }
  }
  return { groups, h2hSides };
}

/** Prices sorted best first; ties keep the bookmakers' original order. */
export function bestFirst(list: Leg[]): Leg[] {
  return [...list].sort((a, b) => b.effectivePrice - a.effectivePrice);
}

/** The best price, with every other bookmaker's price and how far the best is above the next. */
export function withOthers([best, ...rest]: Leg[]): Leg {
  if (rest.length === 0) return best;
  const others = rest.map((o) => ({
    bookmaker: o.bookmaker,
    bookmakerKey: o.bookmakerKey,
    price: o.price,
    effectivePrice: o.effectivePrice,
    lastUpdate: o.lastUpdate,
    link: o.link,
    linkKind: o.linkKind,
  }));
  return {
    ...best,
    nextBest: others[0],
    edgePct: (best.effectivePrice / others[0].effectivePrice - 1) * 100,
    others,
  };
}

/**
 * Find every market where backing each outcome at its best price across
 * bookmakers costs less than it pays out (market % under 100).
 *
 * - h2h: all outcomes (home/away, plus draw in soccer).
 * - spreads: home at line X paired with away at line -X.
 * - totals: over and under at the same total.
 */
export function findArbs(events: ApiEvent[], sportTitle: string, excludeBooks: ReadonlySet<string> = new Set()): Arb[] {
  const arbs: Arb[] = [];

  for (const ev of events) {
    for (const market of MARKETS) {
      const { groups, h2hSides } = collectPrices(ev, market, excludeBooks);

      for (const [groupKey, group] of groups) {
        const needed = market === "h2h" ? h2hSides.size : 2;
        if (needed < 2 || group.size !== needed) continue;

        const sides = [...group.values()].map(bestFirst);
        const implied = sides.reduce((s, list) => s + 1 / list[0].effectivePrice, 0);
        if (implied >= 1) continue;

        const legs = sides.map(withOthers);

        let marketLabel = "Head to head";
        if (market === "spreads") marketLabel = `Line: ${ev.home_team} ${fmtPoint(Number(groupKey))}`;
        if (market === "totals") marketLabel = `Total ${groupKey}`;

        arbs.push({
          id: `${ev.id}:${market}:${groupKey}`,
          sport: sportTitle,
          eventId: ev.id,
          home: ev.home_team,
          away: ev.away_team,
          commenceTime: ev.commence_time,
          market,
          marketLabel,
          legs,
          marketPct: implied * 100,
          profitPct: (1 / implied - 1) * 100,
        });
      }
    }
  }

  return arbs.sort((a, b) => b.profitPct - a.profitPct);
}

/** Every bookmaker's price for a leg's outcome: the best first, then the others. */
export function legOptions(leg: Leg): OtherPrice[] {
  const best: OtherPrice = {
    bookmaker: leg.bookmaker,
    bookmakerKey: leg.bookmakerKey,
    price: leg.price,
    effectivePrice: leg.effectivePrice,
    lastUpdate: leg.lastUpdate,
    link: leg.link,
    linkKind: leg.linkKind,
  };
  return [best, ...(leg.others ?? [])];
}

/**
 * The leg with another bookmaker's price swapped in (0 = the best price).
 * Always pass the original leg: its list of other prices is what the index refers to.
 */
export function chooseLeg(leg: Leg, index: number): Leg {
  if (index <= 0) return leg;
  const o = legOptions(leg)[index];
  if (!o) return leg;
  return {
    ...leg,
    bookmaker: o.bookmaker,
    bookmakerKey: o.bookmakerKey ?? "",
    price: o.price,
    effectivePrice: o.effectivePrice,
    lastUpdate: o.lastUpdate,
    link: o.link,
    linkKind: o.linkKind,
  };
}

/** Bookmakers whose price is always shown for each bet, even when it isn't the best. */
export const WATCHED_BOOKS = [
  { label: "Bet365", matches: (key: string) => key === "bet365" },
  { label: "Betfair", matches: (key: string) => key.startsWith("betfair_ex") },
];

/** A watched bookmaker's price for a leg's outcome, or null if it doesn't offer it. */
export function watchedPrice(leg: Leg, matches: (key: string) => boolean): OtherPrice | null {
  return legOptions(leg).find((o) => o.bookmakerKey && matches(o.bookmakerKey)) ?? null;
}
