/**
 * How the room announces trips against a real Worker: they are held back and go out together, one message to each
 * player, while the traveller's own update is not delayed. This server announces after 0.6 s (production: 1 s) so the
 * tests can tell a batch from separate messages.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { buildingMapOfSize } from "shared/building-map";
import { GameClient, sleep } from "./support/client";
import { startServer, type TestServer } from "./support/server";

const ANNOUNCE_MS = 600;
const USERS = Array.from({ length: 8 }, (_, n) => `ann${n + 1}`);
let server: TestServer;
let clients: GameClient[] = [];

beforeAll(async () => {
  server = await startServer(
    USERS.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })),
    { vars: { MATCH_TRIP_ANNOUNCE_MS: String(ANNOUNCE_MS), MATCH_TRAVEL_STEP_MS: "3000" } },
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

/** Two buildings nobody starts in (players start in buildings 0, 1, 2 …), so a trip there starts no duel. */
const emptyBuildings = (c: GameClient) => {
  const count = buildingMapOfSize(c.all("SYNC_STATE")[0].match.buildingCount).count;
  return [count - 1, count - 2];
};

describe("trip announcements", () => {
  test("trips that start within the delay go out together, in one message to every player, after the delay", async () => {
    const [a, b, c] = (await GameClient.joinMatch(server, ["ann1", "ann2", "ann3"])).map((x) => (clients.push(x), x));
    const [far1, far2] = emptyBuildings(a);

    const mark = c.mark();
    const sent = Date.now();
    a.send({ type: "TRAVEL", to: far1 });
    b.send({ type: "TRAVEL", to: far2 });
    const batch = await c.waitFor("TRIPS_STARTED", undefined, 5_000, mark);
    // One message holds both trips, and it was held back for about the delay.
    expect(batch.trips.map((t) => t.playerId).sort()).toEqual([a.userId, b.userId].sort());
    expect(Date.now() - sent).toBeGreaterThanOrEqual(ANNOUNCE_MS - 150);
    expect(c.all("TRIPS_STARTED", mark)).toHaveLength(1);
    // The travellers are in the batch too, and each was told about their own trip at once, ahead of it.
    for (const traveller of [a, b]) {
      const types = traveller.messages.map((m) => (m.type === "SELF_UPDATE" && m.self.trip ? "own" : m.type));
      expect(types.indexOf("own")).toBeGreaterThan(-1);
      expect(types.indexOf("own")).toBeLessThan(types.lastIndexOf("TRIPS_STARTED"));
      expect(traveller.tripAnnouncements().map((t) => t.playerId)).toContain(traveller.userId);
    }
  }, 60_000);

  test("a trip that starts after a batch went out is announced in the next one", async () => {
    const [a, b, c] = (await GameClient.joinMatch(server, ["ann4", "ann5", "ann6"])).map((x) => (clients.push(x), x));
    const [far1, far2] = emptyBuildings(a);
    const mark = c.mark();
    a.send({ type: "TRAVEL", to: far1 });
    await c.waitFor("TRIPS_STARTED", undefined, 5_000, mark);
    b.send({ type: "TRAVEL", to: far2 });
    await c.waitFor("TRIPS_STARTED", (m) => m.trips.some((t) => t.playerId === b.userId), 5_000, mark);
    const messages = c.all("TRIPS_STARTED", mark);
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.trips.map((t) => t.playerId))).toEqual([[a.userId], [b.userId]]);
  }, 60_000);

  test("a player who connects between a trip starting and its announcement still hears of it once", async () => {
    const [a, b] = (await GameClient.joinMatch(server, ["ann7", "ann8"])).map((x) => (clients.push(x), x));
    const [far1] = emptyBuildings(a);
    b.send({ type: "TRAVEL", to: far1 });
    await sleep(100); // the trip has started; its announcement is still pending
    const mark = a.mark();
    await a.close();
    await a.reconnect();
    await a.waitFor("TRIPS_STARTED", undefined, 5_000, mark).catch(() => undefined);
    await sleep(ANNOUNCE_MS + 300);
    const heard = [...a.all("SYNC_STATE", mark)[0].trips, ...a.tripAnnouncements(mark)].filter(
      (t) => t.playerId === b.userId,
    );
    // The same trip, whether it came in the sync or in the batch.
    expect(new Set(heard.map((t) => t.arrivesAt)).size).toBe(1);
  }, 60_000);
});
