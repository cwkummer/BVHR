/**
 * How the load test's bots choose where to go, and what they can know about other players. Pure, so it is unit tested.
 *
 * A bot moves one or two steps at a time. Players inside buildings are not visible to anyone (the room only
 * announces trips), so a hunting bot works out where others probably are from the trips it has heard of, as a real
 * client could: whoever finished a trip to a building is taken to be in it until a later trip says otherwise.
 */
import { type BuildingMap, neighbours, stepsBetween } from "shared/building-map";
import type { ServerMessage, Trip } from "shared/protocol";
import type { RandomSource } from "../../src/duel/random";

/** The buildings exactly `steps` steps from `from`. */
export function ring(map: BuildingMap, from: number, steps: number): number[] {
  if (steps === 1) return neighbours(map, from);
  const out: number[] = [];
  for (let id = 0; id < map.count; id++) if (stepsBetween(map, from, id) === steps) out.push(id);
  return out;
}

/** One step 80% of the time and two steps 20% of the time; a map too small for two steps gives one. */
export function stepsToMove(rng: RandomSource): 1 | 2 {
  return rng.nextInt(10) < 8 ? 1 : 2;
}

/**
 * A random building one or two steps from `from` (80% one step, 20% two). Buildings in `avoid` (where other players are
 * known to be heading) are left out while there is any other choice: first of the length drawn, then of the other
 * length, and only when every building within two steps is in `avoid` is one of them picked. Without `avoid` the
 * choice, and the random numbers it uses, are the same as they ever were.
 */
export function pickMove(map: BuildingMap, from: number, rng: RandomSource, avoid?: ReadonlySet<number>): number {
  const wanted = stepsToMove(rng);
  const choices = ring(map, from, wanted);
  const near = choices.length > 0 ? choices : [...ring(map, from, 1), ...ring(map, from, 2)];
  const free = (list: number[]) => (avoid ? list.filter((b) => !avoid.has(b)) : list);
  let pool = free(near);
  if (pool.length === 0) pool = free([...ring(map, from, 1), ...ring(map, from, 2)]);
  if (pool.length === 0) pool = near;
  return pool[rng.nextInt(pool.length)] ?? from;
}

/**
 * The building to go to in order to get closer to `target`: always two steps from `from`, of those the ones that end
 * closest to the target; a target within two steps is simply the answer. (A target more than two steps away always
 * has a building exactly two steps from `from` on the way to it, so the choice is never empty.)
 */
export function moveToward(map: BuildingMap, from: number, target: number, rng: RandomSource): number {
  const away = stepsBetween(map, from, target);
  if (away <= 2) return target;
  const choices = ring(map, from, 2);
  const best = Math.min(...choices.map((b) => stepsBetween(map, b, target)));
  const closest = choices.filter((b) => stepsBetween(map, b, target) === best);
  return closest[rng.nextInt(closest.length)];
}

/** Minutes into a match when half of the bots (chosen at random) start hunting, and when all of them do. */
export const HUNT_HALF_AFTER_MS = 5 * 60_000;
export const HUNT_ALL_AFTER_MS = 10 * 60_000;
/** Every bot hunts, whatever the time, once this many players or fewer are left in its match. */
export const HUNT_ALL_WHEN_ALIVE = 3;

/**
 * Whether a bot hunts (heads for other players to start duels) `elapsedMs` into the match: never before the five-minute
 * mark; after it only the bots that drew `inHalf`; after the ten-minute mark all of them; and at any time all of them
 * once `playersAlive` (as the bot knows it, null when it does not yet) is `HUNT_ALL_WHEN_ALIVE` or fewer. `scale`
 * shrinks both times (the load test's fast pace).
 */
export function isHunting(elapsedMs: number, inHalf: boolean, scale = 1, playersAlive: number | null = null): boolean {
  if (playersAlive !== null && playersAlive <= HUNT_ALL_WHEN_ALIVE) return true;
  if (elapsedMs >= HUNT_ALL_AFTER_MS * scale) return true;
  return inHalf && elapsedMs >= HUNT_HALF_AFTER_MS * scale;
}

/** What a match's bots have heard about everybody's trips (shared by the bots of one match). */
export class World {
  /** Each player's newest announced trip, by player id. */
  private readonly lastTrip = new Map<string, Trip>();
  private readonly out = new Set<string>(); // usernames of players killed
  readonly map: BuildingMap;

  constructor(map: BuildingMap) {
    this.map = map;
  }

  /** Takes in one message a bot received; the trips of a message heard by several bots are taken in once. */
  observe(m: ServerMessage): void {
    if (m.type === "SYNC_STATE" || m.type === "TRIPS_STARTED") this.learn(m.trips);
    else if (m.type === "SELF_UPDATE" && m.self.trip) this.learn([m.self.trip]);
    else if (m.type === "PLAYER_KILLED") this.out.add(m.loserName);
  }

  private learn(trips: Trip[]) {
    for (const t of trips) {
      const seen = this.lastTrip.get(t.playerId);
      if (!seen || t.departedAt > seen.departedAt) this.lastTrip.set(t.playerId, t);
    }
  }

  /**
   * Where each other living player probably is or is heading: the destination of their newest trip. A player
   * who has not been heard of travelling has not moved from where the match put them, which a bot cannot see.
   */
  destinations(selfId: string): { playerId: string; building: number; arrivesAt: number }[] {
    const out: { playerId: string; building: number; arrivesAt: number }[] = [];
    for (const [playerId, t] of this.lastTrip) {
      if (playerId !== selfId && !this.out.has(t.username))
        out.push({ playerId, building: t.to, arrivesAt: t.arrivesAt });
    }
    return out;
  }

  /** The buildings other players are on their way to, so a bot that wants no duel can keep out of them. */
  headedTo(selfId: string, now: number): Set<number> {
    return new Set(
      this.destinations(selfId)
        .filter((d) => d.arrivesAt > now)
        .map((d) => d.building),
    );
  }

  /**
   * The building of the nearest other player (fewest steps from `from`, ties broken at random), for a bot that wants a
   * duel: where that player is, or, for one on a trip, where it is heading, since that is where it will be. Null when
   * nobody is known to be anywhere but `from` itself.
   */
  nearestOpponent(selfId: string, from: number, rng: RandomSource): number | null {
    const found = this.destinations(selfId).filter((d) => d.building !== from);
    if (found.length === 0) return null;
    const best = Math.min(...found.map((d) => stepsBetween(this.map, from, d.building)));
    const nearest = found.filter((d) => stepsBetween(this.map, from, d.building) === best);
    return nearest[rng.nextInt(nearest.length)].building;
  }

  /**
   * When the first of the players heading for `building` arrives (epoch ms), or null if nobody is on the way there. A
   * hunter in that building waits for them instead of leaving: an arrival where somebody stands starts a duel at once,
   * so it need not wait for any others.
   */
  incomingTo(selfId: string, building: number, now: number): number | null {
    const arrivals = this.destinations(selfId)
      .filter((d) => d.building === building && d.arrivesAt > now)
      .map((d) => d.arrivesAt);
    return arrivals.length === 0 ? null : Math.min(...arrivals);
  }
}
