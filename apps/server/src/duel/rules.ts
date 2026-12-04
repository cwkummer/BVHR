/**
 * One-on-one duel rules: derived stats, attack resolution and combat rounds. Pure functions with no
 * storage or sockets, like `combat.ts` and `room/turns.ts`; all randomness comes from an injected
 * `RandomSource` and all numbers from `DuelConfig`.
 *
 * Hit points and damage are whole **half-points** (`hpHalf = HP × 2`), because damage reduction can be
 * fractional (Stamina 3 gives DR 0.5). No floating point is used in the rules; `hpForDisplay` converts back.
 *
 * Balance-tested only for one-on-one duels at levels 1 to 10 with both fighters at the same level. The
 * engine accepts a level gap, but its balance there is unknown.
 */
import { DUEL_CONFIG, type DuelConfig } from "./config";
import type { RandomSource } from "./random";

/** A character's combat stats. Attack, Defense and Stamina are a permutation of `STAT_ARRAY`. */
export type DuelStats = {
  attack: number;
  defense: number;
  stamina: number;
  level: number;
  weaponBonus: number;
  armorBonus: number;
};

export type CoreStats = Pick<DuelStats, "attack" | "defense" | "stamina">;

/** A fighter in a duel, with gear clamped and derived values computed once. */
export type Fighter = {
  readonly id: string;
  readonly stats: Readonly<DuelStats>;
  readonly maxHpHalf: number;
  readonly drHalf: number;
  /** Current hit points in half-points. 0 or below means defeated. */
  hpHalf: number;
};

export type AttackResult = {
  attackerId: string;
  defenderId: string;
  /** The raw dice sums (DICE_COUNT × dDICE_SIDES). */
  attackRoll: number;
  defenseRoll: number;
  /** The three-attack bonus added to this attack: 0 or LOW_ATTACK_BONUS. */
  attackBonus: number;
  attackTotal: number;
  defenseTotal: number;
  damageHalf: number;
  /** The defender's hit points after this attack, in half-points. */
  defenderHpHalf: number;
};

export type RoundResult = {
  round: number;
  firstAttackerId: string;
  /** Who won the three-attack bonus flip this round, or null when it did not apply. */
  bonusWinnerId: string | null;
  /** One attack if the first one defeated the defender, otherwise two. */
  attacks: AttackResult[];
  /** The fighter defeated this round, or null if both are still standing. */
  defeatedId: string | null;
};

export type DuelState = {
  /** The number of rounds resolved so far. */
  round: number;
  fighters: readonly [Fighter, Fighter];
  winnerId: string | null;
};

export type DuelResult = {
  winnerId: string;
  loserId: string;
  rounds: number;
  log: RoundResult[];
  fighters: readonly [Fighter, Fighter];
};

// ---------------------------------------------------------------------------------------------------------
// Character creation and derived values
// ---------------------------------------------------------------------------------------------------------

