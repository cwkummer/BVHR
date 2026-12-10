/**
 * One-on-one duel rules: derived stats, attack resolution and combat rounds. Pure functions with no
 * storage or sockets, like `combat.ts`; all randomness comes from an injected
 * `RandomSource` and all numbers from `DuelConfig`.
 *
 * Hit points and damage are whole **half-points** (`hpHalf = HP × 2`), because damage reduction can be
 * fractional (Stamina 3 gives DR 0.5). No floating point is used in the rules; `hpForDisplay` converts back.
 *
 * Balance-tested only for one-on-one duels. Characters have no level: nothing here reads one.
 */

import { isValidStatArray, statArrays } from "shared/duel-config";
import { type CoreStats, DUEL_CONFIG, type DuelConfig } from "./config";

export { isValidStatArray, statArrays };

import type { DuelAction } from "shared/protocol";
import type { RandomSource } from "./random";

/** A character's combat stats. Attack, Defense and Stamina are a permutation of one of `STAT_ARRAYS`. */
export type DuelStats = {
  attack: number;
  defense: number;
  stamina: number;
  weaponBonus: number;
  armorBonus: number;
};

export type { CoreStats };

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
  /** Added to this attack's total: ATTACK_ROLL_BONUS when the defender's armor is at the threshold, else 0. */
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
  /** What each fighter chose (a fighter with no entry attacks). */
  actions: Record<string, DuelAction>;
  /**
   * The attacks that happened, in order: none if both fled, one if only one fighter attacked or the first
   * attack defeated the defender, otherwise two.
   */
  attacks: AttackResult[];
  /** The fighter defeated this round, or null if both are still standing. */
  defeatedId: string | null;
  /** Fighters who chose to flee and were not defeated: they leave the duel at the end of this round. */
  fledIds: string[];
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

/** maxHP = HP_BASE + HP_PER_STAMINA × Stamina. */
export function maxHp(stamina: number, config: DuelConfig = DUEL_CONFIG): number {
  return config.HP_BASE + config.HP_PER_STAMINA * stamina;
}

/**
 * Damage reduction in half-points: 2 × (Stamina / DR_STAMINA_DIVISOR − DR_OFFSET), which is Stamina − 2
 * with the default config. Throws if the config makes DR something other than a multiple of 0.5.
 */
