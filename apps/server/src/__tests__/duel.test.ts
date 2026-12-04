/**
 * Unit tests for the one-on-one duel rules (`duel/rules.ts`): derived values, half-point damage, the
 * worked example from the spec, round order, the three-attack bonus and gear clamping. Randomness is
 * scripted or seeded, so every test is deterministic.
 */
import { describe, expect, test } from "bun:test";
import { DUEL_CONFIG } from "../duel/config";
import { cryptoRandom, seededRandom, type RandomSource } from "../duel/random";
import {
  applyAttack,
  attackTotal,
  clampGearBonus,
  createFighter,
  damageHalf,
  damageReduction,
  damageReductionHalf,
  defenseTotal,
  hpForDisplay,
  isValidStatArray,
  maxHp,
  resolveRound,
  runDuel,
  startDuel,
  statArrays,
  type DuelStats
} from "../duel/rules";

/** A random source that returns the given values in order and fails the test if it runs out or a value is out of range. */
function scripted(values: number[]): RandomSource & { remaining(): number } {
  let i = 0;
  return {
    nextInt(n) {
      if (i >= values.length) throw new Error(`random source exhausted after ${values.length} draws`);
      const v = values[i++];
      if (v < 0 || v >= n) throw new Error(`scripted value ${v} is out of range for nextInt(${n})`);
      return v;
    },
    remaining: () => values.length - i
  };
}

/** The six `nextInt(6)` draws that make 6d6 sum to `total` (6 to 36). */
function diceFor(total: number): number[] {
  if (total < 6 || total > 36) throw new Error(`6d6 cannot total ${total}`);
  const faces = Array(6).fill(1);
  let left = total - 6;
  for (let i = 0; i < 6 && left > 0; i++) {
    const add = Math.min(5, left);
    faces[i] += add;
    left -= add;
  }
  return faces.map((f) => f - 1);
}

const COIN_FIRST = 0; // fighters[0] wins the coin
const COIN_SECOND = 1; // fighters[1] wins the coin

const stats = (attack: number, defense: number, stamina: number, extra: Partial<DuelStats> = {}): DuelStats => ({
  attack,
  defense,
  stamina,
  level: 1,
  weaponBonus: 0,
  armorBonus: 0,
  ...extra
});

describe("duel config", () => {
  test("has the balance-tested values", () => {
    expect(DUEL_CONFIG).toMatchObject({
      DICE_COUNT: 6,
      DICE_SIDES: 6,
      STAT_ARRAY: [5, 4, 3],
      HP_BASE: 10,
      HP_PER_STAMINA_L1: 3,
      HP_PER_LEVEL: 6,
      DR_STAMINA_DIVISOR: 2,
      DR_OFFSET: 1,
      WEAPON_MAX: 3,
      ARMOR_MAX: 2,
      LOW_ATTACK_BONUS_STAT: 3,
      LOW_ATTACK_BONUS: 1
    });
  });
});

describe("stat arrays", () => {
  test("there are six ways to assign 5, 4 and 3", () => {
    const arrays = statArrays();
    expect(arrays).toHaveLength(6);
    expect(new Set(arrays.map((s) => `${s.attack}${s.defense}${s.stamina}`)).size).toBe(6);
    for (const s of arrays) expect(isValidStatArray(s)).toBe(true);
  });

  test("rejects repeated or wrong values", () => {
    expect(isValidStatArray({ attack: 5, defense: 5, stamina: 3 })).toBe(false);
    expect(isValidStatArray({ attack: 6, defense: 4, stamina: 3 })).toBe(false);
    expect(() => createFighter("a", stats(5, 5, 3))).toThrow(RangeError);
  });

  test("rejects levels outside 1 to 10", () => {
    expect(() => createFighter("a", stats(5, 4, 3, { level: 0 }))).toThrow(RangeError);
    expect(() => createFighter("a", stats(5, 4, 3, { level: 11 }))).toThrow(RangeError);
    expect(() => createFighter("a", stats(5, 4, 3, { level: 2.5 }))).toThrow(RangeError);
    expect(createFighter("a", stats(5, 4, 3, { level: 10 })).stats.level).toBe(10);
  });
});

