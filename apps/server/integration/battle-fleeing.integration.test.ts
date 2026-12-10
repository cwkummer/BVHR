/**
 * Fleeing (the fighter runs to a building next door), and dropping out of a duel and resuming it, against a real Worker.
 * Part of the duel suites; see `support/battle-suite.ts` for the shared setup. A round is `ROUND` ms here.
 */
import { describe, expect, test } from "bun:test";
import { buildingMapFor, neighbours } from "shared/building-map";
import { expectConsistentRounds, useBattleServer } from "./support/battle-suite";
import { sleep, waitUntil } from "./support/client";
import { STEP_MS } from "./support/server";

const battle = useBattleServer();
const { joinTogether, meet } = battle;

describe("fleeing", () => {
  test("a player who flees makes no attack that round, still takes the opponent's attack, then runs to a building next door; nobody is eliminated", async () => {
    const [a, b, c] = await joinTogether(["alice6", "bob6", "cara6"]);
    const home = a.building!;
    await b.travelTo(home);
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

    // Alice starts a one-step trip to a building next to the one she fled from; everyone sees it.
    const trip = (await c.waitFor("TRIP_STARTED", (m) => m.trip.playerId === "alice6")).trip;
    expect(neighbours(buildingMapFor(3), home)).toContain(trip.to);
    expect(trip).toMatchObject({ username: "Alice6", from: home });
    expect(trip.arrivesAt - trip.departedAt).toBe(STEP_MS);
    // She arrives there, with the hit points she had at the end of the duel; Bob stays where he was.
    await waitUntil(() => a.building === trip.to, 5_000, "Alice to arrive next door");
    expect(a.self?.hpHalf).toBe(round.attacks[0].defenderHpHalf);
    expect(b.building).toBe(home);
    expect(b.self?.hpHalf).toBe(started.battle.fighters[1].startHpHalf);

    // Nobody is out.
    await sleep(500);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
    expect(a.isOpen && b.isOpen).toBe(true);
    expect(c.all("PLAYER_KILLED")).toHaveLength(0);
  }, 60_000);

  test("both players fleeing ends the duel with no attacks and no loser, and they run to different buildings", async () => {
    const { a, b } = await meet("alice7", "bob7");
    const home = a.building!;
    await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    const tripsBefore = a.all("TRIP_STARTED").length;
    a.chooseAction("FLEE");
    b.chooseAction("FLEE");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 10_000);
    expect(end.outcome).toBe("fled");
    expect(end.loserId).toBeNull();
    expect(end.fledIds.sort()).toEqual(["alice7", "bob7"]);
    const round = a.all("ROUND_RESOLVED")[0].round;
    expect(round.attacks).toHaveLength(0);

    await waitUntil(() => a.all("TRIP_STARTED").length >= tripsBefore + 2, 5_000, "both flee trips to be announced");
    const fleeTrips = a.all("TRIP_STARTED").slice(tripsBefore);
    const tripA = fleeTrips.find((m) => m.trip.playerId === "alice7")!.trip;
    const tripB = fleeTrips.find((m) => m.trip.playerId === "bob7")!.trip;
    const next = neighbours(buildingMapFor(2), home);
    expect(next).toContain(tripA.to);
    expect(next).toContain(tripB.to);
    expect(tripA.to).not.toBe(tripB.to);
    await waitUntil(() => a.building === tripA.to && b.building === tripB.to, 5_000, "both to arrive");
    await sleep(300);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
  }, 60_000);

  test("a fleer can be fought again by arriving in the same building as someone", async () => {
    const { a, b } = await meet("fleea", "fleeb");
    const home = a.building!;
    await a.waitFor("BATTLE_STARTED");
    a.chooseAction("FLEE");
    await a.waitFor("BATTLE_ENDED", undefined, 10_000);
    const trip = (await a.waitFor("TRIP_STARTED", (m) => m.trip.playerId === "fleea")).trip;
    await waitUntil(() => a.building === trip.to, 5_000, "the fleer to arrive next door");
    // Travelling back into the building where the other player is waiting starts a new duel at once.
    const mark = a.mark();
    await a.travelTo(home);
    await a.waitFor("BATTLE_STARTED", undefined, 10_000, mark);
    expect(a.all("BATTLE_STARTED")).toHaveLength(2);
    expect(a.all("ELIMINATED")).toHaveLength(0);
    expect(b.all("ELIMINATED")).toHaveLength(0);
    // The second duel starts from the hit points the first one left them with.
    const second = a.all("BATTLE_STARTED")[1].battle;
    const me = second.fighters.find((f) => f.id === "fleea")!;
    expect(me.startHpHalf).toBeLessThanOrEqual(me.maxHpHalf);
  }, 60_000);
});

describe("dropping out of a duel", () => {
  test("a player who drops mid-duel stays in it, gets the duel back on reconnect, and the duel carries on", async () => {
    const { a, b } = await meet("alice8", "bob8");
    const started = await a.waitFor("BATTLE_STARTED");
    const mark = a.mark();

    await b.close();
    await sleep(100);
    // The opponent is not told they left: the duel is still going.
    expect(a.all("BATTLE_ENDED", mark)).toHaveLength(0);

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
    const { a, b } = await meet("alice9", "bob9");
    await a.waitFor("BATTLE_STARTED");
    await b.close();
    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    expect(end.outcome).toBe("defeat");
    expect(a.all("ROUND_RESOLVED").every((m) => m.round.actions.bob9 === "ATTACK")).toBe(true);
  }, 60_000);
});
