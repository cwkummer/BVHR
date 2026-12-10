/**
 * A match that nobody finishes ends when its time limit runs out: the survivors share first place.
 * Uses the shortest limit (one minute), so it is slow; it has its own server.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  server = await startServer(
    ["p1", "p2", "p3"].map((id) => ({ id, username: id.toUpperCase() })),
    {
      vars: { MATCH_MAX_MINUTES: "1" },
    },
  );
}, 120_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

describe("the time limit", () => {
  test("when time runs out the survivors share first place and the match is recorded as finished", async () => {
    const joined = await GameClient.joinMatch(server, ["p1", "p2", "p3"]);
    clients.push(...joined);
    const room = joined[0].roomId;
    const started = Date.now();

    const over = await joined[0].waitFor("GAME_OVER", undefined, 90_000);
    expect(Date.now() - started).toBeGreaterThan(50_000);
    expect(over.results).toMatchObject({ matchId: room, winnerId: null, endedBy: "time_limit" });
    expect(over.results.placements.map((p) => p.place)).toEqual([1, 1, 1]);
    for (const c of joined.slice(1)) expect((await c.waitFor("GAME_OVER")).results).toEqual(over.results);

    await waitUntil(
      () =>
        (server.db.query("SELECT status FROM matches WHERE id = ?").get(room) as { status: string }).status ===
        "FINISHED",
      10_000,
      "the match to be recorded",
    );
    expect((await post(server, "/api/join", "p1")).json).toEqual({ status: "results", results: over.results });
  }, 120_000);
});
