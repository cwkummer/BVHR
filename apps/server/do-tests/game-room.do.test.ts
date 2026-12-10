/**
 * GameRoom tests that run inside the Workers runtime (see `vitest.config.mts`), with a controlled clock and no
 * sockets. They cover what a client cannot reach: the room starting from the lobby's request, recovering after the
 * runtime evicts it, its alarm ending the match by forfeit or by time, and the result reaching D1 even when D1 is
 * down at first. The duel rounds and the socket traffic are covered by the integration tests.
 */
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vitest";
import { d1Run, storageDeleteAlarm, storageGetAlarm, storageList } from "../src/cf-async";
import { players as playersTable } from "../src/db/do-schema";
import type { GameRoom, MatchSpec } from "../src/game-room";
import { createLivePlayer } from "../src/room/live-player";
import { useFakeClock } from "./clock";

const clock = useFakeClock();
const NO_SHOW_MS = 3_600_000;
const FINALIZE_RETRY_MS = 5_000;
let roomNumber = 0;

const player = (id: string): MatchSpec["players"][number] => ({
  id,
  username: `Name-${id}`,
  attack: 5,
  defense: 4,
  stamina: 3,
  weaponBonus: 0,
  armorBonus: 0,
});

/** A room for a match of three players, with its match recorded in D1 as the lobby would have. */
async function newMatch(maxMinutes: number) {
  const matchId = `na-${String(++roomNumber).padStart(12, "0")}`;
  const spec: MatchSpec = { matchId, region: "na", players: [player("a"), player("b"), player("c")], maxMinutes };
  await d1Run(env.DB, {
    sql: "INSERT INTO matches (id, region, status, created_at) VALUES (?, 'na', 'ACTIVE', ?)",
    params: [matchId, Date.now()],
  });
  const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(matchId));
  await stub.initMatch(spec);
  return { matchId, spec, stub };
}

/**
 * What the room holds: the match, the roster, the tables that exist, and when its alarm is set. A room that
 * has wiped itself has no tables left, so its match is undefined and its roster empty.
 */
const inspect = (stub: DurableObjectStub<GameRoom>) =>
  runInDurableObject(stub, async (_room, state) => {
    // A room keeps its data in SQL tables (the key-value list shows none of it), so a wipe means no tables are left.
    const tables = (
      state.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
        )
        .toArray() as { name: string }[]
    ).map((t) => t.name);
    const wiped = tables.length === 0;
    return {
      match: wiped
        ? undefined
        : (state.storage.sql.exec("SELECT status, started_at, ends_at, results_json FROM match_state").toArray()[0] as
            | { status: string; started_at: number; ends_at: number; results_json: string | null }
            | undefined),
      roster: wiped
        ? []
        : (state.storage.sql.exec("SELECT player_id AS id, place FROM roster ORDER BY player_id").toArray() as {
            id: string;
            place: number | null;
          }[]),
      tables,
      storedKeys: [...(await storageList(state.storage)).keys()],
      alarm: await storageGetAlarm(state.storage),
    };
  });

const recordedMatch = async (matchId: string) =>
  (await d1Run(env.DB, { sql: "SELECT status, results_json FROM matches WHERE id = ?", params: [matchId] }))
    .results[0] as { status: string; results_json: string | null };

/** Makes D1 fail (or work again) for the room, as if the database were down. The test's own D1 is not affected. */
const breakD1 = (stub: DurableObjectStub<GameRoom>, broken: boolean) =>
  runInDurableObject(stub, (room) => {
    const holder = room as unknown as { env: { __real?: object; DB?: object } };
    if (broken) {
      holder.env = {
        ...holder.env,
        __real: holder.env,
        DB: {
          prepare() {
            throw new Error("D1 unavailable");
          },
        },
      };
    } else {
      holder.env = holder.env.__real as { __real?: object; DB?: object };
    }
  });

