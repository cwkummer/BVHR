/**
 * A match from start to finish against a real Worker, Durable Object and D1: elimination, no spectating, the
 * last player standing winning, results, "back to lobby", and the room wiping itself. Also the rule that a player
 * who disconnects during a duel stays in it until it is over.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, post, sleep, upgradeStatus, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);
const joinTogether = async (userIds: string[]) => (await GameClient.joinMatch(server, userIds)).map(track);

const ids = ["1", "2"].flatMap((n) => [`alice${n}`, `bob${n}`, `cara${n}`]);

beforeAll(async () => {
  server = await startServer(ids.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })));
}, 120_000);

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(200);
});

afterAll(async () => {
  await server?.stop();
});

const matchRow = (id: string) =>
  server.db.query("SELECT status, results_json AS resultsJson FROM matches WHERE id = ?").get(id) as {
    status: string;
    resultsJson: string | null;
  } | null;
const assignedMatch = (userId: string) =>
  (server.db.query("SELECT match_id AS matchId FROM users WHERE id = ?").get(userId) as { matchId: string | null })
    .matchId;

describe("a three player match", () => {
  test("eliminated players are out for good, the last one standing wins, and the room wipes itself", async () => {
    const [a, b, c] = await joinTogether(["alice1", "bob1", "cara1"]);
    const room = a.roomId;
    expect(assignedMatch("alice1")).toBe(room);
    expect(matchRow(room)?.status).toBe("ACTIVE");

    // First duel: the loser is eliminated in third place.
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    const winner1 = end.loserId === "alice1" ? b : a;
    const loser1 = winner1 === a ? b : a;
    const out = await loser1.waitFor("ELIMINATED");
    expect(out).toEqual({ type: "ELIMINATED", place: 3, playersTotal: 3 });
    await waitUntil(() => !loser1.isOpen, 3_000, "the eliminated player's socket to be closed");
    // The others see them go and the count drop.
    await c.waitFor("PLAYER_LEFT", (m) => m.playerId === loser1.userId);
    expect((await c.waitFor("MATCH_UPDATE")).playersAlive).toBe(2);

    // No spectating: coming back gets the same news and nothing else. They are not allowed to leave the
    // match for the lobby only while alive; being out, they may.
    const again = await post(server, "/api/join", loser1.userId);
    expect(again.json).toMatchObject({ status: "match", roomId: room });
    const rejoin = track(new GameClient(server, loser1.userId));
    await rejoin.connect(again.json.roomId, again.json.wsTicket, undefined, { expectSync: false });
    expect(await rejoin.waitFor("ELIMINATED")).toMatchObject({ place: 3 });
    expect(rejoin.all("SYNC_STATE")).toHaveLength(0);

    expect((await post(server, "/api/match/leave", winner1.userId)).status).toBe(409); // still playing
    expect((await post(server, "/api/match/leave", loser1.userId)).status).toBe(200);
    expect(assignedMatch(loser1.userId)).toBeNull();
    // Back in the lobby flow: stats are chosen again for the next game, then the lobby is joined.
    expect((await post(server, "/api/join", loser1.userId)).json.status).toBe("choose_stats");
    expect((await post(server, "/api/join", loser1.userId, { attack: 4, defense: 4, stamina: 4 })).json.status).toBe(
      "lobby",
    );

    // Second duel: the survivor and the newcomer. The winner takes the match.
    await sleep(3_200); // post-battle immunity
    await c.walkInto("tavern");
    const gameOverW = await winner1.waitFor("GAME_OVER", undefined, 20_000);
    const gameOverC = await c.waitFor("GAME_OVER", undefined, 20_000);
    const results = gameOverW.results;
    expect(gameOverC.results).toEqual(results);

    expect(results).toMatchObject({ matchId: room, endedBy: "last_standing" });
    const winnerId = results.winnerId!;
    expect([winner1.userId, "cara1"]).toContain(winnerId);
    const secondPlace = winnerId === winner1.userId ? "cara1" : winner1.userId;
    expect(results.placements.map((p) => [p.playerId, p.place])).toEqual([
      [winnerId, 1],
      [secondPlace, 2],
      [loser1.userId, 3],
    ]);
    await waitUntil(() => !winner1.isOpen && !c.isOpen, 3_000, "sockets to be closed at the end");

    // The result is recorded in D1 once the room has everything credited, then the room wipes itself.
    await waitUntil(() => matchRow(room)?.status === "FINISHED", 10_000, "the match to be recorded as finished");
    expect(JSON.parse(matchRow(room)!.resultsJson!)).toEqual(results);

    // Joining now shows the results (no way back into the room), until the player leaves for the lobby.
    for (const id of [winner1.userId, "cara1"]) {
      const res = await post(server, "/api/join", id);
      expect(res.json).toEqual({ status: "results", results });
    }
    await sleep(500);
    expect(await upgradeStatus(server, room, await server.wsTicket(winnerId, room))).toBe(404);
    expect((await post(server, "/api/match/leave", winnerId)).status).toBe(200);
    expect((await post(server, "/api/join", winnerId)).json.status).toBe("choose_stats");
  }, 90_000);
});

describe("disconnecting during a duel", () => {
  test("a player who drops mid-duel is not removed until the duel is over, and is still in the match afterwards", async () => {
    // The previous test left two players waiting in the lobby; let the lobby forget them (it does so after 3 s of
    // silence) so they are not matched into this test's game.
    await sleep(3_500);
    const [a, b, c] = await joinTogether(["alice2", "bob2", "cara2"]);
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");

    // One player drops while the duel is being played; they still fight on (the default action is Attack).
    await b.close();
    await sleep(150);
    // Nobody else is told they left: they are still in the duel.
    expect(c.all("PLAYER_LEFT")).toHaveLength(0);
    expect(a.all("PLAYER_LEFT")).toHaveLength(0);
    expect(a.all("BATTLE_ENDED")).toHaveLength(0);

    // When the duel is over one fighter is out. The dropped player is removed from the world only now: either
    // because they lost, or because nobody keeps a disconnected player in the world once their duel is done.
    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    await waitUntil(
      () => c.all("PLAYER_LEFT").some((m) => m.playerId === "bob2"),
      8_000,
      "the dropped player to leave the world",
    );
    const droppedLost = end.loserId === "bob2";

    const res = await post(server, "/api/join", "bob2");
    expect(res.json.status).toBe("match"); // still assigned to the match either way
    const back = track(new GameClient(server, "bob2"));
    if (droppedLost) {
      await back.connect(res.json.roomId, res.json.wsTicket, undefined, { expectSync: false });
      expect(await back.waitFor("ELIMINATED")).toMatchObject({ place: 3 });
    } else {
      // They won while away: not eliminated, they come back and carry on.
      await back.connect(res.json.roomId, res.json.wsTicket);
      expect(back.all("SYNC_STATE")[0].match).toMatchObject({ playersAlive: 2, playersTotal: 3 });
      expect(back.all("ELIMINATED")).toHaveLength(0);
    }
  }, 60_000);
});
