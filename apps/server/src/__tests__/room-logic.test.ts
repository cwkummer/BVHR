/**
 * Unit tests for the logic extracted from GameRoom into `src/room/*`: movement, turn resolution,
 * rate limiting, per-battle queueing, alarm scheduling and reward retry backoff.
 */
import { describe, expect, test } from "bun:test";
import { findZoneId, BUILDINGS } from "shared/map-zones";
import { advanceMovement, anyPlayerMoving, tickDeltaSeconds, toDirection } from "../room/movement";
import { MAX_MSGS_PER_SEC, tryConsumeMessageToken } from "../room/rate-limit";
import { KeyedSerialQueue } from "../room/keyed-queue";
import { AlarmScheduler, earliestCooldownExpiry, earliestTime } from "../room/alarm-schedule";
import { INITIAL_REWARD_RETRY_MS, nextRewardRetry } from "../room/reward-outbox";
import { toBattleState } from "../room/snapshots";
import { duelConfigFromEnv, playDuel } from "../room/duels";
import { DUEL_CONFIG } from "../duel/config";
import { seededRandom } from "../duel/random";

describe("zones", () => {
  test("findZoneId matches building bounds inclusively and returns null outside", () => {
    const t = BUILDINGS.find((b) => b.id === "tavern")!;
    expect(findZoneId(t.x, t.y)).toBe("tavern");
    expect(findZoneId(t.x + t.w, t.y + t.h)).toBe("tavern");
    expect(findZoneId(t.x - 1, t.y)).toBeNull();
    expect(findZoneId(0, 0)).toBeNull();
  });
});

describe("movement", () => {
  const mk = (over: Record<string, unknown> = {}) => ({
    id: "p",
    x: 100,
    y: 100,
    dx: 0,
    dy: 0,
    dirty: false,
    battleId: null as string | null,
    encounterPending: false,
    currentZoneId: null as string | null,
    zoneArmed: false,
    zoneEnteredAt: 0,
    startFailureNotified: false,
    ...over
  });

  test("toDirection clamps and rejects garbage", () => {
    expect(toDirection(5)).toBe(1);
    expect(toDirection(-0.2)).toBe(-1);
    expect(toDirection("1")).toBe(1);
    expect(toDirection(Number.NaN)).toBe(0);
    expect(toDirection(undefined)).toBe(0);
    expect(toDirection(Infinity)).toBe(0);
  });

  test("tickDeltaSeconds is clamped to [0.01, 0.1]", () => {
    expect(tickDeltaSeconds(1000, 1000)).toBe(0.01);
    expect(tickDeltaSeconds(1050, 1000)).toBeCloseTo(0.05);
    expect(tickDeltaSeconds(9000, 1000)).toBe(0.1);
  });

  test("a moving player advances, becomes dirty and is reported", () => {
    const p = mk({ dx: 1 });
    const { anyoneMoving, moved } = advanceMovement([p], 0.1, 5000);
    expect(anyoneMoving).toBe(true);
    expect(p.x).toBeGreaterThan(100);
    expect(p.dirty).toBe(true);
    expect(moved).toEqual([{ id: "p", x: p.x, y: p.y, currentZoneId: null }]);
  });

  test("idle, in-battle and encounter-pending players do not move", () => {
    const players = [mk({ id: "idle" }), mk({ id: "b", dx: 1, battleId: "x" }), mk({ id: "e", dx: 1, encounterPending: true })];
    const { anyoneMoving, moved } = advanceMovement(players, 0.1, 0);
    expect(anyoneMoving).toBe(false);
    expect(moved).toHaveLength(0);
    expect(players.every((p) => p.x === 100 && !p.dirty)).toBe(true);
  });

  test("entering a building arms the player and clears the start-failure notice; leaving disarms", () => {
    const t = BUILDINGS.find((b) => b.id === "tavern")!;
    const p = mk({ x: t.x - 1, y: t.y + 10, dx: 1, startFailureNotified: true });
    advanceMovement([p], 0.1, 5000);
    expect(p.currentZoneId).toBe("tavern");
    expect(p.zoneArmed).toBe(true);
    expect(p.zoneEnteredAt).toBe(5000);
    expect(p.startFailureNotified).toBe(false);

    p.dx = -1;
    p.x = t.x + 1;
    advanceMovement([p], 1, 6000);
    expect(p.currentZoneId).toBeNull();
    expect(p.zoneArmed).toBe(false);
  });

  test("staying in the same zone does not re-arm", () => {
    const t = BUILDINGS.find((b) => b.id === "tavern")!;
    const p = mk({ x: t.x + 50, y: t.y + 50, dx: 0, dy: 1, currentZoneId: "tavern", zoneArmed: false });
    advanceMovement([p], 0.05, 7000);
    expect(p.zoneArmed).toBe(false);
  });

  test("anyPlayerMoving ignores players in battle", () => {
    expect(anyPlayerMoving([{ battleId: null, dx: 0, dy: 0 }])).toBe(false);
    expect(anyPlayerMoving([{ battleId: "b", dx: 1, dy: 0 }])).toBe(false);
    expect(anyPlayerMoving([{ battleId: null, dx: 0, dy: -1 }])).toBe(true);
  });
});

