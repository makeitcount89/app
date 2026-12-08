import { test } from "node:test";
import assert from "node:assert/strict";
import { matchEvents, mergeBet365, teamScore, type IoEvent, type IoOddsEvent } from "./bet365.ts";
import { findArbs } from "./arbs.ts";
import type { ApiEvent } from "./types.ts";

const T = "2026-12-10T09:00:00Z";

function ev(id: string, home: string, away: string, time = T, bookmakers: ApiEvent["bookmakers"] = []): ApiEvent {
  return { id, sport_key: "basketball_nba", sport_title: "NBA", commence_time: time, home_team: home, away_team: away, bookmakers };
}

test("team names match across spellings but not across teams", () => {
  assert.equal(teamScore("Los Angeles Lakers", "Los Angeles Lakers"), 100);
  assert.ok(teamScore("Manchester United", "Manchester Utd") > 0);
  assert.ok(teamScore("Brighton and Hove Albion", "Brighton") > 0);
  assert.equal(teamScore("Phoenix Suns", "Utah Jazz"), 0);
  assert.equal(teamScore("Manchester City", "Manchester United"), 1); // only "manchester"
});

test("games match on both teams and start time, preferring closer names", () => {
  const events = [ev("a", "Los Angeles Clippers", "Los Angeles Lakers"), ev("b", "Phoenix Suns", "Utah Jazz")];
  const io: IoEvent[] = [
    { id: 1, home: "Utah Jazz", away: "Phoenix Suns", date: "2026-12-10T09:05:00Z" }, // listed the other way round
    { id: 2, home: "Los Angeles Clippers", away: "Los Angeles Lakers", date: T },
    { id: 3, home: "Phoenix Suns", away: "Utah Jazz", date: "2026-12-11T09:00:00Z" }, // next day: no match
  ];
  const m = matchEvents(events, io);
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((x) => [x.event.id, x.io.id, x.swapped]), [["a", 2, false], ["b", 1, true]]);
});

test("Bet365 prices merge in and can make an arb", () => {
  const sportsbet = {
    key: "sportsbet",
    title: "SportsBet",
    markets: [
      { key: "h2h", outcomes: [{ name: "Phoenix Suns", price: 1.8 }, { name: "Utah Jazz", price: 2.0 }] },
      { key: "spreads", outcomes: [{ name: "Phoenix Suns", price: 1.9, point: -4.5 }, { name: "Utah Jazz", price: 1.9, point: 4.5 }] },
    ],
  };
  const events = [ev("b", "Phoenix Suns", "Utah Jazz", T, [sportsbet])];
  const io: IoEvent[] = [{ id: 7, home: "Utah Jazz", away: "Phoenix Suns", date: T }];
  const odds: IoOddsEvent[] = [
    {
      id: 7,
      home: "Utah Jazz",
      away: "Phoenix Suns",
      date: T,
      urls: { Bet365: "https://www.bet365.com.au/#/AC/B18/" },
      bookmakers: {
        Bet365: [
          { name: "ML", updatedAt: "2026-12-10T08:00:00Z", odds: [{ home: "1.95", away: "2.30" }] },
          { name: "Spread", odds: [{ hdp: 4.5, home: "2.05", away: "1.80" }] },
          { name: "Totals", odds: [{ hdp: 221.5, over: "1.90", under: "1.90" }] },
        ],
      },
    },
  ];
  const merged = mergeBet365(events, matchEvents(events, io), odds, "Bet365");
  const b365 = merged[0].bookmakers.find((b) => b.key === "bet365")!;
  assert.ok(b365);
  assert.equal(b365.link, "https://www.bet365.com.au/#/AC/B18/");
  const h2h = b365.markets.find((m) => m.key === "h2h")!;
  // io home (Jazz) price goes to the Jazz, even though the teams were swapped.
  assert.deepEqual(h2h.outcomes, [{ name: "Utah Jazz", price: 1.95 }, { name: "Phoenix Suns", price: 2.3 }]);
  const spread = b365.markets.find((m) => m.key === "spreads")!;
  assert.deepEqual(spread.outcomes, [
    { name: "Utah Jazz", price: 2.05, point: 4.5 },
    { name: "Phoenix Suns", price: 1.8, point: -4.5 },
  ]);
  assert.equal(b365.markets.find((m) => m.key === "totals")!.outcomes.length, 2);

  // Suns 2.30 at Bet365 + Jazz 2.00 at SportsBet: 1/2.3 + 1/2 = 93.5%.
  const arbs = findArbs(merged, "NBA", new Set());
  const h2hArb = arbs.find((a) => a.market === "h2h")!;
  assert.ok(h2hArb);
  assert.deepEqual(h2hArb.legs.map((l) => l.bookmaker).sort(), ["Bet365", "SportsBet"]);
  // Excluding Bet365 removes it again.
  assert.equal(findArbs(merged, "NBA", new Set(["bet365"])).filter((a) => a.market === "h2h").length, 0);
});

test("games without Bet365 odds are left untouched", () => {
  const events = [ev("b", "Phoenix Suns", "Utah Jazz")];
  const io: IoEvent[] = [{ id: 7, home: "Phoenix Suns", away: "Utah Jazz", date: T }];
  const merged = mergeBet365(events, matchEvents(events, io), [{ id: 7, home: "", away: "", date: T, bookmakers: {} }], "Bet365");
  assert.equal(merged[0], events[0]);
});
