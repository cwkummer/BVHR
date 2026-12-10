/**
 * Buildings and trips against a real Worker, with players starting in random buildings as in a real game: where
 * players start, how long a trip takes, what is public (trips) and what is hidden (everything inside a building),
 * and fights against a player who is not connected. Every test uses its own users.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { buildingMapOfSize, neighbours, stepsBetween } from "shared/building-map";
import type { ServerMessage } from "shared/protocol";
import { GameClient, sleep, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

/** A step takes a second here, so a trip lasts long enough for a test to look at it mid-way. */
const STEP_MS = 1_000;

const USERS = [
  ...Array.from({ length: 12 }, (_, n) => `s${n + 1}`),
  ...["t1", "t2", "t3", "t4", "l1", "l2", "l3", "d1", "d2", "g1", "g2", "g3"],
];
let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);
const joinTogether = async (ids: string[]) => (await GameClient.joinMatch(server, ids)).map(track);
const nameOf = (id: string) => id[0].toUpperCase() + id.slice(1);

beforeAll(async () => {
  server = await startServer(
    USERS.map((id) => ({ id, username: nameOf(id) })),
    { vars: { MATCH_ORDERED_START: "0", MATCH_TRAVEL_STEP_MS: String(STEP_MS) } },
  );
}, 120_000);
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(200);
});
afterAll(async () => {
  await server?.stop();
});

/** The map of the client's match. */
const mapOf = (c: GameClient) => buildingMapOfSize(c.all("SYNC_STATE")[0].match.buildingCount);

describe("where players start", () => {
  test("each player starts in a building of their own, picked at random from four per player", async () => {
    const seen: number[] = [];
    for (let n = 0; n < 4; n++) {
      const three = await joinTogether([`s${n * 3 + 1}`, `s${n * 3 + 2}`, `s${n * 3 + 3}`]);
      const map = mapOf(three[0]);
      expect(map.count).toBe(12); // 3 players, 4 buildings each
      const starts = three.map((c) => c.building!);
      expect(new Set(starts).size).toBe(3);
      for (const b of starts) expect(b >= 0 && b < map.count).toBe(true);
      seen.push(...starts);
      await Promise.all(three.map((c) => c.close()));
    }
    // Twelve random starts out of 12 buildings are not always the first three buildings in order.
    expect(seen.some((b) => b >= 3)).toBe(true);
  }, 90_000);
});

describe("trips", () => {
  test("a trip takes the same time for everyone to see, five seconds (here 0.3) for every step", async () => {
    const pair = await joinTogether(["t1", "t2"]);
    const map = mapOf(pair[0]);
    const farthest = (from: number) =>
      [...Array(map.count).keys()].reduce((best, id) =>
        stepsBetween(map, from, id) > stepsBetween(map, from, best) ? id : best,
      );
    // Players start in random buildings, and one who starts in the middle of the map is within a step of
    // everything: the one with the longer trip ahead travels.
    const [a, b] = [...pair].sort(
      (x, y) =>
        stepsBetween(map, y.building!, farthest(y.building!)) - stepsBetween(map, x.building!, farthest(x.building!)),
    );
    const from = a.building!;
    const far = farthest(from);
    const steps = stepsBetween(map, from, far);
    expect(steps).toBeGreaterThanOrEqual(2);

    const left = Date.now();
    a.send({ type: "TRAVEL", to: far });
    const announced = await b.waitFor("TRIP_STARTED");
    expect(announced.trip).toMatchObject({ playerId: a.userId, from, to: far });
    expect(announced.trip.arrivesAt - announced.trip.departedAt).toBe(steps * STEP_MS);
    // While on the road the player is in no building.
    const own = await a.waitFor("SELF_UPDATE", (m) => m.self.trip !== null);
    expect(own.self).toMatchObject({ buildingId: null, trip: announced.trip });
    expect(a.all("TRIP_STARTED")[0].trip).toEqual(announced.trip); // the traveller hears of it too

    await waitUntil(() => a.building === far, 15_000, "the traveller to arrive");
    expect(Date.now() - left).toBeGreaterThanOrEqual(steps * STEP_MS - 50);
    expect(a.self).toMatchObject({ buildingId: far, trip: null });
  }, 60_000);

  test("a diagonal move to a neighbouring building is one step", async () => {
    const [a] = await joinTogether(["t3", "t4"]);
    const map = mapOf(a);
    const from = a.building!;
    const cell = (id: number) => ({ col: id % map.cols, row: Math.floor(id / map.cols) });
    const diagonal = neighbours(map, from).find(
      (n) => cell(n).col !== cell(from).col && cell(n).row !== cell(from).row,
    )!;
    const mark = a.mark();
    a.send({ type: "TRAVEL", to: diagonal });
    const trip = (await a.waitFor("TRIP_STARTED", undefined, 5_000, mark)).trip;
    expect(trip.arrivesAt - trip.departedAt).toBe(STEP_MS);
  }, 30_000);
});

