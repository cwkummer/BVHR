/**
 * Encounters, duels, rewards and rematch rules against a real Worker, Durable Object and D1. A duel is
 * decided in full when it starts and revealed round by round; the test server shortens the round to
 * `ROUND_MS`. Every test uses its own pair of users so reward assertions are independent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { BattleState } from "shared/protocol";
import { GameClient, post, sleep, waitUntil } from "./support/client";
import { ROUND_MS, startServer, type TestServer } from "./support/server";

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

const ids = ["1", "2", "3", "4", "5", "6", "7", "8"].flatMap((n) => [`alice${n}`, `bob${n}`, `cara${n}`]);

beforeAll(async () => {
  server = await startServer(ids.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })));
}, 120_000);

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(200);
});

afterAll(async () => {
  await server?.stop();
});

const user = (id: string) =>
  server.db.query("SELECT xp, gold FROM users WHERE id = ?").get(id) as { xp: number; gold: number };
const claimsFor = (id: string) =>
  server.db.query("SELECT xp, gold FROM reward_claims WHERE user_id = ?").all(id) as { xp: number; gold: number }[];

/** Queues the players together (they become one match), returning their clients in order. */
async function joinTogether(...userIds: string[]) {
  const joined = await GameClient.joinMatch(server, userIds);
  joined.forEach(track);
  return joined;
}

/** Joins two players and walks the first, then the second, into the tavern. */
async function meetInTavern(first: string, second: string) {
  const [a, b] = await joinTogether(first, second);
  await a.walkInto("tavern");
  await b.walkInto("tavern");
  return { a, b };
}

/** Checks that a duel's recorded rounds add up: damage, remaining HP, the +1 and who won. */
function expectConsistentDuel(battle: BattleState) {
  const { fighters, rounds, winnerId } = battle.reveal;
  const byId = new Map(fighters.map((f) => [f.id, f]));
  const hp = new Map(fighters.map((f) => [f.id, f.maxHpHalf]));
  let defeated: string | null = null;

  expect(rounds.length).toBeGreaterThan(0);
  expect(battle.endsAt - battle.startedAt).toBe(rounds.length * battle.roundMs);
  rounds.forEach((round, i) => {
    expect(round.round).toBe(i + 1);
    expect(defeated).toBeNull(); // nothing happens after someone is defeated
    for (const atk of round.attacks) {
      const attacker = byId.get(atk.attackerId)!;
      const defender = byId.get(atk.defenderId)!;
      const bonus = defender.armorBonus >= 3 ? 1 : 0;
      expect(atk.attackBonus).toBe(bonus);
      expect(atk.attackTotal).toBe(atk.attackRoll + attacker.attack + attacker.weaponBonus + bonus);
      expect(atk.defenseTotal).toBe(atk.defenseRoll + defender.defense + defender.armorBonus);
      expect(atk.damageHalf).toBe(Math.max(0, 2 * (atk.attackTotal - atk.defenseTotal) - defender.drHalf));
      hp.set(defender.id, hp.get(defender.id)! - atk.damageHalf);
      expect(atk.defenderHpHalf).toBe(hp.get(defender.id)!);
      if (hp.get(defender.id)! <= 0) defeated = defender.id;
    }
  });
  expect(defeated).not.toBeNull();
  expect(winnerId).not.toBe(defeated);
  expect([...byId.keys()]).toContain(winnerId);
}

