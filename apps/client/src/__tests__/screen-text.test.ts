/** The screens' wording and the small decisions behind it. */
import { describe, expect, test } from "bun:test";
import { connectionStatusText, matchStatusText, QUEUE_DROPPED_NOTICE, wasDroppedFromQueue } from "../screen-text";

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
