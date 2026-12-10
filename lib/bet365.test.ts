import { test } from "node:test";
import assert from "node:assert/strict";
import { matchEvents, mergeBet365, teamScore, type ExtFixture } from "./bet365.ts";
import { compactMarkets, fixtureList, fixtureNames, parseOdds, pickTournament, withNames } from "./oddspapi-parse.ts";
import { findArbs } from "./arbs.ts";
import type { ApiEvent } from "./types.ts";

const T = "2026-12-10T09:00:00Z";

function ev(id: string, home: string, away: string, time = T, bookmakers: ApiEvent["bookmakers"] = []): ApiEvent {
  return { id, sport_key: "basketball_nba", sport_title: "NBA", commence_time: time, home_team: home, away_team: away, bookmakers };
}
const fx = (id: string, home: string, away: string, date = T, markets: ExtFixture["markets"] = []): ExtFixture => ({ id, home, away, date, markets });

test("team names match across spellings but not across teams", () => {
  assert.equal(teamScore("Los Angeles Lakers", "Los Angeles Lakers"), 100);
  assert.ok(teamScore("Manchester United", "Manchester Utd") > 0);
  assert.ok(teamScore("Brighton and Hove Albion", "Brighton") > 0);
  assert.equal(teamScore("Phoenix Suns", "Utah Jazz"), 0);
  assert.equal(teamScore("Manchester City", "Manchester United"), 1); // only "manchester"
});

test("games match on both teams and start time, preferring closer names", () => {
  const events = [ev("a", "Los Angeles Clippers", "Los Angeles Lakers"), ev("b", "Phoenix Suns", "Utah Jazz")];
  const fixtures = [
    fx("1", "Utah Jazz", "Phoenix Suns", "2026-12-10T09:05:00Z"), // listed the other way round
    fx("2", "Los Angeles Clippers", "Los Angeles Lakers"),
    fx("3", "Phoenix Suns", "Utah Jazz", "2026-12-11T09:00:00Z"), // next day: no match
  ];
  const m = matchEvents(events, fixtures);
  assert.deepEqual(m.map((x) => [x.event.id, x.fixture.id, x.swapped]), [["a", "2", false], ["b", "1", true]]);
});

// Shaped like OddsPapi's /v4/markets: basketball (11) and soccer (10).
const MARKETS = [
  { marketId: 111, marketName: "Moneyline", sportId: 11, handicap: 0, period: "fulltime", marketType: "moneyline", playerProp: false, outcomes: [{ outcomeId: 111, outcomeName: "1" }, { outcomeId: 112, outcomeName: "2" }] },
  { marketId: 113, marketName: "1X2", sportId: 11, handicap: 0, period: "fulltime", marketType: "1x2", playerProp: false, outcomes: [{ outcomeId: 113, outcomeName: "1" }, { outcomeId: 114, outcomeName: "X" }, { outcomeId: 115, outcomeName: "2" }] },
  { marketId: 116, marketName: "Over Under Full Time", sportId: 11, handicap: 221.5, period: "fulltime", marketType: "totals", playerProp: false, outcomes: [{ outcomeId: 116, outcomeName: "Over" }, { outcomeId: 117, outcomeName: "Under" }] },
  { marketId: 11356, marketName: "Spread", sportId: 11, handicap: -4.5, period: "fulltime", marketType: "spreads", playerProp: false, outcomes: [{ outcomeId: 11356, outcomeName: "1" }, { outcomeId: 11357, outcomeName: "2" }] },
  { marketId: 11999, marketName: "Over Under 1st Half", sportId: 11, handicap: 110.5, period: "1sthalf", marketType: "totals", playerProp: false, outcomes: [{ outcomeId: 11999, outcomeName: "Over" }, { outcomeId: 12000, outcomeName: "Under" }] },
  { marketId: 101, marketName: "1X2", sportId: 10, handicap: 0, period: "fulltime", marketType: "1x2", playerProp: false, outcomes: [{ outcomeId: 101, outcomeName: "1" }, { outcomeId: 102, outcomeName: "X" }, { outcomeId: 103, outcomeName: "2" }] },
  { marketId: 999, marketName: "Points", sportId: 11, handicap: 20.5, period: "fulltime", marketType: "totals", playerProp: true, outcomes: [{ outcomeId: 999, outcomeName: "Over" }, { outcomeId: 1000, outcomeName: "Under" }] },
];

