/**
 * Lobby tests that run inside the Workers runtime (see `vitest.config.mts`). They call the Durable Object directly
 * and control the clock, so they can reach states a real request cannot, such as an alarm firing on a lobby that was
 * never used or a match start that fails halfway. The test config allows at most 3 players per match; the other
 * numbers are the defaults (2 to start, a 15 second countdown, 3 seconds before a silent player counts as gone).
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { d1Run, storageGet, storageGetAlarm, storageList } from "../src/cf-async";
import type { Lobby } from "../src/lobby";
import { LOBBY_STALE_MS } from "../src/lobby";

const COUNTDOWN_MS = 15_000;
const STATS = { attack: 5, defense: 4, stamina: 3, weaponBonus: 0, armorBonus: 0 };

let lobbyNumber = 0;
let userNumber = 0;
// The fake clock starts at the real time: an alarm set for a time that has already passed (in real time) would run at
// once, on its own, instead of when a test runs it.
let START = 0;
beforeEach(() => {
  START = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

/** A lobby no other test has touched. */
const freshLobby = () => env.LOBBY.get(env.LOBBY.idFromName(`lobby-${++lobbyNumber}`));
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Creates `n` players in D1 (a match start assigns them) and returns their ids. */
async function newPlayers(n: number): Promise<{ userId: string; username: string }[]> {
  const players = Array.from({ length: n }, () => {
    const id = `u${++userNumber}`;
    return { userId: id, username: `User${id}` };
  });
  for (const p of players) {
    await d1Run(env.DB, {
      sql: "INSERT INTO users (id, google_sub, email, username) VALUES (?, ?, ?, ?)",
      params: [p.userId, `sub-${p.userId}`, `${p.userId}@example.test`, p.username],
    });
  }
  return players;
}

const matchOf = async (userId: string) =>
  (await d1Run(env.DB, { sql: "SELECT match_id AS m FROM users WHERE id = ?", params: [userId] })).results[0] as {
    m: string | null;
  };

/** The saved lobby state and the time its alarm is armed for. */
const inspect = (stub: DurableObjectStub<Lobby>) =>
  runInDurableObject(stub, async (_lobby, state) => ({
    saved: await storageGet<{
      queue: { userId: string; username: string; seenAt: number; stats: typeof STATS }[];
      startsAt: number | null;
      pending: unknown;
    }>(state.storage, "state"),
    alarm: await storageGetAlarm(state.storage),
  }));

describe("the test setup", () => {
  test("the D1 migrations were applied", async () => {
    const result = await d1Run(env.DB, {
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'matches') ORDER BY name",
      params: [],
    });
    expect(result.results.map((r) => (r as { name: string }).name)).toEqual(["matches", "users"]);
  });
});

describe("Lobby.alarm", () => {
  test("on a lobby that was never used does nothing and stores nothing", async () => {
    const keys = await runInDurableObject(freshLobby(), async (lobby, state) => {
      await lobby.alarm();
      return [...(await storageList(state.storage)).keys()];
    });
    expect(keys).toEqual([]);
  });
});

describe("queueing", () => {
  test("a player with no stats who is not queued is not added", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    expect(await stub.join("na", a, null)).toBeNull();
    expect((await inspect(stub)).saved).toBeUndefined();
  });

  test("one player waits with no countdown, and the alarm is set for when they would count as gone", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    const status = await stub.join("na", a, STATS);
    expect(status).toMatchObject({ queued: 1, minPlayers: 2, maxPlayers: 3, startsAt: null, serverNow: START });
    expect((await inspect(stub)).alarm).toBe(START + LOBBY_STALE_MS + 50);
  });

  test("a second player starts the countdown, and the alarm is set for its end", async () => {
    const [a, b] = await newPlayers(2);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    advance(1_000);
    const status = await stub.join("na", b, STATS);
    expect(status).toMatchObject({ queued: 2, startsAt: START + 1_000 + COUNTDOWN_MS });
    expect((await inspect(stub)).alarm).toBe(START + 1_000 + COUNTDOWN_MS);
  });

  test("polling again refreshes the player and never adds them twice", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    advance(2_000);
    const status = await stub.join("na", { ...a, username: "Renamed" }, { ...STATS, attack: 9 });
    expect(status?.queued).toBe(1);
    const { saved } = await inspect(stub);
    expect(saved?.queue).toEqual([
      { ...a, username: "Renamed", seenAt: START + 2_000, stats: { ...STATS, attack: 9 } },
    ]);
  });

  test("polling again with no stats keeps the stats the player already chose", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    expect((await stub.join("na", a, null))?.queued).toBe(1);
    expect((await inspect(stub)).saved?.queue[0].stats).toEqual(STATS);
  });
});

