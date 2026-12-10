import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, test } from "vitest";
import {
  absentPlayers,
  dueArrivals,
  insideAnyBuilding,
  insideBuildings,
  nextArrival,
  playerRow,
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

test("room queries use the roster indexes instead of scanning the table", async () => {
  const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName("plan-queries"));
  await stub.initMatch({
    matchId: "plan-queries",
    region: "na",
    players: [player("a"), player("b")],
    maxMinutes: 5,
  } as never);
  const plans = await runInDurableObject(stub, async (_room, state) => {
    const db = drizzle(state.storage);
    const queries = {
      travellers: travellers(db),
      dueArrivals: dueArrivals(db, 1),
      nextArrival: nextArrival(db),
      absent: absentPlayers(db),
      insideBuildings: insideBuildings(db, [1, 2]),
      insideAny: insideAnyBuilding(db),
      player: playerRow(db, "a"),
    };
    const out: Record<string, string> = {};
    for (const [name, query] of Object.entries(queries)) {
      const { sql, params } = query.toSQL();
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