test("only full-game head to head, line and total markets are kept", () => {
  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  assert.deepEqual(Object.keys(map).sort(), ["101", "111", "11356", "116"]);
  assert.equal(map["111"].key, "h2h");
  assert.deepEqual(map["101"].sides, { "101": "home", "102": "draw", "103": "away" });
  assert.deepEqual(map["11356"], { key: "spreads", handicap: -4.5, sides: { "11356": "home", "11357": "away" }, rank: 1, sport: 11, period: "fulltime" });
});

const player = (price: number) => ({ players: { "0": { active: true, price, bookmakerOutcomeId: "x" } } });
// Shaped like /v4/odds-by-tournaments, Bet365 only, no team names.
const ODDS = [
  {
    fixtureId: "id1",
    tournamentId: 132,
    startTime: T,
    participant1Id: 1,
    participant2Id: 2,
    bookmakerOdds: {
      bet365: {
        bookmakerIsActive: true,
        suspended: false,
        fixturePath: "https://www.bet365.com/#/AC/B18/C1/",
        markets: {
          "111": { marketActive: true, outcomes: { "111": player(1.95), "112": player(2.3) } },
          "11356": { marketActive: true, outcomes: { "11356": player(1.9), "11357": player(1.9) } },
          "116": { marketActive: true, outcomes: { "116": player(1.87), "117": player(1.93) } },
          "555": { marketActive: true, outcomes: { "555": player(3.0) } }, // unknown market: ignored
        },
      },
    },
  },
];

test("odds parse into home/away/over/under prices with lines", () => {
  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  const parsed = parseOdds({ events: ODDS }, map, "bet365"); // wrapped in an object: still found
  assert.equal(parsed.length, 1);
  const f = parsed[0];
  assert.equal(f.tournamentId, 132);
  assert.deepEqual(f.markets.find((m) => m.key === "h2h")!.outcomes, [{ side: "home", price: 1.95 }, { side: "away", price: 2.3 }]);
  assert.deepEqual(f.markets.find((m) => m.key === "spreads")!.outcomes, [
    { side: "home", price: 1.9, point: -4.5 },
    { side: "away", price: 1.9, point: 4.5 },
  ]);
  assert.deepEqual(f.markets.find((m) => m.key === "totals")!.outcomes.map((o) => o.point), [221.5, 221.5]);
  assert.deepEqual(parseOdds(ODDS, map, "sportsbet"), []); // other bookmaker: nothing
  assert.equal(fixtureList(ODDS[0]).length, 1); // a single fixture object
});

test("team names come from /v4/fixtures when the odds don't have them", () => {
  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  const names = fixtureNames([{ fixtureId: "id1", participant1Name: "Utah Jazz", participant2Name: "Phoenix Suns", startTime: T }]);
  const ext = withNames(parseOdds(ODDS, map, "bet365"), names, "2026-12-10T08:00:00Z");
  assert.deepEqual([ext[0].home, ext[0].away, ext[0].lastUpdate], ["Utah Jazz", "Phoenix Suns", "2026-12-10T08:00:00Z"]);
  assert.equal(withNames(parseOdds(ODDS, map, "bet365"), {}, "").length, 0); // no names: dropped
});

test("Bet365 merges into the right teams when listed the other way round, and can make an arb", () => {
  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  const ext = withNames(parseOdds(ODDS, map, "bet365"), { id1: { home: "Utah Jazz", away: "Phoenix Suns" } }, T);
  const sportsbet = {
    key: "sportsbet",
    title: "SportsBet",
    markets: [{ key: "h2h", outcomes: [{ name: "Phoenix Suns", price: 1.8 }, { name: "Utah Jazz", price: 2.0 }] }],
  };
  const { events, matched } = mergeBet365([ev("b", "Phoenix Suns", "Utah Jazz", T, [sportsbet])], ext);
  assert.equal(matched, 1);
  const b365 = events[0].bookmakers.find((b) => b.key === "bet365")!;
  assert.equal(b365.link, "https://www.bet365.com.au/#/AC/B18/C1/"); // sent to the Australian site
  // OddsPapi's home (Jazz) price goes to the Jazz.
  assert.deepEqual(b365.markets.find((m) => m.key === "h2h")!.outcomes, [{ name: "Utah Jazz", price: 1.95 }, { name: "Phoenix Suns", price: 2.3 }]);
  // Jazz -4.5 at OddsPapi = Jazz -4.5 here, whichever way round the teams are listed.
  assert.deepEqual(b365.markets.find((m) => m.key === "spreads")!.outcomes, [
    { name: "Utah Jazz", price: 1.9, point: -4.5 },
    { name: "Phoenix Suns", price: 1.9, point: 4.5 },
  ]);
  // Suns 2.30 at Bet365 + Jazz 2.00 at SportsBet: 1/2.3 + 1/2 = 93.5%.
  const arb = findArbs(events, "NBA", new Set()).find((a) => a.market === "h2h")!;
  assert.deepEqual(arb.legs.map((l) => l.bookmaker).sort(), ["Bet365", "SportsBet"]);
  assert.equal(findArbs(events, "NBA", new Set(["bet365"])).filter((a) => a.market === "h2h").length, 0);
});