describe("leaving and going quiet", () => {
  test("a player who leaves cancels a countdown that is left with too few", async () => {
    const [a, b] = await newPlayers(2);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    await stub.join("na", b, STATS);
    await stub.leave("na", b.userId);
    const { saved, alarm } = await inspect(stub);
    expect(saved).toMatchObject({ startsAt: null, queue: [{ userId: a.userId }] });
    expect(alarm).toBe(START + LOBBY_STALE_MS + 50);
  });

  test("leaving when not queued changes nothing", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    const before = await inspect(stub);
    await stub.leave("na", "someone-else");
    expect(await inspect(stub)).toEqual(before);
  });

  test("a player who stops polling is dropped when the alarm runs, and the countdown is cancelled", async () => {
    const [a, b] = await newPlayers(2);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    await stub.join("na", b, STATS);
    advance(LOBBY_STALE_MS - 1_000);
    await stub.join("na", a, null); // only A keeps polling
    advance(1_500); // B was last seen 3.5 seconds ago
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const { saved } = await inspect(stub);
    expect(saved).toMatchObject({ startsAt: null, queue: [{ userId: a.userId }] });
  });

  test("when everyone has gone the queue empties and no alarm is left armed", async () => {
    const [a] = await newPlayers(1);
    const stub = freshLobby();
    await stub.join("na", a, STATS);
    advance(LOBBY_STALE_MS + 100);
    await runDurableObjectAlarm(stub);
    const { saved, alarm } = await inspect(stub);
    expect(saved?.queue).toEqual([]);
    expect(alarm).toBeNull();
  });
});

describe("starting a match", () => {
  test("a full queue starts a match at once and assigns every player to it", async () => {
    const players = await newPlayers(3);
    const stub = freshLobby();
    await stub.join("na", players[0], STATS);
    await stub.join("na", players[1], STATS);
    const status = await stub.join("na", players[2], STATS);
    expect(status).toMatchObject({ queued: 0, startsAt: null });
    const ids = await Promise.all(players.map(async (p) => (await matchOf(p.userId)).m));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^na-[0-9a-f]{12}$/);
    const match = await d1Run(env.DB, { sql: "SELECT status, region FROM matches WHERE id = ?", params: [ids[0]] });
    expect(match.results).toEqual([{ status: "ACTIVE", region: "na" }]);
    const { saved, alarm } = await inspect(stub);
    expect(saved).toMatchObject({ queue: [], startsAt: null, pending: null });
    expect(alarm).toBeNull();
  });

  test("the countdown ending starts a match with whoever is queued, and the match room exists", async () => {
    const players = await newPlayers(2);
    const stub = freshLobby();
    await stub.join("na", players[0], STATS);
    await stub.join("na", players[1], STATS);
    // Both keep polling, every 3 seconds, until just before the countdown ends.
    for (let i = 0; i < 4; i++) {
      advance(3_000);
      await stub.join("na", players[0], null);
      await stub.join("na", players[1], null);
    }
    advance(2_500);
    await stub.join("na", players[0], null);
    await stub.join("na", players[1], null);
    expect((await matchOf(players[0].userId)).m).toBeNull(); // 14.5 s in: still counting down
    advance(600); // 15.1 s in: the countdown is over, and both were seen 0.6 s ago
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const matchId = (await matchOf(players[0].userId)).m;
    expect(matchId).not.toBeNull();
    expect((await matchOf(players[1].userId)).m).toBe(matchId);
    // The room was created with this roster.
    const room = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(matchId as string));
    const players_ = await runInDurableObject(room, async (_r, state) =>
      state.storage.sql.exec("SELECT player_id AS id FROM roster ORDER BY player_id").toArray(),
    );
    expect(players_.map((r) => r.id)).toEqual(players.map((p) => p.userId).sort());
  });

  test("a start that fails keeps the roster, retries after 2 seconds, and completes once it can", async () => {
    const players = await newPlayers(3);
    const stub = freshLobby();
    await runInDurableObject(stub, (lobby) => {
      // Make the room unreachable, as if the Durable Object platform were failing.
      const holder = lobby as unknown as { env: object };
      const real = holder.env;
      holder.env = {
        ...real,
        GAME_ROOM: {
          idFromName: () => {
            throw new Error("room unavailable");
          },
        },
        __real: real,
      };
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await stub.join("na", players[0], STATS);
    await stub.join("na", players[1], STATS);
    await stub.join("na", players[2], STATS);
    const failed = await inspect(stub);
    expect(failed.saved?.pending).toMatchObject({
      players: [{ id: players[0].userId }, { id: players[1].userId }, { id: players[2].userId }],
    });
    expect(failed.alarm).toBe(START + 2_000);
    expect((await matchOf(players[0].userId)).m).toBeNull();

    // The platform recovers; the retry alarm finishes the start with the same roster.
    const pendingMatch = (failed.saved?.pending as { matchId: string } | null | undefined)?.matchId;
    expect(pendingMatch).toMatch(/^na-/);
    await runInDurableObject(stub, (lobby) => {
      const holder = lobby as unknown as { env: { __real: object } };
      holder.env = holder.env.__real as { __real: object };
    });
    advance(2_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    for (const p of players) expect((await matchOf(p.userId)).m).toBe(pendingMatch);
    expect((await inspect(stub)).saved?.pending).toBeNull();
  });
});
