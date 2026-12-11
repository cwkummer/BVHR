import { describe, expect, test } from "bun:test";
import type { RosterRow } from "../db/do-schema";
import { RosterCache } from "../room/roster-cache";

const row = (playerId: string, over: Partial<RosterRow> = {}): RosterRow =>
  ({ playerId, buildingId: 0, ...over }) as RosterRow;

describe("RosterCache", () => {
  test("holds the rows it was given, patched like the database, and is not complete until the whole roster is filled in", () => {
    const cache = new RosterCache();
    expect(cache.all()).toBeNull();
    cache.set(row("a"));
    expect(cache.all()).toBeNull(); // one row read is not the whole roster
    cache.fill([row("a", { buildingId: 3 }), row("b")]);
    expect(cache.all()?.map((r) => r.playerId)).toEqual(["a", "b"]);
    expect(cache.get("a")?.buildingId).toBe(3); // the filled-in row replaced the one read earlier
    cache.patch("b", { buildingId: 7 });
    expect(cache.all()?.find((r) => r.playerId === "b")?.buildingId).toBe(7);
    cache.set(row("c")); // a row read later is part of it too
    expect(cache.all()).toHaveLength(3);
  });

  test("clearing forgets the rows and that the roster was complete", () => {
    const cache = new RosterCache();
    cache.fill([row("a")]);
    cache.clear();
    expect(cache.get("a")).toBeUndefined();
    expect(cache.all()).toBeNull();
  });
});