test("games without Bet365 odds are left untouched", () => {
  const events = [ev("b", "Phoenix Suns", "Utah Jazz")];
  const r = mergeBet365(events, [fx("7", "Phoenix Suns", "Utah Jazz")]);
  assert.equal(r.events[0], events[0]);
  assert.equal(r.matched, 0);
});

test("leagues are picked by name and country, exact names first", () => {
  const list = [
    { id: 1, name: "NBL1 North", category: "Australia", fixtures: 50 },
    { id: 2, name: "NBL", category: "Australia", fixtures: 20 },
    { id: 3, name: "NBL", category: "New Zealand", fixtures: 30 },
    { id: 4, name: "NCAA Women", category: "USA", fixtures: 10 },
    { id: 5, name: "NCAA, Regular Season", category: "USA", fixtures: 90 },
  ];
  assert.equal(pickTournament(list, { tournament: "NBL", category: "Australia" })?.id, 2);
  assert.equal(pickTournament(list, { tournament: "NCAA", category: "USA" })?.id, 5);
  assert.equal(pickTournament(list, { tournament: "AFL", category: "Australia" }), null);
});

test("Bet365 and Betfair prices are found for each leg, best or not", async () => {
  const { WATCHED_BOOKS, watchedPrice } = await import("./arbs.ts");
  const book = (key: string, title: string, a: number, b: number) => ({
    key,
    title,
    markets: [{ key: "h2h", outcomes: [{ name: "Phoenix Suns", price: a }, { name: "Utah Jazz", price: b }] }],
  });
  const events = [ev("b", "Phoenix Suns", "Utah Jazz", T, [book("sportsbet", "SportsBet", 2.3, 1.7), book("tab", "TAB", 1.7, 2.2), book("bet365", "Bet365", 2.1, 1.8), book("betfair_ex_au", "Betfair", 2.2, 1.85)])];
  const arb = findArbs(events, "NBA", new Set()).find((a) => a.market === "h2h")!;
  const suns = arb.legs.find((l) => l.outcome === "Phoenix Suns")!;
  const [bet365, betfair] = WATCHED_BOOKS.map((b) => watchedPrice(suns, b.matches));
  assert.equal(suns.bookmaker, "SportsBet");
  assert.equal(bet365?.price, 2.1);
  assert.equal(betfair?.price, 2.2);
  const jazz = arb.legs.find((l) => l.outcome === "Utah Jazz")!;
  assert.equal(watchedPrice(jazz, WATCHED_BOOKS[1].matches)?.price, 1.85);
});