describe("what is hidden", () => {
  /** Message types a player who is not in a duel can receive. */
  const BYSTANDER_TYPES = new Set<ServerMessage["type"]>([
    "SYNC_STATE",
    "TRIP_STARTED",
    "SELF_UPDATE",
    "PLAYER_KILLED",
    "MATCH_UPDATE",
    "GAME_OVER",
  ]);

  test("a bystander learns nothing about the building of a player who has not travelled, nor about a fight", async () => {
    const [a, b, c] = await joinTogether(["l1", "l2", "l3"]);
    const home = a.building!;
    // B travels to A's building. B's trip is public (name, route, times); A, who has not moved, is not mentioned.
    await b.travelTo(home);
    await a.waitFor("BATTLE_STARTED");
    const trips = c.all("TRIP_STARTED");
    expect(trips.map((m) => m.trip.playerId)).toEqual(["l2"]);
    const seen = JSON.stringify(c.messages);
    expect(seen).not.toContain("l1");
    expect(seen).not.toContain("L1");
    // The only building C was told about for itself is its own.
    for (const m of c.all("SELF_UPDATE")) expect(m.self.buildingId).toBe(c.building);
    expect(c.all("SYNC_STATE")[0].self.buildingId).toBe(c.building);
    for (const t of ["BATTLE_STARTED", "ROUND_RESOLVED", "BATTLE_ENDED"] as const) expect(c.all(t)).toHaveLength(0);

    // At the end a kill is announced by name only.
    await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    const kill = await c.waitFor("PLAYER_KILLED");
    expect(Object.keys(kill).sort()).toEqual(["loserName", "type", "winnerName"]);
    for (const m of c.messages) expect(BYSTANDER_TYPES.has(m.type)).toBe(true);
  }, 60_000);

  test("a player who reconnects is told the trips under way and nothing else about where anyone is", async () => {
    const [a, b, c] = await joinTogether(["g1", "g2", "g3"]);
    const map = mapOf(a);
    const from = b.building!;
    const far = [...Array(map.count).keys()].reduce((best, id) =>
      stepsBetween(map, from, id) > stepsBetween(map, from, best) ? id : best,
    );
    b.send({ type: "TRAVEL", to: far });
    await c.waitFor("TRIP_STARTED");

    await c.close();
    const mark = c.mark();
    await c.reconnect();
    const sync = c.all("SYNC_STATE", mark)[0];
    expect(sync.trips.map((t) => t.playerId)).toEqual(["g2"]); // the one traveller, not the two who stayed put
    expect(sync.trips[0]).toMatchObject({ from, to: far });
    expect(JSON.stringify(sync)).not.toContain("g1");

    // Once the traveller has arrived they disappear again.
    await waitUntil(() => b.building === far, 15_000, "the traveller to arrive");
    await c.close();
    const mark2 = c.mark();
    await c.reconnect();
    expect(c.all("SYNC_STATE", mark2)[0].trips).toEqual([]);
    expect(a.isOpen).toBe(true);
  }, 60_000);
});

describe("fighting a player who is not connected", () => {
  test("a player who dropped can be found and fought, and plays every round with the default Attack", async () => {
    const [a, b] = await joinTogether(["d1", "d2"]);
    const hiding = b.building!;
    await b.close();
    await sleep(300);

    await a.travelTo(hiding);
    const started = await a.waitFor("BATTLE_STARTED");
    expect(started.battle).toMatchObject({ buildingId: hiding, round: 1 });
    expect(started.battle.fighters.map((f) => f.id).sort()).toEqual(["d1", "d2"]);
    const end = await a.waitFor("BATTLE_ENDED", undefined, 40_000);
    expect(end.outcome).toBe("defeat");
    expect(a.all("ROUND_RESOLVED").every((m) => m.round.actions.d2 === "ATTACK")).toBe(true);
    expect(a.all("ROUND_RESOLVED").length).toBeGreaterThanOrEqual(2);
  }, 90_000);
});
