import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, test } from "vitest";
import { roster } from "../src/db/do-schema";
import {
  absentPlayers,
  dueArrivals,
  dueBattleIds,
  insideAnyBuilding,
  insideBuildings,
  nextArrival,
  nextRoundEnd,
  playerRow,
  ROSTER_SQL,
  travellers,
} from "../src/room/queries";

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
      insideBuildings: [ROSTER_SQL.insideBuildings(2), [1, 2]],
      insideAny: [ROSTER_SQL.insideAnyBuilding, []],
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
  expect(plans.insideBuildings).toContain("idx_roster_waiting");
  expect(plans.insideAny).toContain("idx_roster_waiting");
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
    expect(byId(insideAnyBuilding(sql))).toEqual(byId(alive.filter((r) => r.travelTo === null)));
    expect(byId(insideBuildings(sql, [2, 7]))).toEqual(
      byId(alive.filter((r) => r.travelTo === null && [2, 7].includes(r.buildingId))),
    );
    expect(insideBuildings(sql, [])).toEqual([]);
    expect(dueArrivals(sql, 499).map((r) => r.playerId)).toEqual([]);
    // Together: by player id (not in the order the rows were written in, which is b first).
    expect(dueArrivals(sql, 500).map((r) => r.playerId)).toEqual(["a", "b"]);
    sql.exec("UPDATE roster SET arrives_at = 300 WHERE player_id = 'b'");
    expect(dueArrivals(sql, 400).map((r) => r.playerId)).toEqual(["b"]);
    expect(dueArrivals(sql, 900).map((r) => r.playerId)).toEqual(["b", "a"]); // in the order they arrive
    expect(nextArrival(sql)).toBe(300);
    sql.exec("UPDATE roster SET arrives_at = 500 WHERE player_id = 'b'");
    expect(nextArrival(sql)).toBe(500);
    for (const r of all) expect(playerRow(sql, r.playerId)).toEqual(r);
    expect(playerRow(sql, "nobody")).toBeUndefined();
    // A duel's player has a duel id and hit points; a player who has connected has a boolean flag.
    expect(playerRow(sql, "d")).toMatchObject({ battleId: "x", hpHalf: 17, hasConnected: false });
    expect(playerRow(sql, "c")).toMatchObject({ hasConnected: true });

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