describe("hit points", () => {
  test.each([
    // stamina, level, maxHP
    [3, 1, 19], [4, 1, 22], [5, 1, 25],
    [3, 5, 43], [4, 5, 46], [5, 5, 49],
    [3, 10, 73], [4, 10, 76], [5, 10, 79]
  ])("stamina %i at level %i has %i HP", (stamina, level, hp) => {
    expect(maxHp(stamina, level)).toBe(hp);
  });

  test("a new fighter starts at full HP, stored in half-points", () => {
    const f = createFighter("a", stats(4, 5, 3, { level: 5 }));
    expect(f.maxHpHalf).toBe(86);
    expect(f.hpHalf).toBe(86);
    expect(hpForDisplay(f.hpHalf)).toBe(43);
  });

  test("display converts half-points back and never shows below 0", () => {
    expect(hpForDisplay(43)).toBe(21.5);
    expect(hpForDisplay(0)).toBe(0);
    expect(hpForDisplay(-7)).toBe(0);
  });
});

describe("damage reduction", () => {
  test.each([
    [3, 0.5, 1],
    [4, 1.0, 2],
    [5, 1.5, 3]
  ])("stamina %i gives DR %d (%i half-points)", (stamina, dr, drHalf) => {
    expect(damageReduction(stamina)).toBe(dr);
    expect(damageReductionHalf(stamina)).toBe(drHalf);
    expect(createFighter("a", stats(stamina === 5 ? 4 : 5, stamina === 3 ? 4 : 3, stamina)).drHalf).toBe(drHalf);
  });

  test("a config that would need quarter-points is refused", () => {
    expect(() => damageReductionHalf(3, { ...DUEL_CONFIG, DR_STAMINA_DIVISOR: 4 })).toThrow(RangeError);
  });
});

describe("damage", () => {
  test("is never negative, and is 0 whenever attack − defense ≤ DR", () => {
    for (let drHalf = 1; drHalf <= 3; drHalf++) {
      for (let diff = -40; diff <= 40; diff++) {
        const dmg = damageHalf(30 + diff, 30, drHalf);
        expect(dmg).toBeGreaterThanOrEqual(0);
        // diff ≤ DR  ⇔  2 × diff ≤ drHalf
        expect(dmg === 0).toBe(2 * diff <= drHalf);
      }
    }
  });

  test("edge cases at the DR boundary", () => {
    expect(damageHalf(26, 26, 1)).toBe(0); // diff 0, DR 0.5
    expect(damageHalf(27, 26, 1)).toBe(1); // diff 1, DR 0.5 → 0.5 damage
    expect(damageHalf(27, 26, 3)).toBe(0); // diff 1, DR 1.5
    expect(damageHalf(28, 26, 3)).toBe(1); // diff 2, DR 1.5 → 0.5 damage
    expect(damageHalf(10, 30, 1)).toBe(0);
  });

  test("the worked example: 32 vs 26 against Stamina 3 deals 5.5 (11 half-points)", () => {
    const attacker = createFighter("attacker", stats(5, 4, 3, { level: 3, weaponBonus: 3 }));
    const defender = createFighter("defender", stats(5, 4, 3, { level: 3, armorBonus: 2 }));
    expect(attackTotal(attacker.stats, 21)).toBe(32);
    expect(defenseTotal(defender.stats, 20)).toBe(26);

    const before = defender.hpHalf;
    const hit = applyAttack(attacker, defender, { attackRoll: 21, defenseRoll: 20 });
    expect(hit.attackTotal).toBe(32);
    expect(hit.defenseTotal).toBe(26);
    expect(hit.damageHalf).toBe(11);
    expect(hit.damageHalf / 2).toBe(5.5);
    expect(before - defender.hpHalf).toBe(11);
  });

  test("level adds to attack but not to defense", () => {
    const low = stats(5, 4, 3, { level: 1 });
    const high = stats(5, 4, 3, { level: 9 });
    expect(attackTotal(high, 20) - attackTotal(low, 20)).toBe(8);
    expect(defenseTotal(high, 20)).toBe(defenseTotal(low, 20));
  });
});

describe("equipment", () => {
  test("weapon and armor bonuses are clamped to their maximums", () => {
    const f = createFighter("a", stats(5, 4, 3, { weaponBonus: 7, armorBonus: 5 }));
    expect(f.stats.weaponBonus).toBe(DUEL_CONFIG.WEAPON_MAX);
    expect(f.stats.armorBonus).toBe(DUEL_CONFIG.ARMOR_MAX);
  });

  test("bonuses below 0 or fractional become whole numbers in range", () => {
    const f = createFighter("a", stats(5, 4, 3, { weaponBonus: -2, armorBonus: 1.9 }));
    expect(f.stats.weaponBonus).toBe(0);
    expect(f.stats.armorBonus).toBe(1);
    expect(clampGearBonus(Number.NaN, 3)).toBe(0);
    expect(clampGearBonus(3, 3)).toBe(3);
  });
});

