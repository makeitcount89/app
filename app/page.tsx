import { connection } from "next/server";
import { DEFAULT_BANKROLL, MIN_REFRESH_MINUTES, STAKE_ROUNDING, SUSPICIOUS_PROFIT_PCT } from "../config";
import { getScan } from "../lib/odds";
import Scanner from "./Scanner";

export default async function Page() {
  await connection(); // render per request; the odds themselves stay cached
  const scan = await getScan();
  return (
    <Scanner
      scan={scan}
      defaultBankroll={DEFAULT_BANKROLL}
      rounding={STAKE_ROUNDING}
      suspiciousPct={SUSPICIOUS_PROFIT_PCT}
      minRefreshMinutes={MIN_REFRESH_MINUTES}
    />
  );
}
