/**
 * The forfeit rule against a real Worker and room: a player who never connects, or who drops and stays away, is
 * eliminated, so the match ends instead of waiting for them; a player who comes back in time is not, and is still
 * in the building they were in. A connection that goes silent is treated as dropped. The test
 * server shortens the limits to 4 s (no-show) and 6 s (dropped).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, waitForMatch } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  server = await startServer(
    ["f1", "f2", "f3", "f4", "f5", "f6", "f8", "f9", "f10", "f11"].map((id) => ({ id, username: id.toUpperCase() })),
    { vars: { MATCH_NO_SHOW_SECONDS: "4", MATCH_ABSENT_SECONDS: "6", MATCH_MAX_PLAYERS: "2" } },
  );
}, 120_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

describe("forfeiting", () => {
  test("a player who never connects forfeits and the other player wins", async () => {
    const [match1] = await Promise.all([waitForMatch(server, "f1"), waitForMatch(server, "f2")]);
    const present = new GameClient(server, "f1");
    clients.push(present);
    await present.connect(match1.roomId, match1.wsTicket); // f2 is assigned to the match but never shows up

    const over = await present.waitFor("GAME_OVER", undefined, 20_000);
    expect(over.results).toMatchObject({ winnerId: "f1", endedBy: "last_standing" });
    expect(over.results.placements.map((p) => [p.playerId, p.place])).toEqual([
      ["f1", 1],
      ["f2", 2],
    ]);
  }, 60_000);

  test("a player who drops and stays away forfeits", async () => {
    const [a, b] = await GameClient.joinMatch(server, ["f3", "f4"]);
    clients.push(a, b);
    await b.close();

    const over = await a.waitFor("GAME_OVER", undefined, 25_000);
    expect(over.results).toMatchObject({ winnerId: "f3", endedBy: "last_standing" });
    expect(over.results.placements.find((p) => p.playerId === "f4")?.place).toBe(2);
  }, 60_000);

  test("a player who comes back in time keeps playing", async () => {
    const [a, b] = await GameClient.joinMatch(server, ["f5", "f6"]);
    clients.push(a, b);
    await b.close();
    await sleep(2_000);
    await b.reconnect(); // well within the 6 s allowed

    // Wait past where the forfeit would have fallen: nobody is eliminated.
    await sleep(9_000);
    expect(a.all("GAME_OVER")).toHaveLength(0);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.isOpen).toBe(true);
    expect((await post(server, "/api/join", "f6")).json.status).toBe("match");
  }, 60_000);

  test("a player who drops and returns is still in the building they were in", async () => {
    const [a, b] = await GameClient.joinMatch(server, ["f8", "f9"]);
    clients.push(a, b);
    const elsewhere = [0, 1, 2, 3, 4, 5, 6, 7].find((n) => n !== a.building && n !== b.building)!;
    await a.travelTo(elsewhere);
    expect(a.building).toBe(elsewhere);

    await a.close();
    await sleep(1_500);
    await a.reconnect();
    expect(a.building).toBe(elsewhere);
    expect(a.self?.trip).toBeNull();
  }, 60_000);

  test("a connection that goes silent is dropped after about 15 seconds, and its player then forfeits like any other who left", async () => {
    const [a, b] = await GameClient.joinMatch(server, ["f10", "f11"]);
    clients.push(a, b);
    a.stopPinging();
    const over = await b.waitFor("GAME_OVER", undefined, 45_000);
    expect(over.results).toMatchObject({ winnerId: "f11", endedBy: "last_standing" });
    // The player who kept pinging was untouched until the match ended.
    expect(b.all("ELIMINATED")).toHaveLength(0);
  }, 60_000);
});
