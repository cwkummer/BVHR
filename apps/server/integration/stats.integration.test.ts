/**
 * The one-time stat choice: which arrays are accepted, that it can be made only once, and that joining a
 * game needs it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { post } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;

const NEW_PLAYERS = ["p1", "p2", "p3", "p4", "p5"];

beforeAll(async () => {
  server = await startServer(
    NEW_PLAYERS.map((id) => ({ id, username: id, attack: 0, defense: 0, stamina: 0 }))
  );
}, 120_000);

afterAll(async () => {
  await server?.stop();
});

const stored = (id: string) =>
  server.db.query("SELECT attack, defense, stamina FROM users WHERE id = ?").get(id) as {
    attack: number; defense: number; stamina: number;
  };

describe("choosing stats", () => {
  test("a new player has not chosen, cannot join, and the profile says so", async () => {
    const me = await fetch(server.baseUrl + "/api/me", { headers: { Authorization: `Bearer ${await server.token("p1")}` } });
    const { profile } = (await me.json()) as { profile: { statsChosen: boolean; attack: number } };
    expect(profile).toMatchObject({ statsChosen: false, attack: 0 });

    for (const [path, body] of [["/api/join", {}], ["/api/ws-ticket", { roomId: "na-overworld-1" }]] as const) {
      const res = await post(server, path, "p1", body);
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: "Choose your stats before joining a game", code: "STATS_NOT_CHOSEN" });
    }
  });

  test("a valid choice is saved, shows in the profile and unlocks joining", async () => {
    const res = await post(server, "/api/stats", "p2", { attack: 3, defense: 4, stamina: 5 });
    expect(res.status).toBe(200);
    expect(res.json.profile).toMatchObject({ attack: 3, defense: 4, stamina: 5, statsChosen: true });
    expect(stored("p2")).toEqual({ attack: 3, defense: 4, stamina: 5 });

    const join = await post(server, "/api/join", "p2");
    expect(join.status).toBe(200);
  });

  test("4, 4 and 4 is accepted", async () => {
    const res = await post(server, "/api/stats", "p3", { attack: 4, defense: 4, stamina: 4 });
    expect(res.status).toBe(200);
    expect(stored("p3")).toEqual({ attack: 4, defense: 4, stamina: 4 });
  });

  test("any other array is refused and nothing is saved", async () => {
    for (const body of [
      { attack: 5, defense: 5, stamina: 3 },
      { attack: 6, defense: 4, stamina: 3 },
      { attack: 15, defense: 6, stamina: 0 },
      { attack: 4.5, defense: 4, stamina: 3.5 },
      { attack: "5", defense: 4, stamina: 3 },
      { attack: 5, defense: 4 },
      {}
    ]) {
      const res = await post(server, "/api/stats", "p4", body);
      expect(res.status).toBe(400);
    }
    expect(stored("p4")).toEqual({ attack: 0, defense: 0, stamina: 0 });
  });

  test("the choice can be made only once", async () => {
    expect((await post(server, "/api/stats", "p5", { attack: 5, defense: 4, stamina: 3 })).status).toBe(200);
    const again = await post(server, "/api/stats", "p5", { attack: 3, defense: 4, stamina: 5 });
    expect(again.status).toBe(409);
    expect(stored("p5")).toEqual({ attack: 5, defense: 4, stamina: 3 });
  });

  test("it needs a valid session", async () => {
    const res = await fetch(server.baseUrl + "/api/stats", { method: "POST", body: JSON.stringify({ attack: 5, defense: 4, stamina: 3 }) });
    expect(res.status).toBe(401);
  });
});
