/**
 * Duels and live rounds against a real Worker: who fights, the stats chosen for the game, default Attack,
 * the last choice counting, and late choices (the grace period).
 * Part of the duel suites; see `support/battle-suite.ts` for the shared setup. A round is `ROUND` ms here.
 */
import { describe, expect, test } from "bun:test";
import { expectConsistentRounds, ROUND, useBattleServer } from "./support/battle-suite";
import { sleep } from "./support/client";

const battle = useBattleServer();
const { joinTogether, meet } = battle;

describe("meeting", () => {
  test("a lone player in a building starts nothing; a second player arriving starts a duel with the stats chosen for this game", async () => {
    const [a, b] = await joinTogether(["alice1", "bob1"], { alice1: { attack: 3, defense: 4, stamina: 5 } });
    await sleep(1_000);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);

    await b.travelTo(a.building!);
    const forA = await a.waitFor("BATTLE_STARTED");
    const forB = await b.waitFor("BATTLE_STARTED");
    expect(forA.battle.id).toBe(forB.battle.id);
    expect(forA.battle).toMatchObject({
      buildingId: a.building,
      status: "ACTIVE",
      round: 1,
      roundMs: ROUND,
      rounds: [],
      myAction: null,
    });
    expect(forA.battle.player1Id).toBe("alice1"); // the player who was waiting is listed first
    expect(forA.battle.fighters.map((f) => f.id)).toEqual(["alice1", "bob1"]);
    // Alice chose 3/4/5 (HP 25, DR 1.5); Bob chose 5/4/3 (HP 19, DR 0.5). Neither has gear, and both start at full health.
    expect(forA.battle.fighters[0]).toMatchObject({
      attack: 3,
      defense: 4,
      stamina: 5,
      maxHpHalf: 50,
      startHpHalf: 50,
      drHalf: 3,
    });
    expect(forA.battle.fighters[1]).toMatchObject({
      attack: 5,
      defense: 4,
      stamina: 3,
      maxHpHalf: 38,
      startHpHalf: 38,
      drHalf: 1,
    });
    expect(forB.battle.fighters).toEqual(forA.battle.fighters);
  });

  test("players in different buildings do not fight", async () => {
    const [a, b] = await joinTogether(["alice2", "bob2"]);
    // A building neither of them is in, then a second one: still nobody together.
    const free = [0, 1, 2, 3, 4, 5, 6, 7].filter((n) => n !== a.building && n !== b.building);
    await a.travelTo(free[0]);
    await b.travelTo(free[1]);
    await sleep(1_500);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);
    expect(b.all("BATTLE_STARTED")).toHaveLength(0);
  });
});

describe("rounds", () => {
  test("with no choices both attack by default, round after round, until one is defeated; nothing is rewarded", async () => {
    const { a, b } = await meet("alice3", "bob3");
    const started = await a.waitFor("BATTLE_STARTED");
    const beganAt = Date.now();
    const endA = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    const endB = await b.waitFor("BATTLE_ENDED", undefined, 30_000);

    const resolved = a.all("ROUND_RESOLVED");
    const rounds = resolved.map((m) => m.round);
    expect(rounds.length).toBeGreaterThan(1);
    // The room waits out each round: the duel takes about one round length per round.
    expect(Date.now() - beganAt).toBeGreaterThanOrEqual((rounds.length - 1) * ROUND - 150);
    for (const r of rounds) expect(r.actions).toEqual({ alice3: "ATTACK", bob3: "ATTACK" });
    expectConsistentRounds(started.battle, rounds);
    // Every round but the last announces the next one, which starts when the previous ended.
    resolved.slice(0, -1).forEach((m, i) => expect(m.next).toMatchObject({ round: i + 2 }));
    expect(resolved.at(-1)!.next).toBeNull();
    for (let i = 1; i < resolved.length; i++) {
      expect(resolved[i].next === null || resolved[i].next!.startedAt >= resolved[i - 1].next!.endsAt).toBe(true);
    }

    expect(endA.outcome).toBe("defeat");
    expect(endA.loserId).not.toBeNull();
    expect(endA.fledIds).toEqual([]);
    expect(endB).toMatchObject({ outcome: "defeat", loserId: endA.loserId });
    expect(endA.participantIds.sort()).toEqual(["alice3", "bob3"]);
    expect(rounds.at(-1)!.attacks.at(-1)!.defenderId).toBe(endA.loserId!);
    expect(rounds.at(-1)!.attacks.at(-1)!.defenderHpHalf).toBeLessThanOrEqual(0);
    expect(Object.keys(endA).sort()).toEqual(["fledIds", "log", "loserId", "outcome", "participantIds", "type"]);
    // No reward columns or tables exist.
    const cols = (battle.server.db.query("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).not.toContain("xp");
    expect(cols).not.toContain("gold");
    expect(battle.server.db.query("SELECT name FROM sqlite_master WHERE name = 'reward_claims'").all()).toHaveLength(0);
  }, 60_000);

  test("the last choice made before the round ends is the one that counts", async () => {
    const { a, b } = await meet("alice4", "bob4");
    await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    a.chooseAction("FLEE");
    a.chooseAction("ATTACK"); // changed their mind
    await a.waitFor("ROUND_RESOLVED");
    const first = a.all("ROUND_RESOLVED")[0];
    expect(first.round.actions.alice4).toBe("ATTACK");
    expect(first.round.fledIds).toEqual([]);
  }, 60_000);

  test("a late or wrong-round choice is ignored", async () => {
    const { a, b } = await meet("alice5", "bob5");
    const started = await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    // For a round that is not the current one, and for a battle that does not exist.
    a.send({ type: "DUEL_ACTION", battleId: started.battle.id, round: 2, action: "FLEE" });
    a.send({ type: "DUEL_ACTION", battleId: "nope", round: 1, action: "FLEE" });
    await a.waitFor("ROUND_RESOLVED");
    expect(a.all("ROUND_RESOLVED")[0].round.actions.alice5).toBe("ATTACK");
    // After the round resolved, a choice for it is too late.
    a.send({ type: "DUEL_ACTION", battleId: started.battle.id, round: 1, action: "FLEE" });
    await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    expect(a.all("ROUND_RESOLVED").every((m) => m.round.fledIds.length === 0)).toBe(true);
  }, 60_000);
});

describe("the grace period", () => {
  test("a choice that arrives just after the timer ran out still counts, until the grace period ends", async () => {
    const { a, b } = await meet("gracea", "graceb");
    const started = await a.waitFor("BATTLE_STARTED");
    await b.waitFor("BATTLE_STARTED");
    // 80 ms after the round's end (the grace period is 250 ms): late for the timer, but in time for the room.
    await sleep(Math.max(0, started.battle.roundEndsAt - Date.now()) + 80);
    a.send({ type: "DUEL_ACTION", battleId: started.battle.id, round: 1, action: "FLEE" });
    const first = await a.waitFor("ROUND_RESOLVED");
    expect(first.round.actions.gracea).toBe("FLEE");
    // The next round starts when this one was resolved (after the grace period), not when the timer ran out.
    const resolvedAfterEnd = first.serverNow - started.battle.roundEndsAt;
    expect(resolvedAfterEnd).toBeGreaterThanOrEqual(240);
  }, 60_000);
});
