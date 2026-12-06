export interface StakeRow {
  stake: number;
  payout: number; // stake × odds, if this outcome wins
  profit: number; // payout − total staked
}
export interface StakePlan {
  rows: StakeRow[];
  totalStake: number;
  minProfit: number; // worst case across outcomes
}

function floorTo(x: number, step: number): number {
  return Math.floor(x / step + 1e-9) * step;
}
function ceilTo(x: number, step: number): number {
  return Math.ceil(x / step - 1e-9) * step;
}

function plan(stakes: number[], prices: number[]): StakePlan {
  const totalStake = stakes.reduce((a, b) => a + b, 0);
  const rows = stakes.map((stake, i) => {
    const payout = stake * prices[i];
    return { stake, payout, profit: payout - totalStake };
  });
  return { rows, totalStake, minProfit: Math.min(...rows.map((r) => r.profit)) };
}

/** Every combination of rounding each exact stake down or up to a multiple of step. */
function roundings(exact: number[], step: number): number[][] {
  let combos: number[][] = [[]];
  for (const x of exact) {
    const opts = [...new Set([floorTo(x, step), ceilTo(x, step)])].filter((v) => v > 0);
    if (opts.length === 0) opts.push(step);
    combos = combos.flatMap((c) => opts.map((v) => [...c, v]));
  }
  return combos;
}

/** Higher score wins; on a tie, the total closest to the bankroll. */
function better(a: StakePlan, b: StakePlan | null, bankroll: number, score: (p: StakePlan) => number): boolean {
  if (!b) return true;
  const sa = score(a);
  const sb = score(b);
  if (Math.abs(sa - sb) > 1e-9) return sa > sb;
  return Math.abs(a.totalStake - bankroll) < Math.abs(b.totalStake - bankroll);
}

/**
 * Split the bankroll so every outcome pays (as near as rounding allows) the
 * same. Stakes are multiples of `step` dollars, choosing the rounding that
 * gives the best guaranteed profit.
 */
export function equalProfit(prices: number[], bankroll: number, step = 1): StakePlan {
  const implied = prices.reduce((s, p) => s + 1 / p, 0);
  const exact = prices.map((p) => (bankroll * (1 / p)) / implied);
  let best: StakePlan | null = null;
  for (const stakes of roundings(exact, step)) {
    const p = plan(stakes, prices);
    if (better(p, best, bankroll, (x) => x.minProfit)) best = p;
  }
  return best!;
}

/**
 * Put just enough on the least likely outcome (highest odds) to get your
 * money back if it wins, and split the rest so the other outcomes pay the same.
 * This moves all the profit onto the more likely outcomes.
 */
export function breakEvenLongshot(prices: number[], bankroll: number, step = 1): StakePlan {
  const longshot = prices.indexOf(Math.max(...prices));
  const others = prices.map((_, i) => i).filter((i) => i !== longshot);
  const otherImplied = others.reduce((s, i) => s + 1 / prices[i], 0);

  // Exact: longshot stake = bankroll / odds; the rest goes to the others.
  const rest = bankroll - bankroll / prices[longshot];
  const exact = others.map((i) => (rest * (1 / prices[i])) / otherImplied);
  const otherMin = (x: StakePlan) => Math.min(...others.map((i) => x.rows[i].profit));

  let best: StakePlan | null = null;
  for (const combo of roundings(exact, step)) {
    const stakes = prices.map(() => 0);
    others.forEach((i, k) => (stakes[i] = combo[k]));
    // Break even after rounding: longshot × (odds − 1) must cover the other stakes.
    const othersTotal = combo.reduce((a, b) => a + b, 0);
    stakes[longshot] = ceilTo(othersTotal / (prices[longshot] - 1), step);
    const p = plan(stakes, prices);
    if (better(p, best, bankroll, otherMin)) best = p;
  }
  return best!;
}
