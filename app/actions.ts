"use server";

import { updateTag } from "next/cache";
import { cookies } from "next/headers";
import { MIN_REFRESH_MINUTES } from "../config";
import { getScan, ODDS_TAG, parseSelection, SPORTS_COOKIE } from "../lib/odds";

export async function refreshOdds(): Promise<{ ok: boolean; message: string }> {
  const selected = parseSelection((await cookies()).get(SPORTS_COOKIE)?.value);
  if (selected.length === 0) return { ok: false, message: "Pick at least one sport first." };

  const scan = await getScan(selected); // served from cache: costs no credits
  if (scan.sample) return { ok: false, message: "Using sample data: set ODDS_API_KEY to scan live odds." };

  const ageMin = scan.fetchedAt ? (Date.now() - Date.parse(scan.fetchedAt)) / 60000 : Infinity;
  if (ageMin < MIN_REFRESH_MINUTES) {
    const wait = Math.ceil(MIN_REFRESH_MINUTES - ageMin);
    return { ok: false, message: `Odds are under ${MIN_REFRESH_MINUTES} minutes old. Try again in ${wait} min to save credits.` };
  }
  updateTag(ODDS_TAG);
  return { ok: true, message: "Odds refreshed." };
}
