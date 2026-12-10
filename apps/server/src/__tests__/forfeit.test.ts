/**
 * The forfeit rule: players away too long are eliminated, no-shows sooner than players who dropped, and a player
 * in a duel is never forfeited mid-duel.
 */
import { describe, expect, test } from "bun:test";
import { dueForfeits, type ForfeitEntry, forfeitDeadline, nextForfeitDeadline } from "../room/forfeit";

const times = { noShowMs: 30_000, absentMs: 60_000 };
const entry = (over: Partial<ForfeitEntry> & { playerId: string }): ForfeitEntry => ({
  place: null,
  absentSince: null,
  hasConnected: true,
  ...over,
});
const never = () => false;

describe("forfeit deadlines", () => {
  test("a connected player has none", () => {
    expect(forfeitDeadline(entry({ playerId: "a" }), times)).toBeNull();
  });

  test("a no-show forfeits sooner than a player who dropped", () => {
    expect(forfeitDeadline(entry({ playerId: "a", absentSince: 1_000, hasConnected: false }), times)).toBe(31_000);
    expect(forfeitDeadline(entry({ playerId: "a", absentSince: 1_000, hasConnected: true }), times)).toBe(61_000);
  });

  test("an eliminated player has none", () => {
    expect(forfeitDeadline(entry({ playerId: "a", place: 3, absentSince: 1_000 }), times)).toBeNull();
  });
});

describe("who is due", () => {
  const entries = [
    entry({ playerId: "here" }),
    entry({ playerId: "dropped", absentSince: 0 }), // due at 60 000
    entry({ playerId: "noshow", absentSince: 0, hasConnected: false }), // due at 30 000
    entry({ playerId: "later", absentSince: 50_000 }), // due at 110 000
    entry({ playerId: "out", place: 4, absentSince: 0 }),
  ];

  test("nobody before the first deadline", () => {
    expect(dueForfeits(entries, never, 29_999, times)).toEqual([]);
  });

  test("the longest overdue comes first", () => {
    expect(dueForfeits(entries, never, 30_000, times)).toEqual(["noshow"]);
    expect(dueForfeits(entries, never, 70_000, times)).toEqual(["noshow", "dropped"]);
    expect(dueForfeits(entries, never, 200_000, times)).toEqual(["noshow", "dropped", "later"]);
  });

  test("a player in a duel is not forfeited until the duel is over", () => {
    const inDuel = (id: string) => id === "noshow";
    expect(dueForfeits(entries, inDuel, 70_000, times)).toEqual(["dropped"]);
    expect(dueForfeits(entries, never, 70_000, times)).toContain("noshow");
  });
});

describe("next deadline", () => {
  test("is the earliest one, ignoring connected, eliminated and dueling players", () => {
    const entries = [
      entry({ playerId: "here" }),
      entry({ playerId: "a", absentSince: 10_000 }),
      entry({ playerId: "b", absentSince: 0, hasConnected: false }),
      entry({ playerId: "out", place: 2, absentSince: 0 }),
    ];
    expect(nextForfeitDeadline(entries, never, times)).toBe(30_000);
    expect(nextForfeitDeadline(entries, (id) => id === "b", times)).toBe(70_000);
    expect(nextForfeitDeadline([entry({ playerId: "here" })], never, times)).toBeUndefined();
  });
});