/** The distinct ways to assign `STAT_ARRAY` to Attack, Defense and Stamina (six for 5/4/3). */
export function statArrays(config: DuelConfig = DUEL_CONFIG): CoreStats[] {
  const [a, b, c] = config.STAT_ARRAY;
  const orders: [number, number, number][] = [
    [a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]
  ];
  const seen = new Set<string>();
  const result: CoreStats[] = [];
  for (const [attack, defense, stamina] of orders) {
    const key = `${attack}/${defense}/${stamina}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ attack, defense, stamina });
  }
  return result;
}

/** True when Attack, Defense and Stamina use each value of `STAT_ARRAY` exactly once. */
export function isValidStatArray(stats: CoreStats, config: DuelConfig = DUEL_CONFIG): boolean {
  const chosen = [stats.attack, stats.defense, stats.stamina].sort((x, y) => x - y);
  const allowed = [...config.STAT_ARRAY].sort((x, y) => x - y);
  return chosen.length === allowed.length && chosen.every((v, i) => v === allowed[i]);
}

/** maxHP = HP_BASE + HP_PER_STAMINA_L1 × Stamina + HP_PER_LEVEL × (Level − 1). */
export function maxHp(stamina: number, level: number, config: DuelConfig = DUEL_CONFIG): number {
  return config.HP_BASE + config.HP_PER_STAMINA_L1 * stamina + config.HP_PER_LEVEL * (level - 1);
}

/**
 * Damage reduction in half-points: 2 × (Stamina / DR_STAMINA_DIVISOR − DR_OFFSET), which is Stamina − 2
 * with the default config. Throws if the config makes DR something other than a multiple of 0.5.
 */
export function damageReductionHalf(stamina: number, config: DuelConfig = DUEL_CONFIG): number {
  const twiceStamina = 2 * stamina;
  if (twiceStamina % config.DR_STAMINA_DIVISOR !== 0) {
    throw new RangeError(
      `DR for stamina ${stamina} is not a multiple of 0.5 with DR_STAMINA_DIVISOR ${config.DR_STAMINA_DIVISOR}`
    );
  }
  return twiceStamina / config.DR_STAMINA_DIVISOR - 2 * config.DR_OFFSET;
}

/** Damage reduction in hit points, for display (Stamina 3 gives 0.5). */
export function damageReduction(stamina: number, config: DuelConfig = DUEL_CONFIG): number {
  return damageReductionHalf(stamina, config) / 2;
}

/** A gear bonus as a whole number from 0 to `max`. */
export function clampGearBonus(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(0, Math.trunc(value)));
}

/**
 * A fighter at full health. Throws if the stats are not a valid `STAT_ARRAY` assignment or the level is
 * out of range; clamps weapon and armor bonuses to their limits.
 */
export function createFighter(id: string, stats: DuelStats, config: DuelConfig = DUEL_CONFIG): Fighter {
  if (!isValidStatArray(stats, config)) {
    throw new RangeError(
      `Attack/Defense/Stamina ${stats.attack}/${stats.defense}/${stats.stamina} must use ${config.STAT_ARRAY.join(", ")} once each`
    );
  }
  if (!Number.isInteger(stats.level) || stats.level < config.MIN_LEVEL || stats.level > config.MAX_LEVEL) {
    throw new RangeError(`Level must be a whole number from ${config.MIN_LEVEL} to ${config.MAX_LEVEL}, got ${stats.level}`);
  }
  const clamped: DuelStats = {
    ...stats,
    weaponBonus: clampGearBonus(stats.weaponBonus, config.WEAPON_MAX),
    armorBonus: clampGearBonus(stats.armorBonus, config.ARMOR_MAX)
  };
  const maxHpHalf = 2 * maxHp(clamped.stamina, clamped.level, config);
  return { id, stats: clamped, maxHpHalf, drHalf: damageReductionHalf(clamped.stamina, config), hpHalf: maxHpHalf };
}

/** Hit points for display: half-points back to points (21.5), never below 0. */
export function hpForDisplay(hpHalf: number): number {
  return Math.max(0, hpHalf) / 2;
}

// ---------------------------------------------------------------------------------------------------------
// Attack resolution
// ---------------------------------------------------------------------------------------------------------

/** DICE_COUNT dice of DICE_SIDES sides, summed (6d6 by default). */
export function rollDice(rng: RandomSource, config: DuelConfig = DUEL_CONFIG): number {
  let total = 0;
  for (let i = 0; i < config.DICE_COUNT; i++) total += 1 + rng.nextInt(config.DICE_SIDES);
  return total;
}

/** roll + Attack + Level + WeaponBonus + this round's three-attack bonus (0 if none). */
export function attackTotal(attacker: DuelStats, roll: number, bonus = 0): number {
  return roll + attacker.attack + attacker.level + attacker.weaponBonus + bonus;
}

/** roll + Defense + ArmorBonus. Level does not add to defense. */
export function defenseTotal(defender: DuelStats, roll: number): number {
  return roll + defender.defense + defender.armorBonus;
}

/** Damage in half-points: max(0, 2 × (attackTotal − defenseTotal) − drHalf). Never negative. */
export function damageHalf(attack: number, defense: number, drHalf: number): number {
  return Math.max(0, 2 * (attack - defense) - drHalf);
}

/**
 * Resolves one attack from fixed dice rolls and applies the damage to the defender (mutates
 * `defender.hpHalf`). Separate from the dice so a known roll can be tested directly.
 */
export function applyAttack(
  attacker: Fighter,
  defender: Fighter,
  rolls: { attackRoll: number; defenseRoll: number },
  attackBonus = 0
): AttackResult {
  const atk = attackTotal(attacker.stats, rolls.attackRoll, attackBonus);
  const def = defenseTotal(defender.stats, rolls.defenseRoll);
  const dmg = damageHalf(atk, def, defender.drHalf);
  defender.hpHalf -= dmg;
  return {
    attackerId: attacker.id,
    defenderId: defender.id,
    attackRoll: rolls.attackRoll,
    defenseRoll: rolls.defenseRoll,
    attackBonus,
    attackTotal: atk,
    defenseTotal: def,
    damageHalf: dmg,
    defenderHpHalf: defender.hpHalf
  };
}

// ---------------------------------------------------------------------------------------------------------
// Rounds and duels
// ---------------------------------------------------------------------------------------------------------

/** A new duel between two fighters, both at full health. The fighters are copied, not shared. */
export function startDuel(a: Fighter, b: Fighter): DuelState {
  if (a.id === b.id) throw new Error("A fighter cannot duel itself");
  return { round: 0, fighters: [{ ...a, hpHalf: a.maxHpHalf }, { ...b, hpHalf: b.maxHpHalf }], winnerId: null };
}

/**
 * Resolves one round and returns the new state (the input state is not changed).
 *
 * Random draws, in order: the initiative coin, then the three-attack bonus coin (only when both fighters
 * have Attack = LOW_ATTACK_BONUS_STAT), then the attack and defense dice of the first attack, then those
 * of the second attack if the first did not end the duel.
 */
export function resolveRound(
  state: DuelState,
  rng: RandomSource,
  config: DuelConfig = DUEL_CONFIG
): { state: DuelState; result: RoundResult } {
  if (state.winnerId) throw new Error("The duel is already over");
  const fighters: [Fighter, Fighter] = [{ ...state.fighters[0] }, { ...state.fighters[1] }];
  const round = state.round + 1;

  const firstIndex = rng.nextInt(2);
  const first = fighters[firstIndex];
  const second = fighters[1 - firstIndex];

  let bonusWinnerId: string | null = null;
  const bonusApplies =
    fighters[0].stats.attack === config.LOW_ATTACK_BONUS_STAT && fighters[1].stats.attack === config.LOW_ATTACK_BONUS_STAT;
  if (bonusApplies) bonusWinnerId = fighters[rng.nextInt(2)].id;
  const bonusFor = (f: Fighter) => (f.id === bonusWinnerId ? config.LOW_ATTACK_BONUS : 0);

  const attacks: AttackResult[] = [];
  let defeatedId: string | null = null;

  attacks.push(applyAttack(first, second, { attackRoll: rollDice(rng, config), defenseRoll: rollDice(rng, config) }, bonusFor(first)));
  if (second.hpHalf <= 0) {
    // The defeated defender does not strike back.
    defeatedId = second.id;
  } else {
    attacks.push(applyAttack(second, first, { attackRoll: rollDice(rng, config), defenseRoll: rollDice(rng, config) }, bonusFor(second)));
    if (first.hpHalf <= 0) defeatedId = first.id;
  }

  const winnerId = defeatedId === null ? null : defeatedId === first.id ? second.id : first.id;
  return {
    state: { round, fighters, winnerId },
    result: { round, firstAttackerId: first.id, bonusWinnerId, attacks, defeatedId }
  };
}

/**
 * Fights a whole duel and returns the winner, the number of rounds and the round-by-round log. Throws if
 * no one is defeated within `MAX_ROUNDS`, which only happens with a config that cannot deal damage.
 */
export function runDuel(a: Fighter, b: Fighter, rng: RandomSource, config: DuelConfig = DUEL_CONFIG): DuelResult {
  let state = startDuel(a, b);
  const log: RoundResult[] = [];
  while (!state.winnerId) {
    if (state.round >= config.MAX_ROUNDS) throw new Error(`Duel did not finish within ${config.MAX_ROUNDS} rounds`);
    const next = resolveRound(state, rng, config);
    state = next.state;
    log.push(next.result);
  }
  const winnerId = state.winnerId;
  const loserId = state.fighters[0].id === winnerId ? state.fighters[1].id : state.fighters[0].id;
  return { winnerId, loserId, rounds: state.round, log, fighters: state.fighters };
}
