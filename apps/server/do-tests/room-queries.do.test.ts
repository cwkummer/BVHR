import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, test } from "vitest";
import { type BattleRow, battles, roster } from "../src/db/do-schema";
import {
  absentPlayers,
  battleById,
  battleForAction,
  completeArrival,
  connect,
  deleteBattle,
  dueArrivals,
  dueBattleIds,
  eliminate,
  insertBattle,
  insideAnyBuilding,
  insideBuildings,
  leaveDuel,
  markAbsent,
  nextArrival,
  nextRound,
  nextRoundEnd,
  playerRow,
  ROSTER_SQL,
  setAction,
  setBattle,
  startTrip,
  travellers,
} from "../src/room/queries";
import { RosterCache } from "../src/room/roster-cache";

const player = (id: string) => ({
  id,
  username: id,
  attack: 5,
  defense: 4,
  stamina: 3,
  weaponBonus: 0,
  armorBonus: 0,
});

/** A room with players in every state the queries tell apart. */
async function roomWithPlayers(name: string) {
  const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(name));
  await stub.initMatch({
    matchId: name,
    region: "na",
    // b is rostered before a, so the order of ids differs from the order the rows were written in.
    players: ["b", "a", "c", "d", "e"].map(player),
    maxMinutes: 5,
  } as never);
  return stub;
}

test("the room's hand-written queries use the roster indexes instead of scanning the table", async () => {
  const stub = await roomWithPlayers("plan-queries");
  const plans = await runInDurableObject(stub, async (_room, state) => {
    const queries: Record<string, [string, unknown[]]> = {
      travellers: [ROSTER_SQL.travellers, []],
      dueArrivals: [ROSTER_SQL.dueArrivals, [1]],
      nextArrival: [ROSTER_SQL.nextArrival, []],
      absent: [ROSTER_SQL.absentPlayers, []],
      player: [ROSTER_SQL.playerRow, ["a"]],
    };
    const out: Record<string, string> = {};
    for (const [name, [sql, params]] of Object.entries(queries)) {
      out[name] = state.storage.sql
        .exec(`EXPLAIN QUERY PLAN ${sql}`, ...(params as never[]))
        .toArray()
        .map((r) => r.detail)
        .join(" | ");
    }
    return out;
  });
  expect(plans.travellers).toContain("idx_roster_trips");
  expect(plans.dueArrivals).toContain("idx_roster_trips");
  expect(plans.nextArrival).toContain("idx_roster_trips");
  expect(plans.absent).toContain("idx_roster_absent");
  expect(plans.player).toContain("sqlite_autoindex_roster_1");
});

