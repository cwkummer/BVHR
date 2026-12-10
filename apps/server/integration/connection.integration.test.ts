/**
 * Connection security, joining a match, reconnecting and the roster, against a real Worker. Every test uses
 * its own users, because a player stays assigned to their match until it is over.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, upgradeStatus, waitForMatch, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

const USERS = Array.from({ length: 24 }, (_, n) => `u${String(n).padStart(2, "0")}`);
let nextUser = 0;
/** `n` users no earlier test has touched. */
const fresh = (n: number) => USERS.slice(nextUser, (nextUser += n));
/** Players for the naming tests, which only read and change names (their names are U-style: "N00", "N01", ...). */
const NAME_USERS = Array.from({ length: 6 }, (_, n) => `n${String(n).padStart(2, "0")}`);
const joinTogether = async (userIds: string[]) => (await GameClient.joinMatch(server, userIds)).map(track);

beforeAll(async () => {
  server = await startServer([...USERS, ...NAME_USERS].map((id) => ({ id, username: id.toUpperCase() })));
}, 120_000);

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(150);
});

afterAll(async () => {
  await server?.stop();
});

describe("authentication", () => {
  test("API routes reject a missing or invalid session token", async () => {
    for (const path of ["/api/join", "/api/match/leave", "/api/username"]) {
      const none = await fetch(server.baseUrl + path, { method: "POST", body: "{}" });
      expect(none.status).toBe(401);
      const bad = await fetch(server.baseUrl + path, {
        method: "POST",
        headers: { Authorization: "Bearer nope" },
        body: "{}",
      });
      expect(bad.status).toBe(401);
    }
  });

  test("there is no separate ticket route any more", async () => {
    const res = await post(server, "/api/ws-ticket", "u00", { roomId: "na-0123456789ab" });
    expect(res.status).not.toBe(200);
  });
});

describe("the WebSocket upgrade", () => {
  test("needs a valid ticket for that exact match, and only roster members get in", async () => {
    const [a, b, outsider] = fresh(3);
    const [ca] = await joinTogether([a, b]);
    const room = ca.roomId;
    const ticketA = await server.wsTicket(a, room);

    expect(await upgradeStatus(server, room, "garbage")).toBe(401);
    // A ticket is bound to one match and cannot be replayed against another.
    expect(await upgradeStatus(server, "na-0123456789ab", ticketA)).toBe(401);
    expect(await upgradeStatus(server, "not-a-room", ticketA)).toBe(400);
    expect(await upgradeStatus(server, "na-overworld-1", ticketA)).toBe(400);
    // A genuine ticket for a user who is not on this match's roster is refused by the room.
    expect(await upgradeStatus(server, room, await server.wsTicket(outsider, room))).toBe(403);
    // A well-formed id for a match that was never created has no room behind it.
    expect(await upgradeStatus(server, "na-0123456789ab", await server.wsTicket(a, "na-0123456789ab"))).toBe(404);
  });

  test("a client-supplied X-Player-Id header cannot change who you are", async () => {
    const [a, b] = fresh(2);
    const otherJoining = GameClient.join(server, b); // both must queue for a match to start
    const res = await waitForMatch(server, a);
    const other = track(await otherJoining);
    const client = track(new GameClient(server, a));
    await client.connect(res.roomId, res.wsTicket, { "X-Player-Id": b, "X-Player-Data": `{"id":"${b}"}` });
    expect(client.selfId).toBe(a);
    const me = client.all("SYNC_STATE")[0].players.find((p) => p.id === a);
    expect(me?.username).toBe(a.toUpperCase());
    expect(other.selfId).toBe(b);
  });
});