describe("duels for the room", () => {
  const first = { id: "a", username: "Alice", stats: { attack: 5, defense: 4, stamina: 3, weaponBonus: 0, armorBonus: 0 } };
  const second = { id: "b", username: "Bob", stats: { attack: 3, defense: 4, stamina: 5, weaponBonus: 7, armorBonus: 5 } };

  test("plays a whole duel: a winner, every round, and an end time one round length per round after the start", () => {
    const played = playDuel(first, second, seededRandom(1), 10_000);
    expect(["a", "b"]).toContain(played.winnerId);
    expect(played.loserId).not.toBe(played.winnerId);
    expect(played.reveal.winnerId).toBe(played.winnerId);
    expect(played.reveal.fighters.map((f) => f.id)).toEqual(["a", "b"]);
    expect(played.startedAt).toBe(10_000);
    expect(played.roundMs).toBe(DUEL_CONFIG.ROUND_MS);
    expect(played.endsAt).toBe(10_000 + played.reveal.rounds.length * DUEL_CONFIG.ROUND_MS);
    expect(played.reveal.fighters[0]).toMatchObject({ maxHpHalf: 38, drHalf: 1 });
    expect(played.reveal.fighters[1]).toMatchObject({ maxHpHalf: 50, drHalf: 3, weaponBonus: 7, armorBonus: 5 });
  });

  test("the same seed gives the same duel, and a different seed can give another", () => {
    const run = (seed: number) => playDuel(first, second, seededRandom(seed), 0);
    expect(run(5)).toEqual(run(5));
    expect(new Set([1, 2, 3, 4, 5, 6].map((s) => JSON.stringify(run(s).reveal.rounds))).size).toBeGreaterThan(1);
  });

  test("the loser, and only the loser, is at 0 HP or below at the end", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const played = playDuel(first, second, seededRandom(seed), 0);
      const last = played.reveal.rounds.at(-1)!.attacks.at(-1)!;
      expect(last.defenderId).toBe(played.loserId);
      expect(last.defenderHpHalf).toBeLessThanOrEqual(0);
    }
  });

  test("round length can be changed with DUEL_ROUND_MS and bad values are ignored", () => {
    expect(duelConfigFromEnv("300").ROUND_MS).toBe(300);
    for (const bad of [undefined, "", "abc", "10", "100000", "1.5", "-300"]) {
      expect(duelConfigFromEnv(bad).ROUND_MS).toBe(DUEL_CONFIG.ROUND_MS);
    }
    const played = playDuel(first, second, seededRandom(1), 0, duelConfigFromEnv("500"));
    expect(played.roundMs).toBe(500);
    expect(played.endsAt).toBe(played.reveal.rounds.length * 500);
  });

  test("toBattleState sends the stored duel, with the round length worked out from its own times", () => {
    const played = playDuel(first, second, seededRandom(2), 1_000, duelConfigFromEnv("400"));
    const state = toBattleState({
      id: "battle-1", zoneId: "tavern", player1Id: "a", player2Id: "b", startedAt: played.startedAt,
      endsAt: played.endsAt, revealJson: JSON.stringify(played.reveal), status: "ACTIVE"
    });
    expect(state).toMatchObject({ id: "battle-1", zoneId: "tavern", roundMs: 400, startedAt: 1_000, endsAt: played.endsAt });
    expect(state.reveal).toEqual(played.reveal);
  });
});

