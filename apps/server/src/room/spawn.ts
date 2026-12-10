/**
 * Where a player appears when they connect: the spot they last stood on (saved on the roster as they move, so a
 * player who drops out and returns picks up where they were), or the spawn point on their first connection.
 * Pure, so it can be unit tested.
 */
import { findZoneId, MAP_HEIGHT, MAP_WIDTH } from "shared/map-zones";

export const SPAWN_X = 120;
export const SPAWN_Y = 120;

/** The position and zone for a player whose roster entry holds `x`/`y` (null before they first spawned). */
export function spawnFor(saved: { x: number | null; y: number | null }): {
  x: number;
  y: number;
  currentZoneId: string | null;
} {
  const valid =
    saved.x !== null &&
    saved.y !== null &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y) &&
    saved.x >= 0 &&
    saved.x <= MAP_WIDTH &&
    saved.y >= 0 &&
    saved.y <= MAP_HEIGHT;
  const x = valid ? saved.x! : SPAWN_X;
  const y = valid ? saved.y! : SPAWN_Y;
  return { x, y, currentZoneId: findZoneId(x, y) };
}
