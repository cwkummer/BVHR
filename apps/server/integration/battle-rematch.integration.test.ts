/**
 * Rematch rules: the loser is out, the winner fights on, and a player who fled can be fought again.
 * Part of the duel suites; see `support/battle-suite.ts` for the shared setup. A round is `ROUND` ms here.
 */
import { describe, expect, test } from "bun:test";
import { ROUND, useBattleServer } from "./support/battle-suite";
import { sleep } from "./support/client";

const battle = useBattleServer();
const { joinTogether, meetInTavern } = battle;

describe("rematches", () => {
  test("after a duel the eliminated player is out; the winner stays and fights the next player", async () => {
    const [a, b, c] = await joinTogether(["rema", "remb", "remc"]);
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    const winner = end.loserId === "rema" ? b : a;
    const loser = winner === a ? b : a;

    // The loser is out of the match (no spectating); the winner and the newcomer are the two left.
    const out = await loser.waitFor("ELIMINATED");
    expect(out).toMatchObject({ place: 3, playersTotal: 3 });
    expect(winner.all("ELIMINATED")).toHaveLength(0);
    expect(c.all("PLAYER_LEFT").map((m) => m.playerId)).toEqual([loser.userId]);

    // Past the 3s post-duel immunity the winner fights whoever walks in next.
    await sleep(3_200);
    await c.walkInto("tavern");
    const started = await c.waitFor("BATTLE_STARTED");
    expect([started.battle.player1Id, started.battle.player2Id].sort()).toEqual([winner.userId, "remc"].sort());
    await c.waitFor("GAME_OVER", undefined, 60_000);
  }, 120_000);

  test("a player who flees is not eliminated and can be fought again after leaving and re-entering the building", async () => {
    const { a, b } = await meetInTavern("fleea", "fleeb");
    await a.waitFor("BATTLE_STARTED");
    a.chooseAction("FLEE");
    await a.waitFor("BATTLE_ENDED", undefined, 10_000);
    await sleep(3_300); // past the post-duel immunity
    // A duel starts when someone enters a building, so one of them steps out and in again.
    await b.walkInto("bank");
    await b.walkInto("tavern");
    await a.waitFor("BATTLE_STARTED", undefined, 10_000, a.all("BATTLE_STARTED").length);
    expect(a.all("BATTLE_STARTED")).toHaveLength(2);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
  }, 60_000);
});