export function damageReductionHalf(stamina: number, config: DuelConfig = DUEL_CONFIG): number {
  const twiceStamina = 2 * stamina;
  if (twiceStamina % config.DR_STAMINA_DIVISOR !== 0) {
    throw new RangeError(
      `DR for stamina ${stamina} is not a multiple of 0.5 with DR_STAMINA_DIVISOR ${config.DR_STAMINA_DIVISOR}`,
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
 * A fighter at full health. Throws if the stats are not a valid assignment of one of `STAT_ARRAYS`; clamps
 * weapon and armor bonuses to their limits. Only the six stat and gear fields are kept.
 */
export function createFighter(id: string, stats: DuelStats, config: DuelConfig = DUEL_CONFIG): Fighter {
  if (!isValidStatArray(stats, config)) {
    const options = config.STAT_ARRAYS.map((array) => array.join(", ")).join(" or ");
    throw new RangeError(
      `Attack/Defense/Stamina ${stats.attack}/${stats.defense}/${stats.stamina} must use ${options}, once each`,
    );
  }
  const clamped: DuelStats = {
    attack: stats.attack,
    defense: stats.defense,
    stamina: stats.stamina,
    weaponBonus: clampGearBonus(stats.weaponBonus, config.WEAPON_MAX),
    armorBonus: clampGearBonus(stats.armorBonus, config.ARMOR_MAX),
  };
  const maxHpHalf = 2 * maxHp(clamped.stamina, config);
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

/**
 * The bonus on an attack against `defender`: ATTACK_ROLL_BONUS when the defender's armor bonus is at least
 * ARMOR_BONUS_THRESHOLD, otherwise 0. Depends only on the defender's armor, never on the attacker.
 */
export function attackBonus(defender: Pick<DuelStats, "armorBonus">, config: DuelConfig = DUEL_CONFIG): number {
  return defender.armorBonus >= config.ARMOR_BONUS_THRESHOLD ? config.ATTACK_ROLL_BONUS : 0;
}

/** roll + Attack + WeaponBonus + `attackBonus(defender)`. */
export function attackTotal(
  attacker: DuelStats,
  defender: Pick<DuelStats, "armorBonus">,
  roll: number,
  config: DuelConfig = DUEL_CONFIG,
): number {
  return roll + attacker.attack + attacker.weaponBonus + attackBonus(defender, config);
}

/** roll + Defense + ArmorBonus. Defense totals never get a bonus. */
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
  config: DuelConfig = DUEL_CONFIG,
): AttackResult {
  const atk = attackTotal(attacker.stats, defender.stats, rolls.attackRoll, config);
  const def = defenseTotal(defender.stats, rolls.defenseRoll);
  const dmg = damageHalf(atk, def, defender.drHalf);
  defender.hpHalf -= dmg;
  return {
    attackerId: attacker.id,
    defenderId: defender.id,
    attackRoll: rolls.attackRoll,
    defenseRoll: rolls.defenseRoll,
    attackBonus: attackBonus(defender.stats, config),
    attackTotal: atk,
    defenseTotal: def,
    damageHalf: dmg,
    defenderHpHalf: defender.hpHalf,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Rounds and duels
// ---------------------------------------------------------------------------------------------------------

/** A new duel between two fighters, both at full health. The fighters are copied, not shared. */
export function startDuel(a: Fighter, b: Fighter): DuelState {
  if (a.id === b.id) throw new Error("A fighter cannot duel itself");
  return {
    round: 0,
    fighters: [
      { ...a, hpHalf: a.maxHpHalf },
      { ...b, hpHalf: b.maxHpHalf },
    ],
    winnerId: null,
  };
}

/**
 * Resolves one round and returns the new state (the input state is not changed).
 *
 * Each fighter either attacks or flees (`actions`; a missing entry means attack). A fleeing fighter does not
 * attack, but is still hit by an enemy attack made before they leave; a fighter who flees and survives the round
 * leaves the duel. The initiative coin decides who attacks first, and a defeated defender never strikes back.
 *
 * Random draws, in order: the initiative coin, then the attack and defense dice of the first attack, then
 * those of the second attack if there is one. Two attacking fighters therefore draw exactly as before flee existed.
 */
export function resolveRound(
  state: DuelState,
  rng: RandomSource,
  config: DuelConfig = DUEL_CONFIG,
  actions: Readonly<Record<string, DuelAction>> = {},
): { state: DuelState; result: RoundResult } {
  if (state.winnerId) throw new Error("The duel is already over");
  const fighters: [Fighter, Fighter] = [{ ...state.fighters[0] }, { ...state.fighters[1] }];
  const round = state.round + 1;

  const firstIndex = rng.nextInt(2);
  const first = fighters[firstIndex];
  const second = fighters[1 - firstIndex];
  const chosen: Record<string, DuelAction> = {
    [first.id]: actions[first.id] ?? "ATTACK",
    [second.id]: actions[second.id] ?? "ATTACK",
  };

  const attacks: AttackResult[] = [];
  let defeatedId: string | null = null;

  if (chosen[first.id] === "ATTACK") {
    attacks.push(
      applyAttack(first, second, { attackRoll: rollDice(rng, config), defenseRoll: rollDice(rng, config) }, config),
    );
    if (second.hpHalf <= 0) defeatedId = second.id; // the defeated defender does not strike back
  }
  if (defeatedId === null && chosen[second.id] === "ATTACK") {
    attacks.push(
      applyAttack(second, first, { attackRoll: rollDice(rng, config), defenseRoll: rollDice(rng, config) }, config),
    );
    if (first.hpHalf <= 0) defeatedId = first.id;
  }

  const fledIds = [first.id, second.id].filter((id) => chosen[id] === "FLEE" && id !== defeatedId);
  const winnerId = defeatedId === null ? null : defeatedId === first.id ? second.id : first.id;
  return {
    state: { round, fighters, winnerId },
    result: { round, firstAttackerId: first.id, actions: chosen, attacks, defeatedId, fledIds },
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
