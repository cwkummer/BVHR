/**
 * Who fights whom inside a building, and where players start and flee to.
 */
import { describe, expect, test } from "bun:test";
import { buildingMapFor, buildingMapOfSize, neighbours, stepsBetween } from "shared/building-map";
import { seededRandom } from "../duel/random";
import { type Occupant, pairWaitingPlayers } from "../room/pairing";
import { fleeDestinations, spreadBuildings, startingBuildings } from "../room/travel";

const occ = (id: string, buildingId: number, arrivedAt: number, over: Partial<Occupant> = {}): Occupant => ({
  id,
  buildingId,
  arrivedAt,
  departedAt: 0,
  inDuel: false,
  ...over,
});

const ids = (pairs: ReturnType<typeof pairWaitingPlayers>) => pairs.map((p) => [p.buildingId, p.first.id, p.second.id]);

describe("pairing in a building", () => {
  test("a lone player waits", () => {
    expect(pairWaitingPlayers([occ("a", 1, 0)])).toEqual([]);
    expect(pairWaitingPlayers([])).toEqual([]);
  });

  test("two waiting players fight, the earlier arrival first", () => {
    expect(ids(pairWaitingPlayers([occ("b", 1, 20), occ("a", 1, 10)]))).toEqual([[1, "a", "b"]]);
  });

  test("players in different buildings never fight each other", () => {
    expect(pairWaitingPlayers([occ("a", 1, 0), occ("b", 2, 0)])).toEqual([]);
  });

  test("players already in a duel are not paired again", () => {
    expect(pairWaitingPlayers([occ("a", 1, 0, { inDuel: true }), occ("b", 1, 5)])).toEqual([]);
  });

  test("a winner fights the next player still waiting", () => {
    // A and B fought; A won (free again), C has been waiting: A fights C, not B's empty slot.
    expect(ids(pairWaitingPlayers([occ("a", 1, 0), occ("c", 1, 30)]))).toEqual([[1, "a", "c"]]);
  });

  test("several duels in one building run side by side, in order of arrival", () => {
    const pairs = pairWaitingPlayers([
      occ("d", 1, 40),
      occ("a", 1, 10),
      occ("c", 1, 30),
      occ("b", 1, 20),
      occ("e", 1, 50),
    ]);
    expect(ids(pairs)).toEqual([
      [1, "a", "b"],
      [1, "c", "d"],
    ]); // e is left over and waits
  });

  test("arrival time decides who is paired, not the id", () => {
    // "a" arrived last, so the two earlier arrivals fight and "a" keeps waiting.
    expect(ids(pairWaitingPlayers([occ("a", 1, 30), occ("c", 1, 20), occ("b", 1, 10)]))).toEqual([[1, "b", "c"]]);
  });

  test("a tie in arrival time is broken by departure time, then by id", () => {
    expect(ids(pairWaitingPlayers([occ("z", 1, 5, { departedAt: 1 }), occ("y", 1, 5, { departedAt: 2 })]))).toEqual([
      [1, "z", "y"],
    ]);
    expect(ids(pairWaitingPlayers([occ("b", 1, 5), occ("a", 1, 5)]))).toEqual([[1, "a", "b"]]);
    expect(pairWaitingPlayers([occ("c", 1, 5), occ("a", 1, 5), occ("b", 1, 5)])[0].second.id).toBe("b");
  });

  test("buildings are handled in a fixed order", () => {
    const pairs = pairWaitingPlayers([occ("c", 9, 0), occ("d", 9, 1), occ("a", 2, 0), occ("b", 2, 1)]);
    expect(pairs.map((p) => p.buildingId)).toEqual([2, 9]);
  });
});

