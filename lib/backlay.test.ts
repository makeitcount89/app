import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backLayPlan, backLayProfitPct, findBackLays } from "./backlay.ts";
import { commissionFor } from "../config.ts";
import type { ApiBookmaker, ApiEvent } from "./types.ts";

const ev = (bookmakers: ApiBookmaker[]): ApiEvent => ({
  id: "e1",
  sport_key: "x",
  sport_title: "X",
  commence_time: "2030-01-01T00:00:00Z",
  home_team: "Home",
  away_team: "Away",
  bookmakers,
});
const book = (key: string, home: number, away: number): ApiBookmaker => ({
  key,
  title: key.toUpperCase(),
  markets: [{ key: "h2h", outcomes: [{ name: "Home", price: home }, { name: "Away", price: away }] }],
});
const betfair = (layHome: number, layAway: number, limits?: [number, number]): ApiBookmaker => ({
  key: "betfair_ex_au",
  title: "Betfair",
  markets: [
    { key: "h2h", outcomes: [{ name: "Home", price: layHome - 0.02 }, { name: "Away", price: layAway - 0.1 }] },
    {
      key: "h2h_lay",
      outcomes: [
        { name: "Home", price: layHome, bet_limit: limits?.[0] },
        { name: "Away", price: layAway, bet_limit: limits?.[1] },
      ],
    },
  ],
});

test("worked example: back 2.20, lay 2.04 at 5% commission", () => {
  const lay = { price: 2.04, commission: 0.05 };
  // 2.2 × 0.95 / (2.04 − 0.05) − 1 = 5.03%
  assert.ok(Math.abs(backLayProfitPct(2.2, lay) - (2.2 * 0.95 / 1.99 - 1) * 100) < 1e-9);
  const p = backLayPlan(100, 2.2, lay);
  assert.equal(p.layStake, 110.55); // 100 × 2.2 / 1.99
  assert.ok(Math.abs(p.ifWins - p.ifLoses) < 0.02, "same profit either way");
  assert.ok(p.ifWins > 4.9 && p.ifWins < 5.1);
  assert.ok(Math.abs(p.liability - 110.55 * 1.04) < 1e-9);
});

test("Betfair commission is 6%: back 3.60 vs lay 2.76 on $30 makes +$7.60 either way", () => {
  const lay = { price: 2.76, commission: commissionFor("betfair_ex_au") };
  assert.equal(lay.commission, 0.06);
  const p = backLayPlan(30, 3.6, lay);
  assert.equal(p.layStake, 40); // 30 × 3.6 / (2.76 − 0.06)
  assert.ok(Math.abs(p.ifWins - 7.6) < 0.01 && Math.abs(p.ifLoses - 7.6) < 0.01);
});

test("finds a bookmaker back price above the Betfair lay price", () => {
  const found = findBackLays([ev([book("tab", 2.2, 1.7), book("neds", 2.0, 1.75), betfair(2.04, 1.95, [312, 80])])], "X");
  assert.equal(found.length, 1);
  const [b] = found;
  assert.equal(b.outcome, "Home");
  assert.equal(b.back.bookmaker, "TAB");
  assert.equal(b.back.nextBest?.bookmaker, "NEDS");
  assert.equal(b.lay.exchange, "Betfair");
  assert.equal(b.lay.price, 2.04);
  assert.equal(b.lay.liquidity, 312);
});

test("no back-and-lay once commission eats the gap", () => {
  // 2.05 × 0.94 / (2.04 − 0.06) = 0.9732: back price above lay, but a loss after 6% commission
  assert.equal(findBackLays([ev([book("tab", 2.05, 1.7), betfair(2.04, 1.95)])], "X").length, 0);
});

test("liquidity is missing when the exchange doesn't report it", () => {
  const [b] = findBackLays([ev([book("tab", 2.2, 1.7), betfair(2.04, 1.95)])], "X");
  assert.equal(b.lay.liquidity, undefined);
});

test("Betfair's own back price isn't used against its lay price, and excluding Betfair removes the scan", () => {
  const events = [ev([betfair(2.04, 1.95), book("tab", 1.9, 1.7)])];
  assert.equal(findBackLays(events, "X").length, 0);
  assert.equal(findBackLays([ev([book("tab", 2.2, 1.7), betfair(2.04, 1.95)])], "X", new Set(["betfair_ex_au"])).length, 0);
});

test("lay prices link to the exchange market page from the back market's link", () => {
  const bf = betfair(2.04, 1.95);
  bf.link = null;
  bf.markets[0].link = "https://www.betfair.com.au/exchange/plus/basketball/market/1.266546770";
  bf.markets[1].link = null; // Betfair sends no link on h2h_lay
  const [b] = findBackLays([ev([book("tab", 2.2, 1.7), bf])], "X");
  assert.equal(b.lay.link, "https://www.betfair.com.au/exchange/plus/basketball/market/1.266546770");
  assert.equal(b.lay.linkKind, "market");
});

test("runs on a real Odds API response", () => {
  const data: ApiEvent[] = JSON.parse(readFileSync(new URL("../data/sample-nba.json", import.meta.url), "utf8"));
  for (const b of findBackLays(data, "NBA")) assert.ok(b.profitPct > 0);
});

test("real response with links and bet limits: Betfair lay prices get the market link and liquidity", () => {
  const data: ApiEvent[] = JSON.parse(readFileSync(new URL("../data/sample-nba-links.json", import.meta.url), "utf8"));
  // Force a back-and-lay: a bookmaker paying 10% over Betfair's lay price on the first outcome.
  const e = data[0];
  const bf = e.bookmakers.find((b) => b.key === "betfair_ex_au")!;
  const lay = bf.markets.find((m) => m.key === "h2h_lay")!.outcomes[0];
  const other = e.bookmakers.find((b) => b.key !== "betfair_ex_au")!;
  other.markets.find((m) => m.key === "h2h")!.outcomes.find((o) => o.name === lay.name)!.price = lay.price * 1.1;
  const [b] = findBackLays([e], "NBA");
  assert.ok(b.lay.link?.startsWith("https://www.betfair.com.au/exchange/plus/"));
  assert.equal(b.lay.liquidity, lay.bet_limit);
});