test("the hand-written queries return exactly what the query builder's rows say", async () => {
  const stub = await roomWithPlayers("rows-queries");
  await runInDurableObject(stub, async (_room, state) => {
    const sql = state.storage.sql;
    // a and b are on trips that arrive together (at 500), c is inside building 2 and away, d is inside
    // building 2 in a duel, e is out of the match.
    sql.exec(
      "UPDATE roster SET travel_to = 3, departed_at = 100, arrives_at = 500, absent_since = NULL WHERE player_id = 'a'",
    );
    sql.exec(
      "UPDATE roster SET travel_to = 1, departed_at = 100, arrives_at = 500, absent_since = NULL WHERE player_id = 'b'",
    );
    sql.exec(
      "UPDATE roster SET building_id = 2, arrived_at = 50, absent_since = 40, has_connected = 1, travel_to = NULL WHERE player_id = 'c'",
    );
    sql.exec(
      "UPDATE roster SET building_id = 2, arrived_at = 60, absent_since = NULL, battle_id = 'x', hp_half = 17, travel_to = NULL WHERE player_id = 'd'",
    );
    sql.exec("UPDATE roster SET place = 5, eliminated_at = 9, absent_since = 1, travel_to = 4 WHERE player_id = 'e'");

    const all = drizzle(state.storage).select().from(roster).all();
    const byId = (rows: { playerId: string }[]) => [...rows].sort((x, y) => x.playerId.localeCompare(y.playerId));
    const alive = all.filter((r) => r.place === null);

    expect(byId(travellers(sql))).toEqual(byId(alive.filter((r) => r.travelTo !== null)));
    expect(byId(absentPlayers(sql))).toEqual(byId(alive.filter((r) => r.absentSince !== null)));
    expect(byId(insideAnyBuilding(sql, new RosterCache()))).toEqual(byId(alive.filter((r) => r.travelTo === null)));
    expect(byId(insideBuildings(sql, new RosterCache(), [2, 7]))).toEqual(
      byId(alive.filter((r) => r.travelTo === null && [2, 7].includes(r.buildingId))),
    );
    expect(insideBuildings(sql, new RosterCache(), [])).toEqual([]);
    expect(dueArrivals(sql, 499).map((r) => r.playerId)).toEqual([]);
    // Together: by player id (not in the order the rows were written in, which is b first).
    expect(dueArrivals(sql, 500).map((r) => r.playerId)).toEqual(["a", "b"]);
    sql.exec("UPDATE roster SET arrives_at = 300 WHERE player_id = 'b'");
    expect(dueArrivals(sql, 400).map((r) => r.playerId)).toEqual(["b"]);
    expect(dueArrivals(sql, 900).map((r) => r.playerId)).toEqual(["b", "a"]); // in the order they arrive
    expect(nextArrival(sql)).toBe(300);
    sql.exec("UPDATE roster SET arrives_at = 500 WHERE player_id = 'b'");
    expect(nextArrival(sql)).toBe(500);
    for (const r of all) expect(playerRow(sql, new RosterCache(), r.playerId)).toEqual(r);
    expect(playerRow(sql, new RosterCache(), "nobody")).toBeUndefined();
    // A duel's player has a duel id and hit points; a player who has connected has a boolean flag.
    expect(playerRow(sql, new RosterCache(), "d")).toMatchObject({ battleId: "x", hpHalf: 17, hasConnected: false });
    expect(playerRow(sql, new RosterCache(), "c")).toMatchObject({ hasConnected: true });

    // Duels: two active ones with different deadlines, and one that is over.
    const duel = (id: string, endsAt: number, status: string) =>
      sql.exec(
        "INSERT INTO battles (id, building_id, player1_id, player2_id, fighters_json, rounds_json, round, round_started_at, round_ends_at, hp1_half, hp2_half, status) VALUES (?, 1, 'a', 'b', '[]', '[]', 1, 0, ?, 10, 10, ?)",
        id,
        endsAt,
        status,
      );
    expect(nextRoundEnd(sql)).toBeNull();
    duel("late", 900, "ACTIVE");
    duel("soon", 400, "ACTIVE");
    duel("over", 100, "ENDED");
    expect(nextRoundEnd(sql)).toBe(400);
    expect(dueBattleIds(sql, 399)).toEqual([]);
    expect(dueBattleIds(sql, 400)).toEqual(["soon"]);
    expect(dueBattleIds(sql, 1_000).sort()).toEqual(["late", "soon"]);
  });
});

const battle = (id: string, over: Partial<BattleRow> = {}): BattleRow => ({
  id,
  buildingId: 2,
  player1Id: "a",
  player2Id: "b",
  fightersJson: '[{"id":"a"},{"id":"b"}]',
  roundsJson: "[]",
  round: 1,
  roundStartedAt: 100,
  roundEndsAt: 400,
  hp1Half: 10,
  hp2Half: 9,
  action1: null,
  action2: null,
  status: "ACTIVE",
  ...over,
});

/** Everything the room stores, in a fixed order, to compare two rooms after the same change. */
const dump = (sql: SqlStorage) => ({
  roster: sql.exec("SELECT * FROM roster ORDER BY player_id").toArray(),
  battles: sql.exec("SELECT * FROM battles ORDER BY id").toArray(),
});

/**
 * Each write is made twice, on two rooms that start the same: once by the hand-written SQL and once by the query
 * builder statement it replaces. The two rooms must end up with the same rows.
 */