describe("starting buildings", () => {
  const map = buildingMapFor(20);

  test("every player gets a different building", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const starts = startingBuildings(map, 20, seededRandom(seed), false);
      expect(starts).toHaveLength(20);
      expect(new Set(starts).size).toBe(20);
      for (const b of starts) expect(b).toBeGreaterThanOrEqual(0);
      for (const b of starts) expect(b).toBeLessThan(map.count);
    }
  });

  test("the starts are the same spots whatever the seed, with the players on them in a seed's order", () => {
    const spots = (seed: number) => [...startingBuildings(map, 20, seededRandom(seed), false)].sort((a, b) => a - b);
    expect(spots(3)).toEqual(spots(4));
    expect(startingBuildings(map, 20, seededRandom(3), false)).toEqual(
      startingBuildings(map, 20, seededRandom(3), false),
    );
    expect(startingBuildings(map, 20, seededRandom(3), false)).not.toEqual(
      startingBuildings(map, 20, seededRandom(4), false),
    );
  });

  test("20 players on the 80-building map stand in four rows of five, two cells apart", () => {
    const rows = [1, 3, 5, 7];
    const cols = [0, 2, 4, 6, 8];
    const expected = rows.flatMap((r) => cols.map((c) => r * map.cols + c));
    expect(spreadBuildings(map, 20)).toEqual(expected);
  });

  test("every building is within two steps of a start, and no two starts are next to each other", () => {
    const starts = spreadBuildings(map, 20);
    for (let b = 0; b < map.count; b++)
      expect(Math.min(...starts.map((s) => stepsBetween(map, s, b)))).toBeLessThanOrEqual(2);
    for (const a of starts)
      for (const b of starts) if (a !== b) expect(stepsBetween(map, a, b)).toBeGreaterThanOrEqual(2);
  });

  test("any number of players on any map size gets distinct buildings on the map", () => {
    for (let perPlayer = 1; perPlayer <= 8; perPlayer++) {
      for (let players = 2; players <= 20; players++) {
        const m = buildingMapOfSize(players * perPlayer);
        const starts = spreadBuildings(m, players);
        expect(starts).toHaveLength(players);
        expect(new Set(starts).size).toBe(players);
        for (const b of starts) {
          expect(b).toBeGreaterThanOrEqual(0);
          expect(b).toBeLessThan(m.count);
        }
      }
    }
  });

  test("two players start far apart", () => {
    const small = buildingMapFor(2); // 8 buildings in a 3 by 3 grid
    const [a, b] = spreadBuildings(small, 2);
    expect(stepsBetween(small, a, b)).toBeGreaterThanOrEqual(2);
  });

  test("each player gets each spot about equally often over many matches", () => {
    const hits = new Array(map.count).fill(0);
    for (let seed = 1; seed <= 2000; seed++) hits[startingBuildings(map, 20, seededRandom(seed), false)[0]]++;
    const used = spreadBuildings(map, 20);
    for (const spot of used) expect(Math.abs(hits[spot] - 100)).toBeLessThan(45);
    expect(hits.reduce((n, h) => n + h, 0)).toBe(2000);
  });

  test("the ordered test layout puts players in buildings 0, 1, 2…", () => {
    expect(startingBuildings(map, 5, seededRandom(1), true)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("where a fleeing fighter runs", () => {
  const map = buildingMapFor(2);

  test("to a building next to the one they fled from", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const [to] = fleeDestinations(map, 4, 1, seededRandom(seed));
      expect(neighbours(map, 4)).toContain(to);
    }
  });

  test("two fleeing fighters get different buildings", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const [a, b] = fleeDestinations(map, 0, 2, seededRandom(seed));
      expect(a).not.toBe(b);
    }
  });

  test("every neighbour is chosen sometimes", () => {
    const seen = new Set<number>();
    for (let seed = 1; seed <= 200; seed++) seen.add(fleeDestinations(map, 0, 1, seededRandom(seed))[0]);
    expect([...seen].sort()).toEqual(neighbours(map, 0));
  });

  test("with fewer neighbours than fighters the building is reused rather than failing", () => {
    const tiny = { count: 2, cols: 2, rows: 1 };
    expect(fleeDestinations(tiny, 0, 2, seededRandom(1))).toEqual([1, 1]);
  });

  test("nobody fleeing needs no destination", () => {
    expect(fleeDestinations(map, 0, 0, seededRandom(1))).toEqual([]);
  });
});