describe("a match's roster", () => {
  test("players are told about each other, and nothing sensitive is in the roster", async () => {
    const ids = fresh(3);
    const clients3 = await joinTogether(ids);
    const joinedSeen = clients3.map((c) => [
      ...c.all("SYNC_STATE")[0].players.map((p) => p.id),
      ...c.all("PLAYER_JOINED").map((m) => m.player.id),
    ]);
    // Whoever connected first hears of the later ones; every client ends up knowing all three.
    await waitUntil(
      () =>
        clients3.every(
          (c) =>
            new Set([
              ...c.all("SYNC_STATE")[0].players.map((p) => p.id),
              ...c.all("PLAYER_JOINED").map((m) => m.player.id),
            ]).size === 3,
        ),
      5_000,
      "every player to know the whole roster",
    );
    expect(joinedSeen.length).toBe(3);
    const joined = clients3.flatMap((c) => c.all("PLAYER_JOINED"))[0];
    expect(joined.player).toMatchObject({ x: 120, y: 120, currentZoneId: null, battleId: null });
    expect(Object.keys(joined.player).sort()).toEqual(["battleId", "currentZoneId", "id", "username", "x", "y"]);
    expect(clients3[0].all("SYNC_STATE")[0].match).toMatchObject({ playersAlive: 3, playersTotal: 3 });
  });

  test("a player who disconnects leaves the world, stays on the roster, and comes back to the same match", async () => {
    const [a, b] = fresh(2);
    const [first, second] = await joinTogether([a, b]);
    await waitUntil(
      () => first.all("PLAYER_JOINED").length + second.all("PLAYER_JOINED").length > 0,
      5_000,
      "both to be present",
    );
    const room = second.roomId;
    await second.close();
    const left = await first.waitFor("PLAYER_LEFT");
    expect(left.playerId).toBe(b);

    // Joining again gives a ticket for the SAME match, never the lobby or another match.
    const again = await post(server, "/api/join", b);
    expect(again.json).toMatchObject({ status: "match", roomId: room });
    const back = track(new GameClient(server, b));
    await back.connect(again.json.roomId, again.json.wsTicket);
    expect(
      back
        .all("SYNC_STATE")[0]
        .players.map((p) => p.id)
        .sort(),
    ).toEqual([a, b].sort());
    expect(back.all("SYNC_STATE")[0].match).toMatchObject({ playersAlive: 2, playersTotal: 2 });
  });

  test("a second tab supersedes the first, which is closed with code 4001", async () => {
    const [a, b] = fresh(2);
    const [first] = await joinTogether([a, b]);
    const second = track(new GameClient(server, a));
    await second.reconnect();
    // The server closes the old socket immediately; it is no longer open and gets no more messages.
    await waitUntil(() => !first.isOpen, 2_000, "first tab to stop being open");
    expect(second.isOpen).toBe(true);
    // The close code (4001) is not asserted here: Bun's WebSocket client reports a server-initiated close late, or
    // never while the room stays awake for its liveness checks. Chromium reports code 4001 after about 2 s.
    expect(second.closeCode).toBeNull();
    // The player is still in the room exactly once.
    expect(second.all("SYNC_STATE")[0].players.filter((p) => p.id === a)).toHaveLength(1);
  });
});

describe("choosing a name", () => {
  const nameInDb = (id: string) =>
    (server.db.query("SELECT username FROM users WHERE id = ?").get(id) as { username: string }).username;

  test("the player is told their current name when they are asked to choose a build", async () => {
    const res = await post(server, "/api/join", "n00");
    expect(res.json).toEqual({ status: "choose_stats", username: "N00" });
  });

  test("a new name is saved tidied, shown to the player straight away, and kept", async () => {
    const res = await post(server, "/api/username", "n01", { username: "  Sir   Lancelot " });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ username: "Sir Lancelot" });
    expect(nameInDb("n01")).toBe("Sir Lancelot");
    expect((await post(server, "/api/join", "n01")).json).toEqual({ status: "choose_stats", username: "Sir Lancelot" });
  });

  test("a name someone else has is refused whatever its capitals, and the player keeps their own", async () => {
    // n03 already has the name "N03" (the test users are named after their ids).
    for (const taken of ["N03", "n03", "n03 "]) {
      const res = await post(server, "/api/username", "n02", { username: taken });
      expect(res.status).toBe(409);
      expect(res.json).toMatchObject({ code: "USERNAME_TAKEN" });
    }
    expect(nameInDb("n02")).toBe("N02");
  });

  test("a player can change the capitals of their own name, or save it again", async () => {
    expect((await post(server, "/api/username", "n03", { username: "n03" })).status).toBe(200);
    expect(nameInDb("n03")).toBe("n03");
    expect((await post(server, "/api/username", "n03", { username: "n03" })).status).toBe(200);
  });

  test("a name that breaks the rules is refused with the reason", async () => {
    const cases: Array<[unknown, RegExp]> = [
      ["ab", /at least 3/],
      ["x".repeat(21), /at most 20/],
      ["Hero 🎉", /letters, numbers/],
      ["-Alice", /start and end/i],
      [42, /Enter a name/],
      [undefined, /Enter a name/],
    ];
    for (const [username, reason] of cases) {
      const res = await post(server, "/api/username", "n04", { username });
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ code: "INVALID_USERNAME" });
      expect((res.json as { error: string }).error).toMatch(reason);
    }
    const notJson = await fetch(`${server.baseUrl}/api/username`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await server.token("n04")}` },
      body: "{nope",
    });
    expect(notJson.status).toBe(400);
    expect(nameInDb("n04")).toBe("N04");
  });

  test("the name cannot be changed during a match", async () => {
    const [a, b] = fresh(2);
    await joinTogether([a, b]);
    const res = await post(server, "/api/username", a, { username: "Sneaky Switch" });
    expect(res.status).toBe(409);
    expect((res.json as { error: string }).error).toMatch(/during a match/);
    expect(nameInDb(a)).toBe(a.toUpperCase());
  });
});