describe("combat rounds", () => {
  test("a defender defeated by the first attack does not strike back", () => {
    // a goes first and hits for far more than b's 38 half-points; b's attack would need more draws.
    const a = createFighter("a", stats(5, 4, 3, { weaponBonus: 3 }));
    const b = createFighter("b", stats(4, 5, 3));
    const rng = scripted([COIN_FIRST, ...diceFor(36), ...diceFor(6)]);

    const { state, result } = resolveRound(startDuel(a, b), rng);
    expect(result.firstAttackerId).toBe("a");
    expect(result.attacks).toHaveLength(1);
    expect(result.defeatedId).toBe("b");
    expect(state.winnerId).toBe("a");
    expect(state.fighters[0].hpHalf).toBe(a.maxHpHalf);
    expect(rng.remaining()).toBe(0);
  });

  test("the second attacker strikes back if they survive, and can win the round", () => {
    // b wins initiative, a takes a weak hit, then b is defeated by a's counterattack.
    const a = createFighter("a", stats(5, 4, 3, { weaponBonus: 3 }));
    const b = createFighter("b", stats(4, 5, 3));
    const rng = scripted([COIN_SECOND, ...diceFor(6), ...diceFor(36), ...diceFor(36), ...diceFor(6)]);

    const { state, result } = resolveRound(startDuel(a, b), rng);
    expect(result.firstAttackerId).toBe("b");
    expect(result.attacks.map((x) => x.attackerId)).toEqual(["b", "a"]);
    expect(result.attacks[0].damageHalf).toBe(0);
    expect(result.defeatedId).toBe("b");
    expect(state.winnerId).toBe("a");
  });

  test("resolving a round does not change the state passed in", () => {
    const a = createFighter("a", stats(5, 4, 3));
    const b = createFighter("b", stats(5, 4, 3));
    const start = startDuel(a, b);
    resolveRound(start, scripted([COIN_FIRST, ...diceFor(30), ...diceFor(10), ...diceFor(30), ...diceFor(10)]));
    expect(start.round).toBe(0);
    expect(start.fighters[1].hpHalf).toBe(b.maxHpHalf);
  });

  test("initiative is flipped again every round", () => {
    const a = createFighter("a", stats(5, 4, 3, { level: 10, armorBonus: 2 }));
    const b = createFighter("b", stats(5, 4, 3, { level: 10, armorBonus: 2 }));
    const rng = seededRandom(7);
    let aFirst = 0;
    let rounds = 0;
    for (let i = 0; i < 2000; i++) {
      for (const round of runDuel(a, b, rng).log) {
        rounds++;
        if (round.firstAttackerId === "a") aFirst++;
      }
    }
    expect(aFirst / rounds).toBeGreaterThan(0.48);
    expect(aFirst / rounds).toBeLessThan(0.52);
  });

  test("every duel ends with exactly one fighter defeated (no draws)", () => {
    const rng = seededRandom(42);
    const arrays = statArrays();
    for (let i = 0; i < 500; i++) {
      const a = createFighter("a", { ...arrays[i % 6], level: 1 + (i % 10), weaponBonus: 3, armorBonus: 2 });
      const b = createFighter("b", { ...arrays[(i * 5) % 6], level: 1 + (i % 10), weaponBonus: 3, armorBonus: 2 });
      const duel = runDuel(a, b, rng);
      const winner = duel.fighters.find((f) => f.id === duel.winnerId)!;
      const loser = duel.fighters.find((f) => f.id === duel.loserId)!;
      expect(winner.hpHalf).toBeGreaterThan(0);
      expect(loser.hpHalf).toBeLessThanOrEqual(0);
      expect(duel.log.at(-1)?.defeatedId).toBe(duel.loserId);
      expect(duel.log.slice(0, -1).every((r) => r.defeatedId === null)).toBe(true);
    }
  });

  test("the same seed replays the same duel", () => {
    const a = createFighter("a", stats(3, 4, 5, { level: 4 }));
    const b = createFighter("b", stats(5, 3, 4, { level: 4 }));
    expect(runDuel(a, b, seededRandom(99)).log).toEqual(runDuel(a, b, seededRandom(99)).log);
  });

  test("a config that can never deal damage stops instead of looping forever", () => {
    const config = { ...DUEL_CONFIG, DR_OFFSET: -100, MAX_ROUNDS: 50 };
    const a = createFighter("a", stats(5, 4, 3), config);
    const b = createFighter("b", stats(5, 4, 3), config);
    expect(() => runDuel(a, b, seededRandom(1), config)).toThrow(/did not finish within 50 rounds/);
  });
});

