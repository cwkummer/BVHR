/**
 * Where a player appears when they connect: where they last stood, or the spawn point.
 */
import { describe, expect, test } from "bun:test";
import { BUILDINGS, MAP_HEIGHT, MAP_WIDTH } from "shared/map-zones";
import { SPAWN_X, SPAWN_Y, spawnFor } from "../room/spawn";

describe("spawnFor", () => {
  test("a player with no saved position starts at the spawn point", () => {
    expect(spawnFor({ x: null, y: null })).toMatchObject({ x: SPAWN_X, y: SPAWN_Y });
    expect(spawnFor({ x: 50, y: null })).toMatchObject({ x: SPAWN_X, y: SPAWN_Y });
  });

  test("a returning player appears at the saved position, in the zone it is in", () => {
    const tavern = BUILDINGS.find((b) => b.id === "tavern")!;
    const inside = spawnFor({ x: tavern.x + 10, y: tavern.y + 10 });
    expect(inside).toEqual({ x: tavern.x + 10, y: tavern.y + 10, currentZoneId: "tavern" });
    expect(spawnFor({ x: 700, y: 900 })).toEqual({ x: 700, y: 900, currentZoneId: null });
  });

  test("a saved position outside the map or not a number falls back to the spawn point", () => {
    for (const bad of [
      { x: -1, y: 5 },
      { x: 5, y: MAP_HEIGHT + 1 },
      { x: MAP_WIDTH + 1, y: 5 },
      { x: NaN, y: 5 },
    ]) {
      expect(spawnFor(bad)).toMatchObject({ x: SPAWN_X, y: SPAWN_Y });
    }
  });
});