describe("encounters", () => {
  test("a lone player in a building starts nothing; a second player entering starts a duel with the full result", async () => {
    const [a, b] = await joinTogether("alice1", "bob1");
    await a.walkInto("tavern");
    await sleep(1_000);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);

    await b.walkInto("tavern");
    const forA = await a.waitFor("BATTLE_STARTED");
    const forB = await b.waitFor("BATTLE_STARTED");
    expect(forA.battle.id).toBe(forB.battle.id);
    expect(forA.battle).toMatchObject({ zoneId: "tavern", status: "ACTIVE", roundMs: ROUND_MS });
    expect(forA.battle.player1Id).toBe("bob1"); // the player who walked in is listed first
    expect(forA.battle.reveal.fighters.map((f) => f.id)).toEqual(["bob1", "alice1"]);
    // Default stats: 5/4/3, no gear. HP 19 (38 half-points) and DR 0.5 (1 half-point).
    expect(forA.battle.reveal.fighters[0]).toMatchObject({
      attack: 5, defense: 4, stamina: 3, weaponBonus: 0, armorBonus: 0, maxHpHalf: 38, drHalf: 1
    });
    expectConsistentDuel(forA.battle);
    expect(forB.battle.reveal).toEqual(forA.battle.reveal);
  });

  test("players in different buildings do not fight", async () => {
    const [a, b] = await joinTogether("alice2", "bob2");
    await a.walkInto("tavern");
    await b.walkInto("bank");
    await sleep(2_500);
    expect(a.all("BATTLE_STARTED")).toHaveLength(0);
    expect(b.all("BATTLE_STARTED")).toHaveLength(0);
  });
});

describe("duels and rewards", () => {
  test("the result is revealed over time, the winner is the one in the reveal, and is rewarded exactly once", async () => {
    const { a, b } = await meetInTavern("alice3", "bob3");
    const started = await a.waitFor("BATTLE_STARTED");
    const beganAt = Date.now();
    const endA = await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    const endB = await b.waitFor("BATTLE_ENDED", undefined, 20_000);

    // Nothing is settled before the last round has been shown.
    expect(Date.now() - beganAt).toBeGreaterThanOrEqual(started.battle.reveal.rounds.length * ROUND_MS - 150);
    expect(endA.winnerId).toBe(endB.winnerId);
    expect(endA.winnerId).toBe(started.battle.reveal.winnerId);
    expect(endA.participantIds.sort()).toEqual(["alice3", "bob3"]);
    expect(endA.reward).toEqual({ xp: 50, gold: 25 }); // the result tells players what the winner earned
    const winner = endA.winnerId;
    const loser = winner === "alice3" ? "bob3" : "alice3";

    // Rewards are credited to D1 just after the result is sent.
    await Bun.sleep(500);
    expect(claimsFor(winner)).toEqual([{ xp: 50, gold: 25 }]);
    expect(user(winner)).toEqual({ xp: 50, gold: 75 });
    expect(claimsFor(loser)).toEqual([]);
    expect(user(loser)).toEqual({ xp: 0, gold: 50 });
  });

  test("a duel uses the player's current stats and gear from D1, not what they had when they joined", async () => {
    const [a, b] = await joinTogether("alice4", "bob4");
    // Changed after both are connected.
    server.db.run("UPDATE users SET attack = 3, defense = 4, stamina = 5, weapon_bonus = 7, armor_bonus = 5 WHERE id = 'alice4'");
    server.db.run("UPDATE users SET attack = 4, defense = 4, stamina = 4 WHERE id = 'bob4'");
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    const { battle } = await a.waitFor("BATTLE_STARTED");

    const alice = battle.reveal.fighters.find((f) => f.id === "alice4")!;
    const bob = battle.reveal.fighters.find((f) => f.id === "bob4")!;
    expect(alice).toMatchObject({ attack: 3, defense: 4, stamina: 5, weaponBonus: 7, armorBonus: 5, maxHpHalf: 50, drHalf: 3 });
    expect(bob).toMatchObject({ attack: 4, defense: 4, stamina: 4, weaponBonus: 0, armorBonus: 0, maxHpHalf: 44, drHalf: 2 });
    expectConsistentDuel(battle);
    // Alice's armor 5 gives every attack against her the +1 bonus.
    const againstAlice = battle.reveal.rounds.flatMap((r) => r.attacks).filter((x) => x.defenderId === "alice4");
    expect(againstAlice.every((x) => x.attackBonus === 1)).toBe(true);
    await a.waitFor("BATTLE_ENDED", undefined, 20_000);
  });

  test("duels take no input: sending anything during one changes nothing", async () => {
    const { a, b } = await meetInTavern("alice5", "bob5");
    const started = await a.waitFor("BATTLE_STARTED");
    // The old turn messages are not part of the protocol any more, and movement is frozen in a duel.
    (a as unknown as { send(m: unknown): void }).send({ type: "BATTLE_ACTION", battleId: started.battle.id, turnNumber: 1, action: "FLEE" });
    a.send({ type: "WASD", dx: 1, dy: 0 });
    const end = await b.waitFor("BATTLE_ENDED", undefined, 20_000);
    expect(end.winnerId).toBe(started.battle.reveal.winnerId);
    expect(end.reward).toEqual({ xp: 50, gold: 25 });
  });
});

