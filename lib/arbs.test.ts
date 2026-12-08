import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chooseLeg, findArbs, legOptions } from "./arbs.ts";
import { breakEvenLongshot, equalProfit } from "./stakes.ts";
import type { ApiEvent } from "./types.ts";

const ev = (bookmakers: ApiEvent["bookmakers"]): ApiEvent => ({
  id: "e1",
  sport_key: "x",
  sport_title: "X",
  commence_time: "2030-01-01T00:00:00Z",
  home_team: "Home",
  away_team: "Away",
  bookmakers,
});

test("h2h arb across two bookmakers", () => {
  const arbs = findArbs(
    [
      ev([
        { key: "a", title: "A", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 2.1 }, { name: "Away", price: 1.8 }] }] },
        { key: "b", title: "B", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.9 }, { name: "Away", price: 2.05 }] }] },
      ]),
    ],
    "X",
  );
  assert.equal(arbs.length, 1);
  const [a] = arbs;
  assert.deepEqual(a.legs.map((l) => [l.outcome, l.bookmaker, l.price]), [["Home", "A", 2.1], ["Away", "B", 2.05]]);
  assert.ok(Math.abs(a.marketPct - (100 / 2.1 + 100 / 2.05)) < 1e-9);
  assert.ok(a.profitPct > 0);
});

test("edge over the next best bookmaker", () => {
  const book = (key: string, home: number, away: number) => ({
    key,
    title: key.toUpperCase(),
    markets: [{ key: "h2h", outcomes: [{ name: "Home", price: home }, { name: "Away", price: away }] }],
  });
  const [a] = findArbs([ev([book("a", 2.3, 1.7), book("b", 2.0, 1.8), book("c", 1.95, 1.85)])], "X");
  const home = a.legs.find((l) => l.outcome === "Home")!;
  const away = a.legs.find((l) => l.outcome === "Away")!;
  assert.equal(home.bookmaker, "A");
  assert.equal(home.nextBest?.bookmaker, "B");
  assert.ok(Math.abs(home.edgePct! - 15) < 1e-9); // 2.3 / 2.0
  assert.equal(away.bookmaker, "C");
  assert.equal(away.nextBest?.price, 1.8);
  assert.deepEqual(home.others?.map((o) => [o.bookmaker, o.price]), [["B", 2.0], ["C", 1.95]]);
  assert.deepEqual(away.others?.map((o) => o.bookmaker), ["B", "A"]);

  // Only one bookmaker prices the outcome: no edge.
  const [solo] = findArbs([ev([book("a", 2.3, 1.7), { key: "b", title: "B", markets: [{ key: "h2h", outcomes: [{ name: "Away", price: 1.9 }] }] }])], "X");
  assert.equal(solo.legs.find((l) => l.outcome === "Home")!.edgePct, undefined);
});

test("excluded bookmakers are left out", () => {
  const events = [
    ev([
      { key: "a", title: "A", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 2.1 }, { name: "Away", price: 1.8 }] }] },
      { key: "b", title: "B", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.9 }, { name: "Away", price: 2.05 }] }] },
    ]),
  ];
  assert.equal(findArbs(events, "X").length, 1);
  assert.equal(findArbs(events, "X", new Set(["b"])).length, 0);
});

test("bookmaker links: bet slip, then market, then game; web links only", () => {
  const events = [
    ev([
      {
        key: "a",
        title: "A",
        link: "https://a.example/event/1",
        markets: [{ key: "h2h", link: "https://a.example/market/1", outcomes: [{ name: "Home", price: 2.1, link: "https://a.example/slip?sel=9" }, { name: "Away", price: 1.8 }] }],
      },
      {
        key: "b",
        title: "B",
        link: "javascript:alert(1)",
        markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.9, link: null }, { name: "Away", price: 2.05 }] }],
      },
    ]),
  ];
  const [a] = findArbs(events, "X");
  const home = a.legs.find((l) => l.outcome === "Home")!;
  const away = a.legs.find((l) => l.outcome === "Away")!;
  assert.deepEqual([home.link, home.linkKind], ["https://a.example/slip?sel=9", "betslip"]);
  assert.equal(away.link, undefined); // B's only link isn't a web link
  assert.deepEqual([away.others?.[0].link, away.others?.[0].linkKind], ["https://a.example/market/1", "market"]);
});

test("no arb when market % is 100 or more", () => {
  const arbs = findArbs(
    [ev([{ key: "a", title: "A", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.9 }, { name: "Away", price: 1.9 }] }] }])],
    "X",
  );
  assert.equal(arbs.length, 0);
});

test("soccer h2h needs the draw too", () => {
  const arbs = findArbs(
    [
      ev([
        { key: "a", title: "A", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 3 }, { name: "Away", price: 3 }, { name: "Draw", price: 3.4 }] }] },
        { key: "b", title: "B", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 3.2 }, { name: "Away", price: 3.1 }] }] },
      ]),
    ],
    "X",
  );
  // 1/3.2 + 1/3.1 + 1/3.4 = 0.9293 → arb, with the draw from A
  assert.equal(arbs.length, 1);
  assert.equal(arbs[0].legs.length, 3);
});

