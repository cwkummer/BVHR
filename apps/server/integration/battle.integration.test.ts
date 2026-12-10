/**
 * Encounters and live duels against a real Worker, Durable Object and D1. A duel is played round by round: each
 * round both players choose Attack or Flee (no choice attacks) and the room resolves it when the round's time is
 * up. The test server shortens the round to `ROUND_MS`. There are no rewards for winning a duel.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { BattleState, DuelRound } from "shared/protocol";
import { GameClient, sleep, waitUntil } from "./support/client";
import { startServer, type TestServer } from "./support/server";

/** A round long enough for a scripted client to act within it. */
const ROUND = 800;

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

const ids = [
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].flatMap((n) => [`alice${n}`, `bob${n}`, `cara${n}`]),
  "rema", "remb", "remc", "fleea", "fleeb", "gracea", "graceb"
];

beforeAll(async () => {
  server = await startServer(ids.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })), {
    vars: { DUEL_ROUND_MS: String(ROUND) }
  });
}, 120_000);

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(200);
});

afterAll(async () => {
  await server?.stop();
});

/** Queues the players together (they become one match), returning their clients in order. */
async function joinTogether(userIds: string[], stats: Parameters<typeof GameClient.joinMatch>[2] = {}) {
  const joined = await GameClient.joinMatch(server, userIds, stats);
  joined.forEach(track);
  return joined;
}

/** Joins two players and walks the first, then the second, into the tavern. */
async function meetInTavern(first: string, second: string, stats: Parameters<typeof GameClient.joinMatch>[2] = {}) {
  const [a, b] = await joinTogether([first, second], stats);
  await a.walkInto("tavern");
  await b.walkInto("tavern");
  return { a, b };
}

/** Checks that a duel's rounds add up: damage, remaining HP, the +1 armor bonus and that nothing follows the end. */
function expectConsistentRounds(battle: Pick<BattleState, "fighters">, rounds: DuelRound[]) {
  const byId = new Map(battle.fighters.map((f) => [f.id, f]));
  const hp = new Map(battle.fighters.map((f) => [f.id, f.maxHpHalf]));
  rounds.forEach((round, i) => {
    expect(round.round).toBe(i + 1);
    for (const atk of round.attacks) {
      const attacker = byId.get(atk.attackerId)!;
      const defender = byId.get(atk.defenderId)!;
      // Whoever chose Flee makes no attack.
      expect(round.actions[atk.attackerId]).toBe("ATTACK");
      const bonus = defender.armorBonus >= 3 ? 1 : 0;
      expect(atk.attackBonus).toBe(bonus);
      expect(atk.attackTotal).toBe(atk.attackRoll + attacker.attack + attacker.weaponBonus + bonus);
      expect(atk.defenseTotal).toBe(atk.defenseRoll + defender.defense + defender.armorBonus);
      expect(atk.damageHalf).toBe(Math.max(0, 2 * (atk.attackTotal - atk.defenseTotal) - defender.drHalf));
      hp.set(defender.id, hp.get(defender.id)! - atk.damageHalf);
      expect(atk.defenderHpHalf).toBe(hp.get(defender.id)!);
    }
  });
}

describe("encounters", () => {
  test("a lone player in a building starts nothing; a second player entering starts a duel with the stats chosen for this game", async () => {
    const [a, b] = await joinTogether(["alice1", "bob1"], { alice1: { attack: 3, defense: 4, stamina: 5 } });
    await a.walkInto("tavern");
    await sleep(1_000);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);

    await b.walkInto("tavern");
    const forA = await a.waitFor("BATTLE_STARTED");
    const forB = await b.waitFor("BATTLE_STARTED");
    expect(forA.battle.id).toBe(forB.battle.id);
    expect(forA.battle).toMatchObject({ zoneId: "tavern", status: "ACTIVE", round: 1, roundMs: ROUND, rounds: [], myAction: null });
    expect(forA.battle.player1Id).toBe("bob1"); // the player who walked in is listed first
    expect(forA.battle.fighters.map((f) => f.id)).toEqual(["bob1", "alice1"]);
    // Bob chose 5/4/3 (HP 19, DR 0.5); Alice chose 3/4/5 (HP 25, DR 1.5). Neither has gear.
    expect(forA.battle.fighters[0]).toMatchObject({ attack: 5, defense: 4, stamina: 3, maxHpHalf: 38, drHalf: 1 });
    expect(forA.battle.fighters[1]).toMatchObject({ attack: 3, defense: 4, stamina: 5, maxHpHalf: 50, drHalf: 3 });
    expect(forB.battle.fighters).toEqual(forA.battle.fighters);
  });

  test("players in different buildings do not fight", async () => {
    const [a, b] = await joinTogether(["alice2", "bob2"]);
    await a.walkInto("tavern");
    await b.walkInto("bank");
    await sleep(2_000);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);
    expect(b.all("BATTLE_STARTED")).toHaveLength(0);
  });
});

describe("rounds", () => {
  test("with no choices both attack by default, round after round, until one is defeated; nothing is rewarded", async () => {
    const { a, b } = await meetInTavern("alice3", "bob3");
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
    const cols = (server.db.query("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).not.toContain("xp");
    expect(cols).not.toContain("gold");
    expect(server.db.query("SELECT name FROM sqlite_master WHERE name = 'reward_claims'").all()).toHaveLength(0);
  }, 60_000);

  test("the last choice made before the round ends is the one that counts", async () => {
    const { a, b } = await meetInTavern("alice4", "bob4");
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
    const { a, b } = await meetInTavern("alice5", "bob5");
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
    const { a, b } = await meetInTavern("gracea", "graceb");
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
