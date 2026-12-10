/**
 * The edges of the HTTP API and of the room's WebSocket protocol, against a real Worker: input that a normal
 * client never sends (bad bodies, unknown users, junk frames) must be refused or ignored without hurting the
 * connection, and travel requests must obey the map. The happy paths are covered by the other suites.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

const USERS = Array.from({ length: 24 }, (_, n) => `a${String(n).padStart(2, "0")}`);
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
  const signIn = (body: string) =>
    fetch(url("/api/auth/google"), { method: "POST", headers: { "content-type": "application/json" }, body });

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

describe("request size and response headers", () => {
  const json = { "content-type": "application/json" };

  test("an oversized sign-in body is refused with a 413 before it is read, but a body near the limit still reaches the route", async () => {
    const big = JSON.stringify({ idToken: "x".repeat(20_000) });
    const refused = await fetch(url("/api/auth/google"), { method: "POST", headers: json, body: big });
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "Request body too large" });
    // 9000 characters is over the token limit (400 from the route) but under the body limit (not a 413).
    const small = JSON.stringify({ idToken: "x".repeat(9000) });
    expect((await fetch(url("/api/auth/google"), { method: "POST", headers: json, body: small })).status).toBe(400);
  });

  test("other routes allow only a small body, and a streamed body without a length is counted too", async () => {
    const headers = { ...json, ...(await authed(fresh(1)[0])) };
    for (const path of ["/api/join", "/api/username", "/api/lobby/leave", "/api/match/leave"]) {
      const res = await fetch(url(path), { method: "POST", headers, body: JSON.stringify({ pad: "x".repeat(2000) }) });
      expect(res.status).toBe(413);
    }
    const chunk = new TextEncoder().encode("x".repeat(600));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamed = await fetch(url("/api/join"), {
      method: "POST",
      headers,
      body: stream,
      // @ts-expect-error: Bun and Node need `duplex` to send a stream body.
      duplex: "half",
    });
    expect(streamed.status).toBe(413);
  });

  test("API responses are never cached or sniffed, whether they succeed or fail", async () => {
    const ok = await fetch(url("/api/health"));
    const missing = await fetch(url("/api/nope"));
    const tooBig = await fetch(url("/api/join"), { method: "POST", headers: json, body: "x".repeat(2000) });
    for (const res of [ok, missing, tooBig]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});

describe("requests from a signed-in user who does not exist", () => {
  test("every route that reads the player answers 404", async () => {
    // A valid session for a user id that was never created (e.g. an account removed after sign-in).
    const headers = await authed("ghost");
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
    expect((await post(server, "/api/join", a)).json).toMatchObject({ status: "choose_stats" });
  });
});

describe("assignments that point at nothing", () => {
  const dangling = "na-0123456789ab";

  test("a player assigned to a match that does not exist is freed and asked to choose stats again", async () => {
    const [a] = fresh(1);
    server.db.run("UPDATE users SET match_id = ? WHERE id = ?", [dangling, a]);
    expect((await post(server, "/api/join", a)).json).toMatchObject({ status: "choose_stats" });
    expect(server.db.query("SELECT match_id FROM users WHERE id = ?").get(a)).toEqual({ match_id: null });
  });

  test("leaving a match that does not exist succeeds and clears the assignment", async () => {
    const [a] = fresh(1);
    server.db.run("UPDATE users SET match_id = ? WHERE id = ?", [dangling, a]);
    expect((await post(server, "/api/match/leave", a)).json).toEqual({ ok: true });
    expect(server.db.query("SELECT match_id FROM users WHERE id = ?").get(a)).toEqual({ match_id: null });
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
  /** A building that is neither player's own (a 2-player match has 8 buildings). */
  const elsewhere = (ca: GameClient, cb: GameClient, skip = 0) =>
    [0, 1, 2, 3, 4, 5, 6, 7].filter((n) => n !== ca.building && n !== cb.building)[skip];

  test("junk frames are ignored and the connection keeps working", async () => {
    const { ca, cb } = await pair();
    ca.sendRaw("{not json");
    ca.sendRaw("null");
    ca.sendRaw("42");
    ca.sendRaw('"TRAVEL"');
    ca.sendRaw(JSON.stringify({ type: "FLY_AWAY" }));
    ca.sendRaw(JSON.stringify({ type: "WASD", dx: 1, dy: 0 })); // the old walking message no longer exists
    ca.sendRaw(JSON.stringify({ type: "DUEL_ACTION" }));
    ca.sendRaw(JSON.stringify({ type: "TRAVEL" }));
    ca.sendRaw(new Uint8Array([1, 2, 3]));
    await sleep(200);
    expect(ca.isOpen).toBe(true);
    expect(server.logs()).not.toContain("Uncaught");
    expect(ca.all("TRIP_STARTED")).toHaveLength(0);
    // Still answers a real command.
    await ca.travelTo(elsewhere(ca, cb));
  });

  test("a message over the size cap is ignored, however valid it looks, and a normal one still works", async () => {
    const { ca, cb } = await pair();
    const start = ca.building;
    ca.sendRaw(JSON.stringify({ type: "TRAVEL", to: elsewhere(ca, cb), padding: "x".repeat(2_000) }));
    await sleep(500);
    expect(ca.building).toBe(start);
    expect(ca.all("TRIP_STARTED")).toHaveLength(0);
    expect(ca.isOpen).toBe(true);
    await ca.travelTo(elsewhere(ca, cb));
  });

  test("a trip needs a building that exists and is not the one the player is in; anything else is ignored", async () => {
    const { ca, cb } = await pair();
    const here = ca.building!;
    for (const to of [8, 999, -1, 1.5, "3", null, true, [3], { n: 3 }, Number.NaN, here]) {
      ca.sendRaw(JSON.stringify({ type: "TRAVEL", to }));
    }
    ca.send({ type: "TRAVEL", to: undefined as never });
    await sleep(500);
    expect(ca.all("TRIP_STARTED")).toHaveLength(0);
    expect(cb.all("TRIP_STARTED")).toHaveLength(0);
    expect(ca.building).toBe(here);
    expect(ca.isOpen).toBe(true);
  });

  test("a trip in progress cannot be redirected, and a flood of requests starts one trip", async () => {
    const { ca, cb } = await pair();
    const first = elsewhere(ca, cb, 0);
    const second = elsewhere(ca, cb, 1);
    for (let i = 0; i < 300; i++) ca.send({ type: "TRAVEL", to: i % 2 === 0 ? first : second });
    await sleep(600);
    expect(ca.isOpen).toBe(true);
    const trips = cb.all("TRIP_STARTED").filter((m) => m.trip.playerId === ca.selfId);
    expect(trips).toHaveLength(1);
    expect(trips[0].trip.to).toBe(first);
    await waitUntil(() => ca.building === first, 5_000, "the trip to finish where it was headed");
  });

  test("a ping frame is answered with a pong", async () => {
    const { ca } = await pair();
    const before = ca.pongs;
    ca.sendRaw("ping");
    await waitUntil(() => ca.pongs > before, 3_000, "a pong");
  });

  test("a player in a duel cannot set off", async () => {
    const { ca, cb } = await pair();
    await cb.travelTo(ca.building!);
    await ca.waitFor("BATTLE_STARTED");
    const mark = ca.mark();
    const markB = cb.mark();
    ca.send({ type: "TRAVEL", to: elsewhere(ca, cb) });
    cb.send({ type: "TRAVEL", to: elsewhere(ca, cb, 1) });
    await sleep(500);
    // Nobody in a duel goes anywhere, so there is no trip to announce.
    expect(ca.all("TRIP_STARTED", mark)).toHaveLength(0);
    expect(cb.all("TRIP_STARTED", markB)).toHaveLength(0);
  });
});