describe("three-attack bonus", () => {
  test("when both have Attack 3, the coin winner gets +1 on their attack and the other gets nothing", () => {
    const a = createFighter("a", stats(3, 4, 5));
    const b = createFighter("b", stats(3, 5, 4));
    // initiative: a first; bonus coin: b wins; both attacks roll 20 vs 20.
    const rng = scripted([COIN_FIRST, COIN_SECOND, ...diceFor(20), ...diceFor(20), ...diceFor(20), ...diceFor(20)]);

    const { result } = resolveRound(startDuel(a, b), rng);
    expect(result.bonusWinnerId).toBe("b");
    const byAttacker = Object.fromEntries(result.attacks.map((x) => [x.attackerId, x]));
    expect(byAttacker.a.attackBonus).toBe(0);
    expect(byAttacker.b.attackBonus).toBe(1);
    expect(byAttacker.a.attackTotal).toBe(20 + 3 + 1);
    expect(byAttacker.b.attackTotal).toBe(20 + 3 + 1 + 1);
  });

  test("the bonus coin is independent of initiative: the first attacker can win it too", () => {
    const a = createFighter("a", stats(3, 4, 5));
    const b = createFighter("b", stats(3, 5, 4));
    const rng = scripted([COIN_SECOND, COIN_SECOND, ...diceFor(20), ...diceFor(20), ...diceFor(20), ...diceFor(20)]);
    const { result } = resolveRound(startDuel(a, b), rng);
    expect(result.firstAttackerId).toBe("b");
    expect(result.bonusWinnerId).toBe("b");
  });

  test("does not apply, and no coin is flipped, unless both Attack stats are 3", () => {
    for (const [sa, sb] of [
      [stats(3, 4, 5), stats(4, 3, 5)],
      [stats(5, 4, 3), stats(5, 3, 4)],
      [stats(4, 5, 3), stats(3, 5, 4)]
    ]) {
      // Only the initiative coin and the dice: a bonus coin would exhaust the script and throw.
      const rng = scripted([COIN_FIRST, ...diceFor(20), ...diceFor(20), ...diceFor(20), ...diceFor(20)]);
      const { result } = resolveRound(startDuel(createFighter("a", sa), createFighter("b", sb)), rng);
      expect(result.bonusWinnerId).toBeNull();
      expect(result.attacks.every((x) => x.attackBonus === 0)).toBe(true);
      expect(rng.remaining()).toBe(0);
    }
  });

  test("over many rounds, exactly one fighter gets the bonus each round, about half the time each", () => {
    const a = createFighter("a", stats(3, 4, 5, { level: 10, weaponBonus: 3, armorBonus: 2 }));
    const b = createFighter("b", stats(3, 5, 4, { level: 10, weaponBonus: 3, armorBonus: 2 }));
    const rng = seededRandom(3);
    let aWins = 0;
    let rounds = 0;
    for (let i = 0; i < 1000; i++) {
      for (const round of runDuel(a, b, rng).log) {
        rounds++;
        if (round.bonusWinnerId === "a") aWins++;
        const boosted = round.attacks.filter((x) => x.attackBonus > 0);
        // Exactly one attack is boosted, unless the bonus winner was defeated before attacking.
        expect(boosted.length).toBeLessThanOrEqual(1);
        if (round.attacks.length === 2) expect(boosted.map((x) => x.attackerId)).toEqual([round.bonusWinnerId!]);
      }
    }
    expect(aWins / rounds).toBeGreaterThan(0.47);
    expect(aWins / rounds).toBeLessThan(0.53);
  });
});

describe("random sources", () => {
  test("cryptoRandom stays in range and hits every value", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 600; i++) {
      const v = cryptoRandom.nextInt(6);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(6);
      seen.add(v);
    }
    expect(seen.size).toBe(6);
  });

  test("seededRandom is repeatable and roughly uniform", () => {
    const draw = (seed: number) => Array.from({ length: 20 }, ((r) => () => r.nextInt(6))(seededRandom(seed)));
    expect(draw(5)).toEqual(draw(5));
    expect(draw(5)).not.toEqual(draw(6));
    const counts = Array(6).fill(0);
    const rng = seededRandom(11);
    for (let i = 0; i < 60_000; i++) counts[rng.nextInt(6)]++;
    for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(400);
  });
});
