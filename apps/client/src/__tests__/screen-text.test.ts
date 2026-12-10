/** The screens' wording and the small decisions behind it. */
import { describe, expect, test } from "bun:test";
import { buildingMapFor } from "shared/building-map";
import {
  connectionStatusText,
  hpText,
  matchStatusText,
  placeText,
  QUEUE_DROPPED_NOTICE,
  wasDroppedFromQueue,
} from "../screen-text";

describe("matchStatusText", () => {
  test("shows who is left, and never an internal match id", () => {
    expect(matchStatusText({ playersAlive: 5, playersTotal: 8 })).toBe("In a match · 5 of 8 players left");
    expect(matchStatusText(null)).toBe("In a match");
    expect(matchStatusText(undefined)).toBe("In a match");
    expect(matchStatusText(null)).not.toMatch(/overworld|na-/);
  });
});

describe("connectionStatusText", () => {
  test("says what the player needs to know in each state", () => {
    expect(connectionStatusText(true, false)).toBe("🟢 Connected");
    expect(connectionStatusText(false, false)).toBe("🔴 Reconnecting...");
    expect(connectionStatusText(false, true)).toBe("🟡 This match is open in another tab");
    expect(connectionStatusText(true, true)).toBe("🟢 Connected");
  });
});

describe("wasDroppedFromQueue", () => {
  test("only a queued player who is asked to choose again was dropped", () => {
    expect(wasDroppedFromQueue("lobby", "choose_stats")).toBe(true);
    expect(wasDroppedFromQueue("lobby", "lobby")).toBe(false);
    expect(wasDroppedFromQueue("lobby", "match")).toBe(false);
    expect(wasDroppedFromQueue(undefined, "choose_stats")).toBe(false); // first sign-in, or after leaving on purpose
    expect(wasDroppedFromQueue("choose_stats", "choose_stats")).toBe(false);
    expect(wasDroppedFromQueue("results", "choose_stats")).toBe(false);
  });

  test("the notice explains why and what to do", () => {
    expect(QUEUE_DROPPED_NOTICE).toContain("removed from the queue");
    expect(QUEUE_DROPPED_NOTICE).toContain("rejoin");
  });
});

describe("placeText", () => {
  const map = buildingMapFor(2);
  test("names the building, or the trip and its seconds left (never negative, rounded up)", () => {
    expect(placeText({ buildingId: 4, trip: null }, map, 0)).toBe("You are in building B2");
    const trip = { to: 7, arrivesAt: 10_000 };
    expect(placeText({ buildingId: null, trip }, map, 1_500)).toBe("On the road to C2 · arrives in 9 s");
    expect(placeText({ buildingId: null, trip }, map, 9_999)).toBe("On the road to C2 · arrives in 1 s");
    expect(placeText({ buildingId: null, trip }, map, 50_000)).toBe("On the road to C2 · arrives in 0 s");
  });

  test("before the first sync, or with no building yet, it says so", () => {
    expect(placeText(null, map, 0)).toBe("Finding your building…");
    expect(placeText({ buildingId: 1, trip: null }, null, 0)).toBe("Finding your building…");
    expect(placeText({ buildingId: null, trip: null }, map, 0)).toBe("Finding your building…");
  });
});

describe("hpText", () => {
  test("shows hit points from half-points, with a half when there is one, never below 0", () => {
    expect(hpText({ hpHalf: 38, maxHpHalf: 38 })).toBe("HP 19 / 19");
    expect(hpText({ hpHalf: 19, maxHpHalf: 38 })).toBe("HP 9.5 / 19");
    expect(hpText({ hpHalf: -3, maxHpHalf: 38 })).toBe("HP 0 / 19");
    expect(hpText(null)).toBe("");
  });
});
