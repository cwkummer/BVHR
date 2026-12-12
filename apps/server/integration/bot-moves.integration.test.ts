/** The load test's bot moves and what bots can know of others (pure: no server needed). */
import { describe, expect, test } from "bun:test";
import { buildingMapOfSize, stepsBetween } from "shared/building-map";
import type { Trip } from "shared/protocol";
import { seededRandom } from "../src/duel/random";
import {
  HUNT_ALL_AFTER_MS,
  HUNT_HALF_AFTER_MS,
  isHunting,
  moveToward,
  pickMove,
  ring,
  stepsToMove,
  World,
} from "./support/bot-moves";

const map = buildingMapOfSize(80);

describe("bot moves", () => {
  test("a move is one step 80% of the time and two steps 20% of the time", () => {
    const rng = seededRandom(5);
    const counts = { 1: 0, 2: 0 };
    for (let i = 0; i < 10_000; i++) counts[stepsToMove(rng)]++;
    expect(counts[1]).toBeGreaterThan(7_700);
    expect(counts[1]).toBeLessThan(8_300);
    for (let i = 0; i < 2_000; i++) {
      const from = i % map.count;
      const steps = stepsBetween(map, from, pickMove(map, from, rng));
      expect([1, 2]).toContain(steps);
    }
  });

  test("a ring holds the buildings exactly that many steps away", () => {
    expect(ring(map, 0, 2).every((b) => stepsBetween(map, 0, b) === 2)).toBe(true);
    expect(ring(map, 40, 1)).toHaveLength(8);
    expect(ring(map, 40, 2)).toHaveLength(16);
  });

  test("a map of one or two buildings still gives a move", () => {
    expect(pickMove(buildingMapOfSize(2), 0, seededRandom(1))).toBe(1);
  });

  test("moving toward a target goes straight there within two steps, and otherwise always two steps closer", () => {
    const rng = seededRandom(9);
    expect(moveToward(map, 0, 11, rng)).toBe(11); // two steps away: go straight there
    for (let i = 0; i < 500; i++) {
      const from = rng.nextInt(map.count);
      const target = rng.nextInt(map.count);
      const to = moveToward(map, from, target, rng);
      const before = stepsBetween(map, from, target);
      if (before > 0 && before <= 2) expect(to).toBe(target);
      if (before > 2) {
        expect(stepsBetween(map, from, to)).toBe(2);
        expect(stepsBetween(map, to, target)).toBeLessThan(before);
      }
    }
  });
});

const trip = (playerId: string, to: number, departedAt: number): Trip => ({
  playerId,
  username: `n-${playerId}`,
  from: 0,
  to,
  departedAt,
  arrivesAt: departedAt + 5_000,
});

describe("what bots know of other players", () => {
  test("the newest trip of each player is where they are heading; the dead and the bot itself are left out", () => {
    const world = new World(map);
    world.observe({ type: "TRIPS_STARTED", trips: [trip("a", 3, 100), trip("b", 40, 100), trip("me", 7, 100)] });
    world.observe({ type: "TRIPS_STARTED", trips: [trip("a", 5, 200), trip("a", 4, 150)] }); // out of order
    world.observe({ type: "PLAYER_KILLED", winnerName: "n-a", loserName: "n-b" });
    expect(world.destinations("me").map((d) => [d.playerId, d.building])).toEqual([["a", 5]]);
  });

  test("the nearest other player's building is chosen, and nobody known gives null", () => {
    const rng = seededRandom(3);
    const world = new World(map);
    expect(world.nearestOpponent("me", 0, rng)).toBeNull();
    world.observe({ type: "TRIPS_STARTED", trips: [trip("a", 30, 1), trip("b", 12, 1), trip("c", 0, 1)] });
    expect(world.nearestOpponent("me", 0, rng)).toBe(12); // c is in the bot's own building: nothing to go to
  });

  test("a player on a trip is met where it is heading", () => {
    const rng = seededRandom(3);
    const world = new World(map);
    world.observe({ type: "TRIPS_STARTED", trips: [trip("a", 1, 1_000), trip("b", 30, 6_000)] }); // a arrives at 6,000; b at 11,000
    expect(world.nearestOpponent("me", 0, rng)).toBe(1); // the nearer destination, whether or not its player has arrived
  });

  test("a hunter waits for the first player heading for its building to arrive, not for the rest", () => {
    const world = new World(map);
    world.observe({ type: "TRIPS_STARTED", trips: [trip("a", 7, 1_000), trip("b", 7, 3_000), trip("c", 9, 1_000)] }); // arrive at 6,000, 8,000 and 6,000
    expect(world.incomingTo("me", 7, 5_000)).toBe(6_000); // a is first; b's later arrival does not matter
    expect(world.incomingTo("me", 7, 7_000)).toBe(8_000); // a has arrived (a duel began); b is still on the way
    expect(world.incomingTo("me", 7, 8_000)).toBeNull(); // everybody has arrived
    expect(world.incomingTo("me", 5, 5_000)).toBeNull(); // nobody is heading there
    expect(world.incomingTo("a", 7, 5_000)).toBe(8_000); // a bot ignores itself
  });
});

describe("when bots hunt", () => {
  test("nobody hunts before five minutes, half of the bots hunt from then, and all of them from ten minutes", () => {
    expect(isHunting(HUNT_HALF_AFTER_MS - 1, true)).toBe(false);
    expect(isHunting(HUNT_HALF_AFTER_MS, true)).toBe(true);
    expect(isHunting(HUNT_HALF_AFTER_MS, false)).toBe(false);
    expect(isHunting(HUNT_ALL_AFTER_MS - 1, false)).toBe(false);
    expect(isHunting(HUNT_ALL_AFTER_MS, false)).toBe(true);
  });

  test("a scale shrinks both times (the fast pace)", () => {
    expect(isHunting(5_999, true, 0.02)).toBe(false); // 300 s x 0.02 = 6 s
    expect(isHunting(6_000, true, 0.02)).toBe(true);
    expect(isHunting(6_000, false, 0.02)).toBe(false);
    expect(isHunting(12_000, false, 0.02)).toBe(true); // 600 s x 0.02 = 12 s
  });
});
