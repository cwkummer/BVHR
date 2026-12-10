/**
 * Unit tests for the logic extracted from GameRoom into `src/room/*`: movement, turn resolution,
 * rate limiting, per-battle queueing, alarm scheduling and live duel rounds.
 */
import { describe, expect, test } from "bun:test";
import { BUILDINGS, findZoneId } from "shared/map-zones";
import { DUEL_CONFIG } from "../duel/config";
import { seededRandom } from "../duel/random";
import { AlarmScheduler, earliestCooldownExpiry, earliestTime } from "../room/alarm-schedule";
import { createDuelFighters, duelConfigFromEnv, isActionOnTime, resolveDuelRound, roundResolveAt } from "../room/duels";
import { KeyedSerialQueue } from "../room/keyed-queue";
import { advanceMovement, anyPlayerMoving, tickDeltaSeconds, toDirection } from "../room/movement";
import { isFreeStop, MAX_MESSAGE_CHARS, MAX_MSGS_PER_SEC, tryConsumeMessageToken } from "../room/rate-limit";
import { toBattleState } from "../room/snapshots";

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
    currentZoneId: null as string | null,
    zoneArmed: false,
    zoneEnteredAt: 0,
    ...over,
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

  test("idle and in-battle players do not move", () => {
    const players = [mk({ id: "idle" }), mk({ id: "b", dx: 1, battleId: "x" })];
    const { anyoneMoving, moved } = advanceMovement(players, 0.1, 0);
    expect(anyoneMoving).toBe(false);
    expect(moved).toHaveLength(0);
    expect(players.every((p) => p.x === 100 && !p.dirty)).toBe(true);
  });

  test("entering a building arms the player; leaving disarms", () => {
    const t = BUILDINGS.find((b) => b.id === "tavern")!;
    const p = mk({ x: t.x - 1, y: t.y + 10, dx: 1 });
    advanceMovement([p], 0.1, 5000);
    expect(p.currentZoneId).toBe("tavern");
    expect(p.zoneArmed).toBe(true);
    expect(p.zoneEnteredAt).toBe(5000);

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
  const first = {
    id: "a",
    username: "Alice",
    stats: { attack: 5, defense: 4, stamina: 3, weaponBonus: 0, armorBonus: 0 },
  };
  const second = {
    id: "b",
    username: "Bob",
    stats: { attack: 3, defense: 4, stamina: 5, weaponBonus: 7, armorBonus: 5 },
  };
  const fighters = createDuelFighters(first, second);
  const full: [number, number] = [fighters[0].maxHpHalf, fighters[1].maxHpHalf];

  test("fighters start at full health with their derived values", () => {
    expect(fighters.map((f) => f.id)).toEqual(["a", "b"]);
    expect(fighters[0]).toMatchObject({ maxHpHalf: 38, drHalf: 1 });
    expect(fighters[1]).toMatchObject({ maxHpHalf: 50, drHalf: 3, weaponBonus: 7, armorBonus: 5 });
  });

  test("with no choices both attack, and the same seed gives the same round", () => {
    const run = (seed: number) => resolveDuelRound(fighters, full, 1, {}, seededRandom(seed));
    expect(run(5)).toEqual(run(5));
    expect(run(5).round.fledIds).toEqual([]);
    expect(run(5).round.round).toBe(1);
  });

  test("a duel played all-attack always ends with exactly one loser at 0 HP or below", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const rng = seededRandom(seed);
      let hp = full;
      for (let round = 1; round < 500; round++) {
        const r = resolveDuelRound(fighters, hp, round, {}, rng);
        hp = r.hpHalf;
        if (r.over) {
          expect(r.defeatedId).not.toBeNull();
          expect(hp[r.defeatedId === "a" ? 0 : 1]).toBeLessThanOrEqual(0);
          break;
        }
      }
    }
  });

  test("a fleeing fighter ends the duel, makes no attack and is not defeated by an unharmed exit", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = resolveDuelRound(fighters, full, 1, { a: "FLEE", b: "ATTACK" }, seededRandom(seed));
      expect(r.over).toBe(true);
      expect(r.round.attacks.every((x) => x.attackerId === "b")).toBe(true);
      if (r.defeatedId === null) expect(r.fledIds).toEqual(["a"]);
    }
  });

  test("both fleeing ends the duel with no attacks and no loser", () => {
    const r = resolveDuelRound(fighters, full, 1, { a: "FLEE", b: "FLEE" }, seededRandom(1));
    expect(r.over).toBe(true);
    expect(r.round.attacks).toHaveLength(0);
    expect(r.defeatedId).toBeNull();
    expect(r.fledIds.sort()).toEqual(["a", "b"]);
  });

  test("a choice counts until the grace period after the round's end, and the round is resolved then", () => {
    const config = DUEL_CONFIG;
    expect(DUEL_CONFIG.ROUND_MS + DUEL_CONFIG.ACTION_GRACE_MS).toBe(3000); // one round every 3 seconds
    expect(roundResolveAt(10_000, config)).toBe(10_000 + config.ACTION_GRACE_MS);
    expect(isActionOnTime(9_999, 10_000, config)).toBe(true);
    expect(isActionOnTime(10_000, 10_000, config)).toBe(true); // just after the end, within the grace
    expect(isActionOnTime(10_000 + config.ACTION_GRACE_MS - 1, 10_000, config)).toBe(true);
    expect(isActionOnTime(10_000 + config.ACTION_GRACE_MS, 10_000, config)).toBe(false);
  });

  test("round length can be changed with DUEL_ROUND_MS and bad values are ignored", () => {
    expect(duelConfigFromEnv("300").ROUND_MS).toBe(300);
    expect(DUEL_CONFIG.ROUND_MS).toBe(2750);
    for (const bad of [undefined, "", "abc", "10", "100000", "1.5", "-300"]) {
      expect(duelConfigFromEnv(bad).ROUND_MS).toBe(DUEL_CONFIG.ROUND_MS);
    }
  });

  test("toBattleState sends the stored duel and only the viewer's own choice", () => {
    const row = {
      id: "battle-1",
      zoneId: "tavern",
      player1Id: "a",
      player2Id: "b",
      fightersJson: JSON.stringify(fighters),
      roundsJson: "[]",
      round: 1,
      roundStartedAt: 1_000,
      roundEndsAt: 1_400,
      action1: "FLEE",
      action2: null,
      status: "ACTIVE" as const,
    };
    const forA = toBattleState(row, "a");
    expect(forA).toMatchObject({ id: "battle-1", zoneId: "tavern", roundMs: 400, round: 1, myAction: "FLEE" });
    expect(forA.fighters).toEqual(fighters);
    expect(toBattleState(row, "b").myAction).toBeNull();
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

  test("a stop is free only when it stops a moving player", () => {
    expect(isFreeStop({ type: "WASD", dx: 0, dy: 0 }, true)).toBe(true);
    expect(isFreeStop({ type: "WASD", dx: "0", dy: 0 }, true)).toBe(true); // text that reads as 0 is still a stop
    expect(isFreeStop({ type: "WASD", dx: 0, dy: 0 }, false)).toBe(false); // already still: nothing to stop
    expect(isFreeStop({ type: "WASD", dx: 1, dy: 0 }, true)).toBe(false); // a move is never free
    expect(isFreeStop({ type: "WASD", dx: 0, dy: -1 }, true)).toBe(false);
    expect(isFreeStop({ type: "DUEL_ACTION", dx: 0, dy: 0 }, true)).toBe(false);
    expect(isFreeStop({}, true)).toBe(false);
  });

  test("a flood of stops sent to a player who is not moving runs out of tokens like any other message", () => {
    const bucket = { msgTokens: MAX_MSGS_PER_SEC, lastTokenRefill: 0 };
    const stop = { type: "WASD", dx: 0, dy: 0 };
    let accepted = 0;
    for (let i = 0; i < 1000; i++) if (tryConsumeMessageToken(bucket, 0, isFreeStop(stop, false))) accepted++;
    expect(accepted).toBe(MAX_MSGS_PER_SEC);
  });

  test("each stop that really stops a walking player is free, but the move before it cost a token", () => {
    const bucket = { msgTokens: MAX_MSGS_PER_SEC, lastTokenRefill: 0 };
    let accepted = 0;
    for (let i = 0; i < 1000; i++) {
      // Move, then stop, as fast as possible: the stops are free, the moves are not.
      if (tryConsumeMessageToken(bucket, 0, isFreeStop({ type: "WASD", dx: 1, dy: 0 }, false))) accepted++;
      expect(tryConsumeMessageToken(bucket, 0, isFreeStop({ type: "WASD", dx: 0, dy: 0 }, true))).toBe(true);
    }
    expect(accepted).toBe(MAX_MSGS_PER_SEC);
  });

  test("the largest real message is far below the size cap", () => {
    const duelAction = JSON.stringify({
      type: "DUEL_ACTION",
      battleId: crypto.randomUUID(),
      round: 99,
      action: "FLEE",
    });
    expect(duelAction.length).toBeLessThan(MAX_MESSAGE_CHARS / 3);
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
    const slow = q.run("k", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("slow");
    });
    const fast = q.run("k", async () => {
      order.push("fast");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["slow", "fast"]);
  });

  test("different keys do not block each other", async () => {
    const q = new KeyedSerialQueue();
    const order: string[] = [];
    const a = q.run("a", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("a");
    });
    const b = q.run("b", async () => {
      order.push("b");
    });
    await Promise.all([a, b]);
    expect(order).toEqual(["b", "a"]);
  });

  test("a failed task rejects its caller but does not block later tasks", async () => {
    const q = new KeyedSerialQueue();
    const failing = q.run("k", async () => {
      throw new Error("boom");
    });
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
      { currentZoneId: "bank", battleId: null, battleCooldownUntil: 900 },
    ];
    expect(earliestCooldownExpiry(players, now)).toBe(1200);
    expect(earliestCooldownExpiry([], now)).toBeUndefined();
  });

  test("AlarmScheduler skips redundant storage calls and clears only when set", async () => {
    const calls: string[] = [];
    const storage = {
      setAlarm: async (t: number) => {
        calls.push(`set:${t}`);
      },
      deleteAlarm: async () => {
        calls.push("delete");
      },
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

  test("AlarmScheduler keeps an alarm that is still to come and no later than the one wanted, since an early alarm just sets the next", async () => {
    const calls: string[] = [];
    const storage = {
      setAlarm: async (t: number) => {
        calls.push(`set:${t}`);
      },
      deleteAlarm: async () => {
        calls.push("delete");
      },
    } as unknown as DurableObjectStorage;
    const s = new AlarmScheduler(storage);
    await s.schedule(1_000, 0);
    await s.schedule(5_000, 100); // 1000 is still ahead and earlier: nothing to write
    expect(calls).toEqual(["set:1000"]);
    await s.schedule(500, 100); // wanted earlier than what is set: write
    expect(calls).toEqual(["set:1000", "set:500"]);
    await s.schedule(5_000, 600); // the armed time (500) has passed: write
    expect(calls).toEqual(["set:1000", "set:500", "set:5000"]);
    await s.schedule(null, 600);
    expect(calls.at(-1)).toBe("delete");
    await s.schedule(2_000, 600); // after a clear nothing is armed: write
    expect(calls.at(-1)).toBe("set:2000");
  });
});