test("spreads pair home -X with away +X, totals pair over/under at the same point", () => {
  const arbs = findArbs(
    [
      ev([
        {
          key: "a",
          title: "A",
          markets: [
            { key: "spreads", outcomes: [{ name: "Home", price: 2.1, point: -3.5 }, { name: "Away", price: 1.7, point: 3.5 }] },
            { key: "totals", outcomes: [{ name: "Over", price: 2.1, point: 200.5 }, { name: "Under", price: 1.7, point: 200.5 }] },
          ],
        },
        {
          key: "b",
          title: "B",
          markets: [
            // Away +4.5 must NOT pair with Home -3.5
            { key: "spreads", outcomes: [{ name: "Home", price: 1.5, point: -4.5 }, { name: "Away", price: 2.5, point: 4.5 }] },
            { key: "totals", outcomes: [{ name: "Over", price: 1.7, point: 200.5 }, { name: "Under", price: 2.05, point: 200.5 }] },
          ],
        },
      ]),
    ],
    "X",
  );
  assert.deepEqual(arbs.map((a) => a.marketLabel), ["Total 200.5"]);
});

test("exchange commission reduces the odds", () => {
  const book = (key: string, home: number, away: number) => ({
    key,
    title: key,
    markets: [{ key: "h2h", outcomes: [{ name: "Home", price: home }, { name: "Away", price: away }] }],
  });
  // 1/2.05 + 1/2.0 = 0.9878: an arb at listed odds, but Betfair 2.05 pays 1.9975 after 5%.
  assert.equal(findArbs([ev([book("betfair_ex_au", 2.05, 1.5), book("x", 1.5, 2.0)])], "X").length, 0);
  assert.equal(findArbs([ev([book("sportsbet", 2.05, 1.5), book("x", 1.5, 2.0)])], "X").length, 1);
});

test("equal profit stakes", () => {
  const p = equalProfit([2.1, 2.05], 200);
  assert.deepEqual(p.rows.map((r) => r.stake), [99, 101]);
  assert.equal(p.totalStake, 200);
  for (const r of p.rows) assert.ok(r.profit > 0);
});

test("break-even on the longshot", () => {
  const prices = [1.5, 3.4];
  const p = breakEvenLongshot(prices, 200);
  const [fav, long] = p.rows;
  assert.ok(long.profit >= 0 && long.profit < 3.4, "longshot roughly breaks even");
  assert.ok(fav.profit > equalProfit(prices, 200).rows[0].profit, "favourite pays more than the equal split");
  assert.ok(Math.abs(p.totalStake - 200) <= 2);

  const three = breakEvenLongshot([3.2, 3.1, 3.4], 200);
  assert.ok(three.rows[2].profit >= 0);
  assert.ok(Math.abs(three.rows[0].profit - three.rows[1].profit) < 4);
});

test("rounding to $5 and $10 picks the most profitable rounding", () => {
  const prices = [2.1, 2.05];
  for (const step of [5, 10]) {
    const p = equalProfit(prices, 200, step);
    for (const r of p.rows) assert.equal(r.stake % step, 0);
    assert.ok(p.minProfit > 0, `profitable at $${step}`);
    const b = breakEvenLongshot(prices, 200, step);
    for (const r of b.rows) assert.equal(r.stake % step, 0);
    assert.ok(b.rows[0].profit >= 0 && b.rows[1].profit >= 0);
  }
  // A thin 0.5% arb can't stay profitable with $10 stakes on $50: minProfit says so.
  assert.ok(equalProfit([2.02, 1.99], 50, 10).minProfit < 0);
  // Three outcomes
  const three = equalProfit([3.2, 3.1, 3.4], 200, 5);
  for (const r of three.rows) assert.equal(r.stake % 5, 0);
  assert.ok(three.minProfit > 0);
});

test("parses a real Odds API response", () => {
  const data: ApiEvent[] = JSON.parse(readFileSync(new URL("../data/sample-nba.json", import.meta.url), "utf8"));
  const arbs = findArbs(data, "NBA");
  for (const a of arbs) assert.ok(a.marketPct < 100);
});

test("choosing another bookmaker's price for a leg", () => {
  const book = (key: string, home: number, away: number) => ({
    key,
    title: key.toUpperCase(),
    markets: [{ key: "h2h", outcomes: [{ name: "Home", price: home }, { name: "Away", price: away }] }],
  });
  const [a] = findArbs([ev([book("a", 2.3, 1.7), book("b", 2.0, 1.8), book("c", 1.95, 1.85)])], "X");
  const home = a.legs.find((l) => l.outcome === "Home")!;
  assert.deepEqual(legOptions(home).map((o) => o.bookmaker), ["A", "B", "C"]);
  const b = chooseLeg(home, 1);
  assert.deepEqual([b.bookmaker, b.price], ["B", 2.0]);
  assert.equal(chooseLeg(home, 0), home);
  // Options always come from the original leg, so you can switch back to the best price.
  assert.deepEqual(chooseLeg(home, 2).bookmaker, "C");
  assert.equal(chooseLeg(home, 9), home); // out of range: keep the best
});
