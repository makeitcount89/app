import { bestFirst, collectPrices, withOthers } from "./arbs.ts";
import type { ApiEvent, Leg } from "./types.ts";

/**
 * A middle: two bets on different lines of the same game, placed so that a
 * result landing between the lines wins both. Outside the gap, one bet wins
 * and the other loses.
 *
 * - totals: Over at a lower total with Under at a higher one.
 *   Over 220.5 + Under 223.5 both win on a total of 221, 222 or 223.
 * - spreads: home at one line with away at a line that leaves a gap.
 *   Home -3.5 + Away +5.5 both win if the home team wins by 4 or 5.
 */
export interface Middle {
  id: string;
  sport: string;
  eventId: string;
  home: string;
  away: string;
  commenceTime: string;
  market: "spreads" | "totals";
  legs: [Leg, Leg]; // totals: [Over, Under]; spreads: [home, away]
  window: string; // the results that win both bets, e.g. "Total 221–223"
  hits: number; // how many whole-number results win both bets
  missPct: number; // profit on total stake if only one bet wins (equal-return stakes), usually negative
  hitPct: number; // profit on total stake if both bets win
  canPush: boolean; // a whole-number line can land exactly and refund that bet
}

/** Whole numbers strictly between lo and hi. */
function wholeBetween(lo: number, hi: number): [number, number] | null {
  const a = Math.floor(lo) + 1;
  const b = Math.ceil(hi) - 1;
  return a <= b ? [a, b] : null;
}

const range = (a: number, b: number) => (a === b ? `${a}` : `${a}–${b}`);

/** "Rockets win by 4–5", "Suns win by 1–2, a draw, or Rockets by 1–3". */
function marginLabel(a: number, b: number, home: string, away: string): string {
  if (a > 0) return `${home} win by ${range(a, b)}`;
  if (b < 0) return `${away} win by ${range(-b, -a)}`;
  const parts: string[] = [];
  if (a < 0) parts.push(`${away} by ${range(1, -a)}`);
  parts.push("a draw");
  if (b > 0) parts.push(`${home} by ${range(1, b)}`);
  return parts.length === 1 ? "A draw" : `${parts.slice(0, -1).join(", ")} or ${parts.at(-1)}`;
}

/** Lines in whole or half points only: quarter lines (Asian handicaps) settle differently. */
const simpleLine = (p: number) => Number.isInteger(p * 2);

/**
 * Find middles whose loss, if the result misses the gap, is at most
 * maxLossPct of the total stake.
 */
export function findMiddles(
  events: ApiEvent[],
  sportTitle: string,
  excludeBooks: ReadonlySet<string> = new Set(),
  maxLossPct = 5,
): Middle[] {
  const middles: Middle[] = [];

  for (const ev of events) {
    for (const market of ["totals", "spreads"] as const) {
      const { groups } = collectPrices(ev, market, excludeBooks);

      // line -> best-first prices, for each side
      const low = new Map<number, Leg[]>(); // totals: Over; spreads: home
      const high = new Map<number, Leg[]>(); // totals: Under; spreads: away
      for (const [key, sides] of groups) {
        const line = Number(key);
        if (!simpleLine(line)) continue;
        const a = sides.get(market === "totals" ? "Over" : ev.home_team);
        const b = sides.get(market === "totals" ? "Under" : ev.away_team);
        if (a) low.set(line, bestFirst(a));
        if (b) high.set(line, bestFirst(b));
      }

      for (const [lineA, aPrices] of low) {
        for (const [lineB, bPrices] of high) {
          // totals: Over lineA wins above lineA, Under lineB wins below lineB.
          // spreads (margin = home − away): home at homeLine lineA wins when
          // margin > −lineA; away (its home line lineB) wins when margin < −lineB.
          const lo = market === "totals" ? lineA : -lineA;
          const hi = market === "totals" ? lineB : -lineB;
          const whole = wholeBetween(lo, hi);
          if (!whole) continue;

          const [a, b] = [aPrices[0], bPrices[0]];
          const implied = 1 / a.effectivePrice + 1 / b.effectivePrice;
          const missPct = (1 / implied - 1) * 100;
          if (missPct < -maxLossPct) continue;

          middles.push({
            id: `${ev.id}:middle:${market}:${lineA}:${lineB}`,
            sport: sportTitle,
            eventId: ev.id,
            home: ev.home_team,
            away: ev.away_team,
            commenceTime: ev.commence_time,
            market,
            legs: [withOthers(aPrices), withOthers(bPrices)],
            window:
              market === "totals"
                ? `Total ${range(whole[0], whole[1])}`
                : marginLabel(whole[0], whole[1], ev.home_team, ev.away_team),
            hits: whole[1] - whole[0] + 1,
            missPct,
            hitPct: (2 / implied - 1) * 100,
            canPush: Number.isInteger(lo) || Number.isInteger(hi),
          });
        }
      }
    }
  }

  return middles.sort((x, y) => y.missPct - x.missPct || y.hits - x.hits);
}
