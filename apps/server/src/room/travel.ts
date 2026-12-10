/**
 * The choices a room makes about the map: where each player starts and where a fleeing fighter runs to. Pure given
 * the random source, so they are unit tested with a seeded one.
 */
import { type BuildingMap, neighbours } from "shared/building-map";
import type { RandomSource } from "../duel/random";

/**
 * Where each of `players` starts: a distinct building each, chosen at random, or buildings 0, 1, 2… in order when
 * `ordered` (a test knob that lets a test know who stands where).
 */
export function startingBuildings(map: BuildingMap, players: number, rng: RandomSource, ordered: boolean): number[] {
  const all = Array.from({ length: map.count }, (_, i) => i);
  if (!ordered) {
    // Fisher–Yates: every arrangement is equally likely.
    for (let i = all.length - 1; i > 0; i--) {
      const j = rng.nextInt(i + 1);
      [all[i], all[j]] = [all[j], all[i]];
    }
  }
  return all.slice(0, players);
}

/**
 * Where each fleeing fighter runs to: a random building next to the one they fled from. When both flee, they get
 * different buildings (if the building has enough neighbours).
 */
export function fleeDestinations(map: BuildingMap, from: number, fighters: number, rng: RandomSource): number[] {
  const options = neighbours(map, from);
  const chosen: number[] = [];
  for (let i = 0; i < fighters; i++) {
    const free = options.filter((o) => !chosen.includes(o));
    const pool = free.length > 0 ? free : options;
    chosen.push(pool[rng.nextInt(pool.length)]);
  }
  return chosen;
}
