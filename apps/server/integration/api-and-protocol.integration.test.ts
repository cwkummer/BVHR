/**
 * The edges of the HTTP API and of the room's WebSocket protocol, against a real Worker: input that a normal
 * client never sends (bad bodies, unknown users, junk frames) must be refused or ignored without hurting the
 * connection, and movement must obey the map. The happy paths are covered by the other suites.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

const USERS = Array.from({ length: 12 }, (_, n) => `a${String(n).padStart(2, "0")}`);
let server: TestServer;
let clients: GameClient[] = [];
let next = 0;
const fresh = (n: number) => USERS.slice(next, (next += n));

beforeAll(async () => {
  server = await startServer(USERS.map((id) => ({ id, username: id.toUpperCase() })));
}, 120_000);
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(150);
});
afterAll(async () => {
  await server?.stop();
});

const url = (path: string) => server.baseUrl + path;
const authed = async (userId: string) => ({ Authorization: `Bearer ${await server.token(userId)}` });

describe("health and unknown routes", () => {
  test("the health probe answers, and an unknown API route is a 404", async () => {
    const res = await fetch(url("/api/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect((await fetch(url("/api/nope"))).status).toBe(404);
  });
});

describe("sign-in input", () => {
  const signIn = (body: string) => fetch(url("/api/auth/google"), { method: "POST", headers: { "content-type": "application/json" }, body });

  test("a body that is not JSON, or has no usable token, is a 400", async () => {
    expect((await signIn("{not json")).status).toBe(400);
    expect((await signIn("{}")).status).toBe(400);
    expect((await signIn(JSON.stringify({ idToken: 42 }))).status).toBe(400);
    expect((await signIn(JSON.stringify({ idToken: "x".repeat(9000) }))).status).toBe(400);
  });

  test("a token Google did not sign is refused with a 401 and no session", async () => {
    const res = await signIn(JSON.stringify({ idToken: "not.a.token" }));
    expect(res.status).toBe(401);
    expect(await res.json()).not.toHaveProperty("token");
  });
});

describe("requests from a signed-in user who does not exist", () => {
  test("every route that reads the player answers 404", async () => {
    // A valid session for a user id that was never created (e.g. an account removed after sign-in).
    const headers = await authed("ghost");
    expect((await fetch(url("/api/me"), { headers })).status).toBe(404);
    for (const path of ["/api/join", "/api/lobby/leave", "/api/match/leave"]) {
      const res = await fetch(url(path), { method: "POST", headers });
      expect([path, res.status]).toEqual([path, 404]);
    }
  });
});

describe("join input", () => {
  test("a body that is not JSON is a 400 and does not queue the player", async () => {
    const [a] = fresh(1);
    const res = await fetch(url("/api/join"), { method: "POST", headers: await authed(a), body: "{oops" });
    expect(res.status).toBe(400);
    // Still not queued: with no stats the player is asked to choose.
    expect((await post(server, "/api/join", a)).json).toEqual({ status: "choose_stats" });
  });
});

describe("the WebSocket route", () => {
  test("a plain request is refused as needing an upgrade, and a missing ticket as unauthorised", async () => {
    expect((await fetch(url("/ws/na-0123456789ab"))).status).toBe(426);
    const noTicket = await fetch(url("/ws/na-0123456789ab"), { headers: { Upgrade: "websocket" } });
    expect(noTicket.status).toBe(401);
  });
});

describe("what a connected player can send", () => {
  async function pair() {
    const [a, b] = fresh(2);
    const [ca, cb] = await GameClient.joinMatch(server, [a, b]);
    clients.push(ca, cb);
    return { ca, cb };
  }

  test("junk frames are ignored and the connection keeps working", async () => {
    const { ca } = await pair();
    ca.sendRaw("{not json");
    ca.sendRaw("null");
    ca.sendRaw("42");
    ca.sendRaw('"WASD"');
    ca.sendRaw(JSON.stringify({ type: "FLY_AWAY" }));
    ca.sendRaw(JSON.stringify({ type: "DUEL_ACTION" }));
    ca.sendRaw(new Uint8Array([1, 2, 3]));
    await sleep(200);
    expect(ca.isOpen).toBe(true);
    expect(server.logs()).not.toContain("Uncaught");
    // Still answers a real command.
    const x0 = ca.x;
    ca.send({ type: "WASD", dx: 1, dy: 0 });
    await waitUntil(() => ca.x > x0 + 5, 5_000, "the player to move after the junk");
    ca.send({ type: "WASD", dx: 0, dy: 0 });
  });

  test("movement follows the input, and a stop halts it", async () => {
    const { ca } = await pair();
    const x0 = ca.x;
    ca.send({ type: "WASD", dx: 1, dy: 0 });
    await waitUntil(() => ca.x > x0 + 20, 5_000, "the player to walk right");
    ca.send({ type: "WASD", dx: 0, dy: 0 });
    await sleep(300);
    const stopped = ca.x;
    await sleep(300);
    expect(ca.x).toBe(stopped);
  });

  test("directions are reduced to -1, 0 or 1, so a huge value is no faster and text means no movement", async () => {
    const { ca } = await pair();
    ca.send({ type: "WASD", dx: "abc" as never, dy: "x" as never });
    await sleep(300);
    const still = ca.x;
    await sleep(300);
    expect(ca.x).toBe(still);

    ca.sendRaw(JSON.stringify({ type: "WASD", dx: 1, dy: 0 }));
    const a0 = Date.now();
    const x0 = ca.x;
    await waitUntil(() => ca.x > x0 + 90, 5_000, "the player to walk right");
    const normalSpeed = (ca.x - x0) / ((Date.now() - a0) / 1000);
    ca.send({ type: "WASD", dx: 0, dy: 0 });
    await sleep(200);

    const x1 = ca.x;
    ca.sendRaw(JSON.stringify({ type: "WASD", dx: 1000, dy: 0 }));
    const b0 = Date.now();
    await waitUntil(() => ca.x > x1 + 90, 5_000, "the player to walk right again");
    const hugeSpeed = (ca.x - x1) / ((Date.now() - b0) / 1000);
    ca.send({ type: "WASD", dx: 0, dy: 0 });
    // Allow for timing noise, but a 1000x speed would be far outside it.
    expect(hugeSpeed).toBeLessThan(normalSpeed * 2.5);
  });

  test("a player cannot walk off the map", async () => {
    const { ca } = await pair();
    ca.send({ type: "WASD", dx: -1, dy: -1 });
    await waitUntil(() => ca.x <= 14.5 && ca.y <= 14.5, 8_000, "the player to reach the corner");
    await sleep(400);
    expect(ca.x).toBeGreaterThanOrEqual(14);
    expect(ca.y).toBeGreaterThanOrEqual(14);
    ca.send({ type: "WASD", dx: 0, dy: 0 });
  });

  test("a flood of messages does not break the connection, and a stop still gets through", async () => {
    const { ca } = await pair();
    for (let i = 0; i < 300; i++) ca.send({ type: "WASD", dx: i % 2 === 0 ? 1 : -1, dy: 0 });
    ca.send({ type: "WASD", dx: 0, dy: 0 });
    await sleep(500);
    expect(ca.isOpen).toBe(true);
    const stopped = ca.x;
    await sleep(400);
    expect(ca.x).toBe(stopped);
  });
});
