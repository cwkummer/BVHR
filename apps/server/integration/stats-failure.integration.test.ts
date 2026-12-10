/**
 * What happens when valid duel stats cannot be read from D1: no duel starts, players are told once, and
 * play resumes by itself when the data is valid again. Also: a player without valid stats cannot join.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, upgradeStatus, waitForMatch } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

beforeAll(async () => {
  server = await startServer(
    ["alice", "bob", "cara", "dan"].map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) }))
  );
}, 120_000);

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
});

afterAll(async () => {
  await server?.stop();
});

describe("invalid stats in D1", () => {
  test("a duel does not start, each player is told once, and it starts by itself once the data is valid", async () => {
    const [a, b] = (await GameClient.joinMatch(server, ["alice", "bob"])).map(track);
    server.db.run("UPDATE users SET stamina = 9 WHERE id = 'bob'"); // not a valid stat array

    await a.walkInto("tavern");
    await b.walkInto("tavern");
    await sleep(5_500); // several 2s retry cycles

    expect(a.all("BATTLE_STARTED")).toHaveLength(0);
    expect(b.all("BATTLE_STARTED")).toHaveLength(0);
    // One notice per player, not one per retry.
    for (const client of [a, b]) {
      const notices = client.all("BATTLE_START_FAILED");
      expect(notices).toEqual([{ type: "BATTLE_START_FAILED", reason: "STATS_UNAVAILABLE", retryInMs: 2000 }]);
    }

    server.db.run("UPDATE users SET stamina = 3 WHERE id = 'bob'");
    await a.waitFor("BATTLE_STARTED", undefined, 8_000);
    await b.waitFor("BATTLE_STARTED", undefined, 8_000);
    await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    expect(a.all("BATTLE_START_FAILED")).toHaveLength(1);
  });

  test("a player whose stats are invalid cannot join, and the room refuses a ticket issued before they broke", async () => {
    // Cara and Dan are matched while their stats are valid, and Cara gets a ticket.
    const [early, dan] = await Promise.all([waitForMatch(server, "cara"), waitForMatch(server, "dan")]);
    expect(early.roomId).toBe(dan.roomId);

    server.db.run("UPDATE users SET attack = 0, defense = 0, stamina = 0 WHERE id = 'cara'");
    // The ticket is refused by the room once the stats are invalid (the room reads D1 itself).
    expect(await upgradeStatus(server, early.roomId, early.wsTicket)).toBe(404);

    // And the Worker no longer lets her join at all until stats are chosen.
    const res = await post(server, "/api/join", "cara");
    expect(res.status).toBe(403);
    expect(res.json.code).toBe("STATS_NOT_CHOSEN");

    server.db.run("UPDATE users SET attack = 5, defense = 4, stamina = 3 WHERE id = 'cara'");
    const retry = await post(server, "/api/join", "cara");
    expect(retry.json).toMatchObject({ status: "match", roomId: early.roomId });
    const cara = track(new GameClient(server, "cara"));
    await cara.connect(retry.json.roomId, retry.json.wsTicket);
    expect(cara.selfId).toBe("cara");
  });
});
