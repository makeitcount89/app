import { commissionFor } from "../config.ts";
import type { ApiEvent, Arb, Leg, MarketKey } from "./types.ts";

const MARKETS: MarketKey[] = ["h2h", "spreads", "totals"];

export function effectivePrice(price: number, commission: number): number {
  return 1 + (price - 1) * (1 - commission);
}

function fmtPoint(p: number): string {
  return p > 0 ? `+${p}` : `${p}`;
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
      // groupKey -> side -> best and runner-up legs
      const groups = new Map<string, Map<string, { best: Leg; second?: Leg }>>();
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
          };

          let group = groups.get(groupKey);
          if (!group) groups.set(groupKey, (group = new Map()));
          const cur = group.get(side);
          if (!cur) group.set(side, { best: leg });
          else if (leg.effectivePrice > cur.best.effectivePrice) group.set(side, { best: leg, second: cur.best });
          else if (!cur.second || leg.effectivePrice > cur.second.effectivePrice) cur.second = leg;
        }
      }

      for (const [groupKey, group] of groups) {
        const needed = market === "h2h" ? h2hSides.size : 2;
        if (needed < 2 || group.size !== needed) continue;

        const legs = [...group.values()].map(({ best, second }): Leg =>
          second
            ? {
                ...best,
                nextBest: { bookmaker: second.bookmaker, price: second.price, effectivePrice: second.effectivePrice },
                edgePct: (best.effectivePrice / second.effectivePrice - 1) * 100,
              }
            : best,
        );
        const implied = legs.reduce((s, l) => s + 1 / l.effectivePrice, 0);
        if (implied >= 1) continue;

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
