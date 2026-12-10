/**
 * Movement physics shared by the room and the client's prediction: a player is never left inside a wall or
 * outside the map, wherever they start and whichever way they push.
 */
import { describe, expect, test } from "bun:test";
import { MAP_HEIGHT, MAP_WIDTH, PLAYER_RADIUS, WALLS, stepMovement } from "shared/map-zones";

/** True when a circle of the player's radius at (x, y) overlaps the wall. */
const overlaps = (x: number, y: number, w: (typeof WALLS)[number]) => {
  const cx = Math.max(w.x, Math.min(x, w.x + w.w));
  const cy = Math.max(w.y, Math.min(y, w.y + w.h));
  return Math.hypot(x - cx, y - cy) < PLAYER_RADIUS - 1e-6;
};

describe("a player whose centre is inside a wall is pushed out through the nearest face", () => {
  const w = WALLS[0];
  const cases: [string, number, number, number, number][] = [
    ["left", w.x + 5, w.y + w.h / 2, w.x - PLAYER_RADIUS, w.y + w.h / 2],
    ["right", w.x + w.w - 5, w.y + w.h / 2, w.x + w.w + PLAYER_RADIUS, w.y + w.h / 2],
    ["top", w.x + w.w / 2, w.y + 5, w.x + w.w / 2, w.y - PLAYER_RADIUS],
    ["bottom", w.x + w.w / 2, w.y + w.h - 5, w.x + w.w / 2, w.y + w.h + PLAYER_RADIUS]
  ];
  for (const [face, x, y, ex, ey] of cases) {
    test(face, () => {
      // A zero-length step leaves the start point to the collision resolution alone.
      const p = stepMovement(x, y, 0, 0, 0);
      expect(p.x).toBeCloseTo(ex, 6);
      expect(p.y).toBeCloseTo(ey, 6);
    });
  }

  test("the exact centre of a square wall resolves to some face instead of staying inside", () => {
    const p = stepMovement(w.x + w.w / 2, w.y + w.h / 2, 0, 0, 0);
    expect(overlaps(p.x, p.y, w)).toBe(false);
  });
});

describe("stepMovement", () => {
  test("a wall stops a player walking into it", () => {
    const w = WALLS[0];
    let x = w.x - 60;
    const y = w.y + w.h / 2;
    for (let i = 0; i < 120; i++) x = stepMovement(x, y, 1, 0, 1 / 30).x;
    expect(x).toBeCloseTo(w.x - PLAYER_RADIUS, 3);
  });

  test("random walks never end inside a wall or outside the map", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let n = 0; n < 3000; n++) {
      let x = rnd() * MAP_WIDTH;
      let y = rnd() * MAP_HEIGHT;
      const dx = Math.round(rnd() * 2 - 1);
      const dy = Math.round(rnd() * 2 - 1);
      const dt = rnd() * 0.5;
      ({ x, y } = stepMovement(x, y, dx, dy, dt));
      expect(x).toBeGreaterThanOrEqual(PLAYER_RADIUS);
      expect(x).toBeLessThanOrEqual(MAP_WIDTH - PLAYER_RADIUS);
      expect(y).toBeGreaterThanOrEqual(PLAYER_RADIUS);
      expect(y).toBeLessThanOrEqual(MAP_HEIGHT - PLAYER_RADIUS);
      for (const w of WALLS) expect(overlaps(x, y, w)).toBe(false);
    }
  });
});