describe("starting a match", () => {
  test("creates the match and its roster, and sets the alarm for the first thing that is due", async () => {
    const { stub } = await newMatch(120);
    const room = await inspect(stub);
    expect(room.match).toMatchObject({ status: "ACTIVE", started_at: clock.start() });
    expect(room.match?.ends_at).toBe(clock.start() + 120 * 60_000);
    expect(room.roster).toEqual([
      { id: "a", place: null },
      { id: "b", place: null },
      { id: "c", place: null },
    ]);
    expect(room.alarm).toBe(clock.start() + NO_SHOW_MS); // nobody connected: the no-show deadline comes first
  });

  test("the alarm is set for the time limit when that comes before any forfeit", async () => {
    const { stub } = await newMatch(1);
    expect((await inspect(stub)).alarm).toBe(clock.start() + 60_000);
  });

  test("a repeated request changes nothing, so the lobby can retry safely", async () => {
    const { stub, spec } = await newMatch(120);
    const before = await inspect(stub);
    clock.advance(10_000);
    await stub.initMatch({ ...spec, players: [player("x")], maxMinutes: 1 });
    expect(await inspect(stub)).toEqual(before);
  });
});

describe("recovery", () => {
  test("a room the runtime evicted comes back with its match, roster and alarm", async () => {
    const { stub } = await newMatch(120);
    const before = await inspect(stub);
    await evictDurableObject(stub);
    expect(await inspect(stub)).toEqual(before);
  });

  test("a room whose alarm was lost sets it again when it starts, so the match cannot be left without one", async () => {
    const { stub } = await newMatch(120);
    const before = await inspect(stub);
    await runInDurableObject(stub, (_room, state) => storageDeleteAlarm(state.storage));
    expect((await inspect(stub)).alarm).toBeNull();
    await evictDurableObject(stub);
    expect((await inspect(stub)).alarm).toBe(before.alarm);
  });

  test("a room that was evicted and then reached its deadline still ends the match", async () => {
    const { stub, matchId } = await newMatch(1);
    await evictDurableObject(stub);
    clock.advance(61_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await recordedMatch(matchId)).status).toBe("FINISHED");
  });
});

describe("the alarm", () => {
  test("before anything is due it changes nothing and keeps the alarm", async () => {
    const { stub } = await newMatch(120);
    const before = await inspect(stub);
    clock.advance(10_000);
    await runDurableObjectAlarm(stub);
    expect(await inspect(stub)).toEqual(before);
  });

  test("players who never connected forfeit, the last one standing wins, and the room wipes itself", async () => {
    const { stub, matchId } = await newMatch(120);
    clock.advance(NO_SHOW_MS + 1_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const recorded = await recordedMatch(matchId);
    expect(recorded.status).toBe("FINISHED");
    const results = JSON.parse(recorded.results_json as string);
    expect(results).toMatchObject({ matchId, endedBy: "last_standing" });
    expect(results.placements.map((p: { place: number }) => p.place)).toEqual([1, 2, 3]);
    expect(results.winnerId).toBe(results.placements[0].playerId);

    const room = await inspect(stub);
    expect(room.tables).toEqual([]);
    expect(room.alarm).toBeNull();
  });

  test("when the time limit passes the survivors share first place", async () => {
    const { stub, matchId } = await newMatch(1);
    clock.advance(61_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const recorded = await recordedMatch(matchId);
    expect(recorded.status).toBe("FINISHED");
    const results = JSON.parse(recorded.results_json as string);
    expect(results).toMatchObject({ matchId, endedBy: "time_limit", winnerId: null });
    expect(results.placements.map((p: { place: number }) => p.place)).toEqual([1, 1, 1]);
    expect((await inspect(stub)).tables).toEqual([]);
  });
});

describe("recording the result", () => {
  test("if D1 is down the room keeps the result and retries, then wipes itself once it is recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { stub, matchId } = await newMatch(1);
    await breakD1(stub, true);
    clock.advance(61_000);
    await runDurableObjectAlarm(stub);

    const waiting = await inspect(stub);
    expect(waiting.match?.status).toBe("FINISHED"); // the result is safe in the room ...
    expect(waiting.match?.results_json).toContain('"time_limit"');
    expect((await recordedMatch(matchId)).status).toBe("ACTIVE"); // ... but not in D1 yet
    expect(waiting.alarm).toBe(Date.now() + FINALIZE_RETRY_MS);

    await breakD1(stub, false);
    clock.advance(FINALIZE_RETRY_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await recordedMatch(matchId)).status).toBe("FINISHED");
    expect((await inspect(stub)).tables).toEqual([]);
  });
});

