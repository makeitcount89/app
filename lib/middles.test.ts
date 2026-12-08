import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findMiddles } from "./middles.ts";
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
const totals = (key: string, point: number, over: number, under: number): ApiBookmaker => ({
  key,
  title: key.toUpperCase(),
  markets: [{ key: "totals", outcomes: [{ name: "Over", price: over, point }, { name: "Under", price: under, point }] }],
});
const spreads = (key: string, homePoint: number, home: number, away: number): ApiBookmaker => ({
  key,
  title: key.toUpperCase(),
  markets: [{ key: "spreads", outcomes: [{ name: "Home", price: home, point: homePoint }, { name: "Away", price: away, point: -homePoint }] }],
});

test("totals middle: Over 220.5 + Under 223.5 wins both on 221–223", () => {
  const [m, ...rest] = findMiddles([ev([totals("a", 220.5, 1.95, 1.87), totals("b", 223.5, 1.85, 1.95)])], "X");
  assert.equal(rest.length, 0);
  assert.deepEqual(m.legs.map((l) => [l.outcome, l.bookmaker]), [["Over 220.5", "A"], ["Under 223.5", "B"]]);
  assert.equal(m.window, "Total 221–223");
  assert.equal(m.hits, 3);
  // 1/1.95 + 1/1.95 = 1.0256 → lose 2.5% on a miss, win ~95% on a hit
  assert.ok(Math.abs(m.missPct - (1.95 / 2 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(m.hitPct - (1.95 - 1) * 100) < 1e-9);
  assert.equal(m.canPush, false);
});

test("no middle when the Over line is above the Under line, or the gap holds no whole number", () => {
  assert.equal(findMiddles([ev([totals("a", 223.5, 1.95, 1.87), totals("b", 220.5, 1.85, 1.95)])], "X").filter((m) => m.legs[0].bookmaker === "A").length, 0);
  assert.equal(findMiddles([ev([totals("a", 220.5, 1.95, 1.87), totals("b", 221, 1.85, 1.95)])], "X").length, 0);
});

test("misses losing more than the limit are left out", () => {
  const events = [ev([totals("a", 220.5, 1.8, 2.0), totals("b", 223.5, 2.0, 1.8)])]; // miss loses 10%
  assert.equal(findMiddles(events, "X", new Set(), 5).length, 0);
  assert.equal(findMiddles(events, "X", new Set(), 15).length, 1);
});

test("spreads middle: Home -3.5 + Away +5.5 wins both if Home wins by 4 or 5", () => {
  const ms = findMiddles([ev([spreads("a", -3.5, 1.95, 1.87), spreads("b", -5.5, 1.85, 1.95)])], "X");
  assert.equal(ms.length, 1);
  const [m] = ms;
  assert.deepEqual(m.legs.map((l) => l.outcome), ["Home -3.5", "Away +5.5"]);
  assert.equal(m.window, "Home win by 4–5");
  assert.equal(m.hits, 2);
});

test("spreads middle across zero includes the draw", () => {
  const [m] = findMiddles([ev([spreads("a", 2.5, 1.95, 1.87), spreads("b", -2.5, 1.85, 1.95)])], "X");
  assert.equal(m.window, "Away by 1–2, a draw or Home by 1–2");
  assert.equal(m.hits, 5);
});

test("whole-number lines can push", () => {
  const [m] = findMiddles([ev([totals("a", 220, 1.95, 1.87), totals("b", 223, 1.85, 1.95)])], "X");
  assert.equal(m.window, "Total 221–222");
  assert.equal(m.canPush, true);
});

test("excluded bookmakers are left out of middles", () => {
  const events = [ev([totals("a", 220.5, 1.95, 1.87), totals("b", 223.5, 1.85, 1.95)])];
  assert.equal(findMiddles(events, "X", new Set(["b"])).length, 0);
});

test("runs on a real Odds API response", () => {
  const data: ApiEvent[] = JSON.parse(readFileSync(new URL("../data/sample-nba.json", import.meta.url), "utf8"));
  for (const m of findMiddles(data, "NBA")) {
    assert.ok(m.hits >= 1 && m.missPct >= -5);
  }
});

test("with a 0% limit, only middles that break even or profit on a miss are kept", () => {
  const losing = ev([totals("a", 220.5, 1.95, 1.87), totals("b", 223.5, 1.85, 1.95)]); // −2.5% on a miss
  const winning = ev([totals("a", 220.5, 2.1, 1.75), totals("b", 223.5, 1.75, 2.05)]); // +3.7% on a miss
  assert.equal(findMiddles([losing], "X", new Set(), 0).length, 0);
  const [m] = findMiddles([winning], "X", new Set(), 0);
  assert.ok(m.missPct > 0);
});