test("the hand-written writes leave the same rows as the query builder statements they replace", async () => {
  const mine = await roomWithPlayers("writes-mine");
  const reference = await roomWithPlayers("writes-reference");
  const seed = (sql: SqlStorage) => {
    // A new room starts players in random buildings at the time it was made: make the two rooms the same.
    sql.exec("UPDATE roster SET absent_since = NULL, building_id = 0, arrived_at = 0");
    sql.exec(
      "UPDATE roster SET building_id = 2, travel_to = NULL, arrived_at = 50, battle_id = 'x1' WHERE player_id IN ('a','b')",
    );
    sql.exec("UPDATE roster SET travel_to = 3, departed_at = 100, arrives_at = 500 WHERE player_id = 'c'");
    sql.exec("UPDATE roster SET absent_since = 77 WHERE player_id = 'd'");
    sql.exec("UPDATE roster SET place = 5, eliminated_at = 9 WHERE player_id = 'e'");
    sql.exec("DELETE FROM battles");
  };
  const run = async (stub: typeof mine, how: "raw" | "builder") =>
    runInDurableObject(stub, async (_room, state) => {
      const sql = state.storage.sql;
      const db = drizzle(state.storage);
      seed(sql);
      const cache = new RosterCache();
      const ids = ["a", "b", "c", "d", "e"];
      for (const id of ids) playerRow(sql, cache, id); // every row is cached before the changes begin
      insideAnyBuilding(sql, cache); // and the cache now holds the whole roster, which the pairing questions use
      const out: Record<string, unknown> = {};
      const step = (name: string, raw: () => void, builder: () => void) => {
        (how === "raw" ? raw : builder)();
        out[name] = dump(sql);
        // The cache has followed every change the same way the database did.
        if (how === "raw") {
          for (const id of ids) expect(cache.get(id), `${name}: ${id}`).toEqual(playerRow(sql, new RosterCache(), id));
          // Who is inside which building, asked of the complete cache, is what the database says.
          const byId = (rows: { playerId: string }[]) => [...rows].sort((x, y) => x.playerId.localeCompare(y.playerId));
          const fresh = () => new RosterCache();
          expect(byId(insideAnyBuilding(sql, cache)), `${name}: inside`).toEqual(byId(insideAnyBuilding(sql, fresh())));
          expect(byId(insideBuildings(sql, cache, [0, 2, 3])), `${name}: buildings`).toEqual(
            byId(insideBuildings(sql, fresh(), [0, 2, 3])),
          );
        }
      };

      step(
        "insert duel",
        () => insertBattle(sql, battle("x1")),
        () => db.insert(battles).values(battle("x1")).run(),
      );
      step(
        "insert a second duel",
        () => insertBattle(sql, battle("x2", { buildingId: 3, roundEndsAt: 900 })),
        () =>
          db
            .insert(battles)
            .values(battle("x2", { buildingId: 3, roundEndsAt: 900 }))
            .run(),
      );
      step(
        "put players in the duel",
        () => {
          setBattle(sql, cache, "c", "x2");
          setBattle(sql, cache, "d", "x2");
        },
        () => {
          db.update(roster).set({ battleId: "x2" }).where(eq(roster.playerId, "c")).run();
          db.update(roster).set({ battleId: "x2" }).where(eq(roster.playerId, "d")).run();
        },
      );
      step(
        "first fighter chooses",
        () => setAction(sql, "x1", true, "FLEE"),
        () => db.update(battles).set({ action1: "FLEE" }).where(eq(battles.id, "x1")).run(),
      );
      step(
        "second fighter chooses",
        () => setAction(sql, "x1", false, "ATTACK"),
        () => db.update(battles).set({ action2: "ATTACK" }).where(eq(battles.id, "x1")).run(),
      );
      step(
        "next round",
        () =>
          nextRound(sql, "x1", {
            roundsJson: '[{"round":1}]',
            round: 2,
            startedAt: 400,
            endsAt: 700,
            hp1Half: 7,
            hp2Half: 5,
          }),
        () =>
          db
            .update(battles)
            .set({
              roundsJson: '[{"round":1}]',
              round: 2,
              roundStartedAt: 400,
              roundEndsAt: 700,
              hp1Half: 7,
              hp2Half: 5,
              action1: null,
              action2: null,
            })
            .where(eq(battles.id, "x1"))
            .run(),
      );
      step(
        "start a trip",
        () => startTrip(sql, cache, "a", 4, 1000, 1300),
        () =>
          db
            .update(roster)
            .set({ travelTo: 4, departedAt: 1000, arrivesAt: 1300 })
            .where(eq(roster.playerId, "a"))
            .run(),
      );
      step(
        "complete a trip",
        () => completeArrival(sql, cache, "c", 3, 500),
        () =>
          db
            .update(roster)
            .set({ buildingId: 3, travelTo: null, arrivedAt: 500 })
            .where(eq(roster.playerId, "c"))
            .run(),
      );
      step(
        "end the duel for a fighter",
        () => leaveDuel(sql, cache, "b", 3),
        () => db.update(roster).set({ battleId: null, hpHalf: 3 }).where(eq(roster.playerId, "b")).run(),
      );
      step(
        "eliminate a player on a trip",
        () => eliminate(sql, cache, "a", 4, 1400),
        () =>
          db
            .update(roster)
            .set({ place: 4, eliminatedAt: 1400, battleId: null, travelTo: null })
            .where(eq(roster.playerId, "a"))
            .run(),
      );
      step(
        "connect",
        () => connect(sql, cache, "d"),
        () => db.update(roster).set({ absentSince: null, hasConnected: true }).where(eq(roster.playerId, "d")).run(),
      );
      step(
        "mark absent: new",
        () => markAbsent(sql, cache, "b", 1500),
        () =>
          db
            .update(roster)
            .set({ absentSince: 1500 })
            .where(and(eq(roster.playerId, "b"), isNull(roster.absentSince), isNull(roster.place)))
            .run(),
      );
      step(
        "mark absent: keeps the earlier time",
        () => markAbsent(sql, cache, "d", 1600),
        () =>
          db
            .update(roster)
            .set({ absentSince: 1600 })
            .where(and(eq(roster.playerId, "d"), isNull(roster.absentSince), isNull(roster.place)))
            .run(),
      );
      step(
        "mark absent: not for a player who is out",
        () => markAbsent(sql, cache, "e", 1700),
        () =>
          db
            .update(roster)
            .set({ absentSince: 1700 })
            .where(and(eq(roster.playerId, "e"), isNull(roster.absentSince), isNull(roster.place)))
            .run(),
      );
      step(
        "delete a duel",
        () => deleteBattle(sql, "x1"),
        () => db.delete(battles).where(eq(battles.id, "x1")).run(),
      );
      return out;
    });

  const a = await run(mine, "raw");
  const b = await run(reference, "builder");
  expect(Object.keys(a)).toHaveLength(15);
  for (const name of Object.keys(b)) expect(a[name], name).toEqual(b[name]);
});