describe("remembering where a player stood", () => {
  type Internals = {
    db: GameRoom["db"];
    state: Map<string, ReturnType<typeof createLivePlayer>>;
    flushDirtyPositions(): void;
    removeIfDisconnected(id: string): void;
  };
  const standAt = (stub: DurableObjectStub<GameRoom>, x: number, y: number) =>
    runInDurableObject(stub, (room) => {
      const internals = room as unknown as Internals;
      const row = {
        id: "a",
        username: "Name-a",
        x: 10,
        y: 10,
        currentZoneId: null,
        battleId: null,
        battleCooldownUntil: 0,
      };
      internals.db.insert(playersTable).values(row).run();
      const live = createLivePlayer(row, Date.now());
      internals.state.set("a", live);
      Object.assign(live, { x, y, dirty: true });
    });
  /** The saved position of player a in the players table and in the roster (null where there is no row or value). */
  const positions = (stub: DurableObjectStub<GameRoom>) =>
    runInDurableObject(stub, (_room, state) => ({
      live: (state.storage.sql.exec("SELECT x FROM players WHERE id = 'a'").toArray()[0]?.x ?? null) as number | null,
      roster: (state.storage.sql.exec("SELECT x FROM roster WHERE player_id = 'a'").toArray()[0]?.x ?? null) as
        | number
        | null,
    }));

  test("saving positions while a player moves writes their live row only, not the roster", async () => {
    const { stub } = await newMatch(120);
    await standAt(stub, 300, 400);
    await runInDurableObject(stub, (room) => (room as unknown as Internals).flushDirtyPositions());
    expect(await positions(stub)).toEqual({ live: 300, roster: null });
  });

  test("a player who disconnects has their position saved to the roster", async () => {
    const { stub } = await newMatch(120);
    await standAt(stub, 300, 400);
    await runInDurableObject(stub, (room) => (room as unknown as Internals).removeIfDisconnected("a"));
    expect(await positions(stub)).toEqual({ live: null, roster: 300 });
  });

  test("a player the room finds gone after being evicted has their position saved to the roster", async () => {
    const { stub } = await newMatch(120);
    await standAt(stub, 300, 400);
    await runInDurableObject(stub, (room) => (room as unknown as Internals).flushDirtyPositions());
    await evictDurableObject(stub); // no socket survives in these tests, so recovery removes the player
    expect(await positions(stub)).toEqual({ live: null, roster: 300 });
  });
});

describe("starting duels", () => {
  /**
   * Puts players a and b in the same zone, both able to start a fight, then runs the room's encounter check at the
   * current time. Returns how many duels exist and whether a is in one. Reaches into the room because no socket is
   * connected to move players with.
   */
  const meet = (stub: DurableObjectStub<GameRoom>) =>
    runInDurableObject(stub, (room, state) => {
      const internals = room as unknown as {
        db: GameRoom["db"];
        state: Map<string, ReturnType<typeof createLivePlayer>>;
        startDueEncounters(now: number): void;
      };
      const now = Date.now();
      for (const id of ["a", "b"]) {
        const row = {
          id,
          username: `Name-${id}`,
          x: 0,
          y: 0,
          currentZoneId: "hall",
          battleId: null,
          battleCooldownUntil: 0,
        };
        internals.db.insert(playersTable).values(row).run();
        internals.state.set(id, { ...createLivePlayer(row, now), zoneArmed: true, zoneEnteredAt: now });
      }
      internals.startDueEncounters(now);
      return {
        battles: state.storage.sql.exec("SELECT COUNT(*) AS n FROM battles").toArray()[0].n as number,
        aInDuel: internals.state.get("a")?.battleId != null,
      };
    });

  test("two players who meet while there is time left fight", async () => {
    const { stub } = await newMatch(1);
    clock.advance(30_000);
    expect(await meet(stub)).toEqual({ battles: 1, aInDuel: true });
  });

  test("no duel starts once the time limit has passed, so a match cannot be held open past it", async () => {
    const { stub } = await newMatch(1);
    clock.advance(61_000);
    expect(await meet(stub)).toEqual({ battles: 0, aInDuel: false });
  });
});