test("the odds summary says what came back", async () => {
  const { summarizeOdds } = await import("./oddspapi-parse.ts");
  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  const s = summarizeOdds(ODDS, map, "bet365");
  assert.match(s, /a list of 1; 1 games found; by league: #132 1; bookmakers in it: bet365 \(1\); bet365 on 1 games with 4 market IDs, 3 recognised/);
  assert.match(summarizeOdds({ foo: 1 }, map, "bet365"), /an object with keys foo; 0 games found; no bookmaker odds in it/);
  const noBet365 = [{ ...ODDS[0], bookmakerOdds: { pinnacle: ODDS[0].bookmakerOdds.bet365 } }];
  assert.match(summarizeOdds(noBet365, map, "bet365"), /bookmakers in it: pinnacle \(1\)$/);
});

test("full-game markets with other period labels count; with overtime, the label that includes it wins", async () => {
  const { isFullGame } = await import("./oddspapi-parse.ts");
  assert.ok(isFullGame("fulltime") && isFullGame("fulltime incl. overtime") && isFullGame("ot") && isFullGame(undefined));
  assert.ok(!isFullGame("1sthalf") && !isFullGame("regulation") && !isFullGame("2nd quarter") && !isFullGame("p1"));
  const hockey = [
    { marketId: 151, marketName: "Moneyline", sportId: 15, period: "fulltime_ot", marketType: "moneyline", outcomes: [{ outcomeId: 151, outcomeName: "1" }, { outcomeId: 152, outcomeName: "2" }] },
    { marketId: 150, marketName: "Moneyline", sportId: 15, period: "fulltime", marketType: "moneyline", outcomes: [{ outcomeId: 1501, outcomeName: "1" }, { outcomeId: 1502, outcomeName: "2" }] },
  ];
  const map = compactMarkets(hockey, new Set([15]), new Set());
  assert.equal(Object.keys(map).length, 2);
  const odds = [{ fixtureId: "h", startTime: T, bookmakerOdds: { bet365: { markets: {
    "151": { outcomes: { "151": player(2.1), "152": player(1.8) } },
    "150": { outcomes: { "1501": player(2.0), "1502": player(1.85) } },
  } } } }];
  const [f] = parseOdds(odds, map, "bet365");
  // One head to head only: ice hockey has overtime, so the one that includes it.
  assert.deepEqual(f.markets[0].outcomes, [{ side: "home", price: 2.1 }, { side: "away", price: 1.8 }]);
  // Soccer (no overtime) keeps plain full time over an extra-time label.
  const { periodRank } = await import("./oddspapi-parse.ts");
  assert.ok(periodRank("fulltime", false) < periodRank("incl. extra time", false));
  assert.ok(periodRank("fulltime incl. overtime", true) < periodRank("fulltime", true));
});

test("Bet365 links open on bet365.com.au, and bet slip links reach each price", async () => {
  const { bet365Link } = await import("./bet365.ts");
  assert.equal(bet365Link("https://www.bet365.com/#/AC/B18/C20604387/D48/E1453/F10/"), "https://www.bet365.com.au/#/AC/B18/C20604387/D48/E1453/F10/");
  assert.equal(bet365Link("http://bet365.es/dl/sportsbookredirect?bs=123-456~2.1"), "https://www.bet365.com.au/dl/sportsbookredirect?bs=123-456~2.1");
  assert.equal(bet365Link("#/AC/B18/"), "https://www.bet365.com.au/#/AC/B18/");
  assert.equal(bet365Link("/dl/sportsbookredirect?bs=1"), "https://www.bet365.com.au/dl/sportsbookredirect?bs=1");
  assert.equal(bet365Link("javascript:alert(1)"), null);
  assert.equal(bet365Link("12345678"), null); // a bare ID isn't a link
  assert.equal(bet365Link(null), null);

  const map = compactMarkets(MARKETS, new Set([10, 11]), new Set([10]));
  const withSlip = structuredClone(ODDS);
  (withSlip[0].bookmakerOdds.bet365.markets["111"].outcomes["112"].players["0"] as Record<string, unknown>).betslip =
    "https://www.bet365.com/dl/sportsbookredirect?bs=999~2.30";
  const ext = withNames(parseOdds(withSlip, map, "bet365"), { id1: { home: "Utah Jazz", away: "Phoenix Suns" } }, T);
  const sportsbet = { key: "sportsbet", title: "SportsBet", markets: [{ key: "h2h", outcomes: [{ name: "Phoenix Suns", price: 1.8 }, { name: "Utah Jazz", price: 2.0 }] }] };
  const { events } = mergeBet365([ev("b", "Phoenix Suns", "Utah Jazz", T, [sportsbet])], ext);
  const arb = findArbs(events, "NBA", new Set()).find((a) => a.market === "h2h")!;
  const suns = arb.legs.find((l) => l.bookmaker === "Bet365")!;
  assert.equal(suns.link, "https://www.bet365.com.au/dl/sportsbookredirect?bs=999~2.30");
  assert.equal(suns.linkKind, "betslip");
  assert.match(summarizeOddsFor(withSlip, map), /game link e\.g\. https:\/\/www\.bet365\.com\/#\/AC\/B18\/C1\/; bet slip e\.g\. https:\/\/www\.bet365\.com\/dl/);
});

import { summarizeOdds as summarizeOddsFor_ } from "./oddspapi-parse.ts";
function summarizeOddsFor(raw: unknown, map: ReturnType<typeof compactMarkets>) {
  return summarizeOddsFor_(raw, map, "bet365");
}

test("bookmakers that price a sport on regulation time are listed for it", async () => {
  const { regulationTimeBooks } = await import("../config.ts");
  assert.deepEqual(regulationTimeBooks("icehockey_nhl"), ["unibet", "tabtouch"]);
  assert.deepEqual(regulationTimeBooks("basketball_nba"), []);
});