test("the hand-written duel reads return what the query builder's rows say", async () => {
  const stub = await roomWithPlayers("duel-reads");
  await runInDurableObject(stub, async (_room, state) => {
    const sql = state.storage.sql;
    const db = drizzle(state.storage);
    sql.exec("DELETE FROM battles");
    const stored = battle("x1", { action1: "FLEE", roundsJson: '[{"round":1}]', round: 2 });
    insertBattle(sql, stored);
    expect(battleById(sql, "x1")).toEqual(db.select().from(battles).where(eq(battles.id, "x1")).get());
    expect(battleById(sql, "x1")).toEqual(stored);
    expect(battleById(sql, "missing")).toBeUndefined();
    expect(battleForAction(sql, "x1")).toEqual({
      id: "x1",
      status: "ACTIVE",
      round: 2,
      roundEndsAt: 400,
      player1Id: "a",
    });
    expect(battleForAction(sql, "missing")).toBeUndefined();
  });
});

test("a player's row is read from the database once, then from the cache", async () => {
  const stub = await roomWithPlayers("cache-reads");
  await runInDurableObject(stub, async (_room, state) => {
    const sql = state.storage.sql;
    const cache = new RosterCache();
    let reads = 0;
    const counted = {
      exec: (query: string, ...params: never[]) => {
        reads++;
        return sql.exec(query, ...params);
      },
    } as unknown as SqlStorage;
    const first = playerRow(counted, cache, "a");
    expect(playerRow(counted, cache, "a")).toBe(first);
    expect(reads).toBe(1);
    expect(playerRow(counted, cache, "nobody")).toBeUndefined();
    expect(playerRow(counted, cache, "nobody")).toBeUndefined(); // a missing player is looked for each time
    expect(reads).toBe(3);
    cache.clear();
    expect(playerRow(counted, cache, "a")).toEqual(first);
    expect(reads).toBe(4);
  });
});