describe("rate limiting", () => {
  test("allows a full bucket of messages, then blocks until time passes", () => {
    const b = { msgTokens: MAX_MSGS_PER_SEC, lastTokenRefill: 0 };
    for (let i = 0; i < MAX_MSGS_PER_SEC; i++) expect(tryConsumeMessageToken(b, 0, false)).toBe(true);
    expect(tryConsumeMessageToken(b, 0, false)).toBe(false);
    expect(tryConsumeMessageToken(b, 100, false)).toBe(true); // 0.1s refills 3 tokens
  });

  test("free messages always pass and cost nothing", () => {
    const b = { msgTokens: 0, lastTokenRefill: 0 };
    expect(tryConsumeMessageToken(b, 0, true)).toBe(true);
    expect(b.msgTokens).toBe(0);
  });

  test("the bucket never refills past its maximum", () => {
    const b = { msgTokens: 0, lastTokenRefill: 0 };
    tryConsumeMessageToken(b, 3_600_000, true);
    expect(b.msgTokens).toBe(MAX_MSGS_PER_SEC);
  });
});

describe("per-key serial queue", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test("tasks for one key run strictly in order, even when later ones are faster", async () => {
    const q = new KeyedSerialQueue();
    const order: string[] = [];
    const slow = q.run("k", async () => { await new Promise((r) => setTimeout(r, 20)); order.push("slow"); });
    const fast = q.run("k", async () => { order.push("fast"); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["slow", "fast"]);
  });

  test("different keys do not block each other", async () => {
    const q = new KeyedSerialQueue();
    const order: string[] = [];
    const a = q.run("a", async () => { await new Promise((r) => setTimeout(r, 20)); order.push("a"); });
    const b = q.run("b", async () => { order.push("b"); });
    await Promise.all([a, b]);
    expect(order).toEqual(["b", "a"]);
  });

  test("a failed task rejects its caller but does not block later tasks", async () => {
    const q = new KeyedSerialQueue();
    const failing = q.run("k", async () => { throw new Error("boom"); });
    const next = q.run("k", async () => {});
    await expect(failing).rejects.toThrow("boom");
    await expect(next).resolves.toBeUndefined();
    await tick();
  });
});

describe("alarm scheduling", () => {
  test("earliestTime ignores null and undefined", () => {
    expect(earliestTime([])).toBeNull();
    expect(earliestTime([undefined, null])).toBeNull();
    expect(earliestTime([50, undefined, 20, null, 30])).toBe(20);
  });

  test("earliestCooldownExpiry only counts standing, non-battle players with a future expiry", () => {
    const now = 1000;
    const players = [
      { currentZoneId: "tavern", battleId: null, battleCooldownUntil: 1500 },
      { currentZoneId: "tavern", battleId: null, battleCooldownUntil: 1200 },
      { currentZoneId: null, battleId: null, battleCooldownUntil: 1100 },
      { currentZoneId: "bank", battleId: "x", battleCooldownUntil: 1050 },
      { currentZoneId: "bank", battleId: null, battleCooldownUntil: 900 }
    ];
    expect(earliestCooldownExpiry(players, now)).toBe(1200);
    expect(earliestCooldownExpiry([], now)).toBeUndefined();
  });

  test("AlarmScheduler skips redundant storage calls and clears only when set", async () => {
    const calls: string[] = [];
    const storage = {
      setAlarm: async (t: number) => { calls.push(`set:${t}`); },
      deleteAlarm: async () => { calls.push("delete"); }
    } as unknown as DurableObjectStorage;
    const s = new AlarmScheduler(storage);
    await s.schedule(100);
    await s.schedule(100);
    await s.schedule(200);
    await s.schedule(null);
    await s.schedule(null);
    expect(calls).toEqual(["set:100", "set:200", "delete"]);
    s.reset();
    await s.schedule(null); // unknown state after reset: must clear again
    expect(calls.at(-1)).toBe("delete");
  });
});

describe("reward retry backoff", () => {
  test("grows exponentially from the initial delay and caps at five minutes", () => {
    const first = nextRewardRetry(1, 0);
    expect(first.attempts).toBe(2);
    expect(first.nextRetryAt).toBe(INITIAL_REWARD_RETRY_MS * 4);
    const delays = [1, 2, 3, 4, 5, 6, 7].map((a) => nextRewardRetry(a, 0).nextRetryAt);
    expect(delays).toEqual([...delays].sort((x, y) => x - y));
    expect(nextRewardRetry(40, 1000).nextRetryAt).toBe(1000 + 300_000);
  });
});
