/**
 * Fleeing, and dropping out of a duel and resuming it, against a real Worker.
 * Part of the duel suites; see `support/battle-suite.ts` for the shared setup. A round is `ROUND` ms here.
 */
import { describe, expect, test } from "bun:test";
import { expectConsistentRounds, ROUND, useBattleServer } from "./support/battle-suite";
import { sleep, waitUntil } from "./support/client";

const battle = useBattleServer();
const { joinTogether, meetInTavern } = battle;

describe("fleeing", () => {
  test("a player who flees makes no attack that round, still takes the opponent's attack, then leaves the duel; nobody is eliminated", async () => {
    const [a, b, c] = await joinTogether(["alice6", "bob6", "cara6"]);
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    const started = await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    a.chooseAction("FLEE");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 10_000);
    await b.waitFor("BATTLE_ENDED", undefined, 10_000);

    const round = a.all("ROUND_RESOLVED")[0].round;
    expect(round.actions).toEqual({ alice6: "FLEE", bob6: "ATTACK" });
    expect(round.attacks.map((x) => x.attackerId)).toEqual(["bob6"]); // Alice did not attack, Bob did
    expect(round.attacks[0].defenderId).toBe("alice6");
    expect(round.fledIds).toEqual(["alice6"]);
    expectConsistentRounds(started.battle, [round]);
    expect(end).toMatchObject({ outcome: "fled", loserId: null, fledIds: ["alice6"] });
    expect(a.all("ROUND_RESOLVED")).toHaveLength(1);

    // Nobody is out: both are still in the match and alive.
    await sleep(500);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
    expect(a.isOpen && b.isOpen).toBe(true);
    expect(c.all("PLAYER_LEFT")).toHaveLength(0);
  }, 60_000);

  test("both players fleeing ends the duel with no attacks and no loser", async () => {
    const { a, b } = await meetInTavern("alice7", "bob7");
    await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    a.chooseAction("FLEE");
    b.chooseAction("FLEE");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 10_000);
    expect(end.outcome).toBe("fled");
    expect(end.loserId).toBeNull();
    expect(end.fledIds.sort()).toEqual(["alice7", "bob7"]);
    const round = a.all("ROUND_RESOLVED")[0].round;
    expect(round.attacks).toHaveLength(0);
    await sleep(300);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
  }, 60_000);
});

describe("dropping out of a duel", () => {
  test("a player who drops mid-duel stays in it, gets the duel back on reconnect, and the duel carries on", async () => {
    const { a, b } = await meetInTavern("alice8", "bob8");
    const started = await a.waitFor("BATTLE_STARTED");
    const mark = a.mark();

    await b.close();
    await sleep(100);
    // The opponent is not told they left: the duel is still going.
    expect(a.all("PLAYER_LEFT", mark)).toHaveLength(0);

    const roomBefore = b.roomId;
    const mark2 = b.mark();
    await b.reconnect();
    expect(b.roomId).toBe(roomBefore);
    const sync = b.all("SYNC_STATE", mark2)[0];
    expect(sync.battle).toMatchObject({ id: started.battle.id, status: "ACTIVE" });
    expect(sync.battle!.fighters).toEqual(started.battle.fighters);

    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    await waitUntil(() => b.all("BATTLE_ENDED", mark2).length > 0, 5_000, "the resumed player to see the result");
    expect(b.all("BATTLE_ENDED", mark2)[0].loserId).toBe(end.loserId);
  }, 60_000);

  test("a player who drops and never comes back still plays the duel out with the default Attack", async () => {
    const { a, b } = await meetInTavern("alice9", "bob9");
    await a.waitFor("BATTLE_STARTED");
    await b.close();
    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    expect(end.outcome).toBe("defeat");
    expect(a.all("ROUND_RESOLVED").every((m) => m.round.actions.bob9 === "ATTACK")).toBe(true);
  }, 60_000);
});
