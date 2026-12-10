/**
 * The forfeit rule against a real Worker and room: a player who never connects, or who drops and stays away, is
 * eliminated, so the match ends instead of waiting for them; a player who comes back in time is not, and returns
 * to the spot where they dropped. The test
 * server shortens the limits to 4 s (no-show) and 6 s (dropped).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, waitForMatch } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  server = await startServer(
    ["f1", "f2", "f3", "f4", "f5", "f6", "f8", "f9"].map((id) => ({ id, username: id.toUpperCase() })),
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

  test("a player who drops and returns reappears where they stood, not at the spawn point", async () => {
    const [a, b] = await GameClient.joinMatch(server, ["f8", "f9"]);
    clients.push(a, b);
    await a.walkInto("tavern");
    const [x, y] = [a.x, a.y];
    expect(a.zone).toBe("tavern");
    expect(Math.hypot(x - 120, y - 120)).toBeGreaterThan(50); // really somewhere else than the spawn point

    await a.close();
    await sleep(1_500);
    await a.reconnect();
    expect(Math.hypot(a.x - x, a.y - y)).toBeLessThan(1);
    expect(a.zone).toBe("tavern");
  }, 60_000);
});
