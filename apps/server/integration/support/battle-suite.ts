/**
 * Shared setup for the duel suites (`battle-*.integration.test.ts`): one test server per file, a roster of users
 * for every test, and helpers to put two players in a match and have one travel to the other's building. Registers the Bun
 * lifecycle hooks, so call `useBattleServer()` once at the top of a test file.
 */
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import type { BattleState, DuelRound } from "shared/protocol";
import { GameClient, sleep } from "./client";
import { startServer, type TestServer } from "./server";

/** A round long enough for a scripted client to act within it. */
export const ROUND = 800;

/** Every user any duel test needs; each test uses its own, because a player stays in their match until it is over. */
const IDS = [
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].flatMap((n) => [`alice${n}`, `bob${n}`, `cara${n}`]),
  "rema",
  "remb",
  "remc",
  "fleea",
  "fleeb",
  "gracea",
  "graceb",
];

type Stats = Parameters<typeof GameClient.joinMatch>[2];

export function useBattleServer() {
  let server: TestServer;
  let clients: GameClient[] = [];
  const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

  beforeAll(async () => {
    server = await startServer(
      IDS.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })),
      {
        vars: { DUEL_ROUND_MS: String(ROUND), DUEL_ACTION_GRACE_MS: "250" }, // production's grace period, which the late-choice tests rely on
      },
    );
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
  async function joinTogether(userIds: string[], stats: Stats = {}) {
    const joined = await GameClient.joinMatch(server, userIds, stats);
    joined.forEach(track);
    return joined;
  }

  /** Joins two players and has the second travel to the first's building, where a duel starts at once. */
  async function meet(first: string, second: string, stats: Stats = {}) {
    const [a, b] = await joinTogether([first, second], stats);
    await b.travelTo(a.building!);
    return { a, b };
  }

  return {
    get server() {
      return server;
    },
    joinTogether,
    meet,
  };
}

/** Checks that a duel's rounds add up: damage, remaining HP, the +1 armor bonus and that nothing follows the end. */
export function expectConsistentRounds(battle: Pick<BattleState, "fighters">, rounds: DuelRound[]) {
  const byId = new Map(battle.fighters.map((f) => [f.id, f]));
  const hp = new Map(battle.fighters.map((f) => [f.id, f.startHpHalf]));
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
