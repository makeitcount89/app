import { commissionFor } from "../config.ts";
import { bestFirst, bestLink, collectPrices, withOthers } from "./arbs.ts";
import type { ApiEvent, Leg, LinkKind } from "./types.ts";

/** The lay side of a back-and-lay, on an exchange such as Betfair. */
export interface LayPrice {
  exchange: string;
  exchangeKey: string;
  price: number; // lay odds
  commission: number; // on lay winnings
  liquidity?: number; // money available at this lay price, if the exchange reports it
  lastUpdate?: string;
  link?: string;
  linkKind?: LinkKind;
}

/**
 * Back an outcome at a bookmaker and lay the same outcome on an exchange.
 * With the lay stake set to back stake × backOdds / (layOdds − commission),
 * the profit is the same whether the outcome wins or loses.
 */
export interface BackLay {
  id: string;
  sport: string;
  eventId: string;
  home: string;
  away: string;
  commenceTime: string;
  outcome: string;
  back: Leg; // best bookmaker price to back, with every other bookmaker's price
  lay: LayPrice;
  profitPct: number; // guaranteed profit as % of the back stake
}

/** Lay stake for a back stake, so the result is the same either way. */
export function layStakeFor(backStake: number, backOdds: number, lay: { price: number; commission: number }): number {
  return (backStake * backOdds) / (lay.price - lay.commission);
}

/** Profit as % of the back stake. Positive means a guaranteed profit. */
export function backLayProfitPct(backOdds: number, lay: { price: number; commission: number }): number {
  return ((backOdds * (1 - lay.commission)) / (lay.price - lay.commission) - 1) * 100;
}

/** Whole-number result of a back-and-lay for a back stake (lay stake is exact, to the cent). */
export function backLayPlan(backStake: number, backOdds: number, lay: { price: number; commission: number }) {
  const layStake = Math.round(layStakeFor(backStake, backOdds, lay) * 100) / 100;
  const liability = layStake * (lay.price - 1);
  const ifWins = backStake * (backOdds - 1) - liability;
  const ifLoses = layStake * (1 - lay.commission) - backStake;
  return { backStake, layStake, liability, ifWins, ifLoses, capital: backStake + liability };
}

/** Find head to head outcomes where a bookmaker's back price beats an exchange's lay price. */
export function findBackLays(events: ApiEvent[], sportTitle: string, excludeBooks: ReadonlySet<string> = new Set()): BackLay[] {
  const found: BackLay[] = [];

  for (const ev of events) {
    // Best lay price per outcome across exchanges (the lowest lay odds is best for you).
    const lays = new Map<string, LayPrice>();
    for (const book of ev.bookmakers) {
      if (excludeBooks.has(book.key)) continue;
      const m = book.markets.find((x) => x.key === "h2h_lay");
      if (!m) continue;
      // Betfair gives no link on its lay prices, but back and lay sit on the same
      // market page, and the back (h2h) market comes with an exact link to it.
      const backMarket = book.markets.find((x) => x.key === "h2h");
      for (const o of m.outcomes) {
        if (!(o.price > 1)) continue;
        const cur = lays.get(o.name);
        if (cur && cur.price <= o.price) continue;
        lays.set(o.name, {
          exchange: book.title,
          exchangeKey: book.key,
          price: o.price,
          commission: commissionFor(book.key),
          liquidity: typeof o.bet_limit === "number" && o.bet_limit >= 0 ? o.bet_limit : undefined,
          lastUpdate: m.last_update ?? book.last_update,
          ...bestLink(o.link, m.link ?? backMarket?.link, book.link),
        });
      }
    }
    if (lays.size === 0) continue;

    const { groups } = collectPrices(ev, "h2h", excludeBooks);
    const sides = groups.get("");
    if (!sides) continue;

    for (const [name, prices] of sides) {
      const lay = lays.get(name);
      if (!lay) continue;
      // Backing on the same exchange you lay on is pointless.
      const backs = bestFirst(prices.filter((p) => p.bookmakerKey !== lay.exchangeKey));
      if (backs.length === 0) continue;
      const profitPct = backLayProfitPct(backs[0].effectivePrice, lay);
      if (profitPct <= 0) continue;
      found.push({
        id: `${ev.id}:backlay:${name}`,
        sport: sportTitle,
        eventId: ev.id,
        home: ev.home_team,
        away: ev.away_team,
        commenceTime: ev.commence_time,
        outcome: name,
        back: withOthers(backs),
        lay,
        profitPct,
      });
    }
  }

  return found.sort((a, b) => b.profitPct - a.profitPct);
}
