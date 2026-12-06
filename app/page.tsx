import { cookies } from "next/headers";
import { DEFAULT_BANKROLL, MIN_REFRESH_MINUTES, STAKE_ROUNDING, SUSPICIOUS_PROFIT_PCT } from "../config";
import { getScan, parseSelection, SPORTS_COOKIE } from "../lib/odds";
import Scanner from "./Scanner";

export default async function Page() {
  // The sports you picked last time are kept in a cookie. Reading it also
  // makes the page render per request; the odds themselves stay cached.
  const selected = parseSelection((await cookies()).get(SPORTS_COOKIE)?.value);
  const scan = await getScan(selected);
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