describe("dropping out of a duel", () => {
  test("a player who drops mid-duel stays in the room, gets the whole duel back on reconnect and the result is delivered", async () => {
    const { a, b } = await meetInTavern("alice6", "bob6");
    const started = await a.waitFor("BATTLE_STARTED");
    const mark = a.mark();

    await b.close();
    await sleep(100);
    // The opponent is not told they left: the duel is still going.
    expect(a.all("PLAYER_LEFT", mark)).toHaveLength(0);

    // The player's join leads straight back to the same match, and the duel is restored with every round to
    // resume playback.
    const roomBefore = b.roomId;
    const mark2 = b.mark();
    await b.reconnect();
    expect(b.roomId).toBe(roomBefore);
    const sync = b.all("SYNC_STATE", mark2)[0];
    expect(sync.battle?.id).toBe(started.battle.id);
    expect(sync.battle?.reveal).toEqual(started.battle.reveal);
    expect(sync.battle?.endsAt).toBe(started.battle.endsAt);

    const end = await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    await waitUntil(() => b.all("BATTLE_ENDED", mark2).length > 0, 5_000, "the resumed player to see the result");
    expect(b.all("BATTLE_ENDED", mark2)[0].winnerId).toBe(end.winnerId);
  });

  test("a player who drops and never comes back still finishes the duel: the result is settled and the winner paid", async () => {
    const { a, b } = await meetInTavern("alice7", "bob7");
    await a.waitFor("BATTLE_STARTED");
    await b.close();
    const end = await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    await Bun.sleep(500);
    expect(claimsFor(end.winnerId)).toEqual([{ xp: 50, gold: 25 }]);
    const loser = end.winnerId === "alice7" ? "bob7" : "alice7";
    expect(claimsFor(loser)).toEqual([]);
  });
});

describe("rematches", () => {
  test("after a duel the eliminated player is out; the winner stays and fights the next player", async () => {
    const [a, b, c] = await joinTogether("alice8", "bob8", "cara8");
    await a.walkInto("tavern");
    await b.walkInto("tavern");
    const end = await a.waitFor("BATTLE_ENDED", undefined, 20_000);
    const winner = end.winnerId === "alice8" ? a : b;
    const loser = winner === a ? b : a;

    // The loser is out of the match (no spectating); the winner and the newcomer are the two left.
    const out = await loser.waitFor("ELIMINATED");
    expect(out).toMatchObject({ place: 3, playersTotal: 3 });
    expect(winner.all("ELIMINATED")).toHaveLength(0);
    expect(c.all("PLAYER_LEFT").map((m) => m.playerId)).toEqual([loser.userId]);

    // Past the 3s post-battle immunity the winner fights whoever walks in next.
    await sleep(3_200);
    await c.walkInto("tavern");
    const started = await c.waitFor("BATTLE_STARTED");
    expect([started.battle.player1Id, started.battle.player2Id].sort()).toEqual([winner.userId, "cara8"].sort());
    await c.waitFor("GAME_OVER", undefined, 20_000);
  });
});
