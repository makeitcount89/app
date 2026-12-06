export interface StakeRow {
  stake: number;
  payout: number; // stake × odds, if this outcome wins
  profit: number; // payout − total staked
}
export interface StakePlan {
  rows: StakeRow[];
  totalStake: number;
}

function roundTo(x: number, step: number): number {
  return step > 0 ? Math.round(x / step) * step : x;
}
function ceilTo(x: number, step: number): number {
  return step > 0 ? Math.ceil(x / step - 1e-9) * step : x;
}

function plan(stakes: number[], prices: number[]): StakePlan {
  const totalStake = stakes.reduce((a, b) => a + b, 0);
  return {
    totalStake,
    rows: stakes.map((stake, i) => {
      const payout = stake * prices[i];
      return { stake, payout, profit: payout - totalStake };
    }),
  };
}

/** Split the bankroll so every outcome pays the same. */
export function equalProfit(prices: number[], bankroll: number, step = 1): StakePlan {
  const implied = prices.reduce((s, p) => s + 1 / p, 0);
  const stakes = prices.map((p) => roundTo((bankroll * (1 / p)) / implied, step));
  return plan(stakes, prices);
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
  const stakes = prices.map(() => 0);
  for (const i of others) stakes[i] = roundTo((rest * (1 / prices[i])) / otherImplied, step);

  // Break-even after rounding: longshot × (odds − 1) must cover the other stakes.
  const othersTotal = others.reduce((s, i) => s + stakes[i], 0);
  stakes[longshot] = ceilTo(othersTotal / (prices[longshot] - 1), step);

  return plan(stakes, prices);
}
