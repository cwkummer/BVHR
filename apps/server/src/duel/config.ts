/**
 * Every tunable number of the one-on-one duel rules, in one place. Change balance here, not in `rules.ts`.
 *
 * The defaults are the balance-tested values: levels 1 to 10, both fighters at the same level, one-on-one
 * only. Run `bun run balance:duel` after changing anything to see the effect on win rates and fight length.
 */
export const DUEL_CONFIG = {
  /** Every attack and defense roll is DICE_COUNT dice of DICE_SIDES sides, summed (6d6). */
  DICE_COUNT: 6,
  DICE_SIDES: 6,
  /** At creation the player assigns these values to Attack, Defense and Stamina, one each, in any order. */
  STAT_ARRAY: [5, 4, 3],
  MIN_LEVEL: 1,
  MAX_LEVEL: 10,
  /** maxHP = HP_BASE + HP_PER_STAMINA_L1 × Stamina + HP_PER_LEVEL × (Level − 1) */
  HP_BASE: 10,
  HP_PER_STAMINA_L1: 3,
  HP_PER_LEVEL: 6,
  /**
   * Damage reduction: DR = Stamina / DR_STAMINA_DIVISOR − DR_OFFSET, not rounded. HP and damage are kept in
   * whole half-points, so DR must be a multiple of 0.5 for every stamina value (a divisor of 1 or 2).
   */
  DR_STAMINA_DIVISOR: 2,
  DR_OFFSET: 1,
  /** Equipment bonuses are whole numbers from 0 to these maximums, at every level. */
  WEAPON_MAX: 3,
  ARMOR_MAX: 2,
  /** When both fighters have exactly this Attack, a coin flip each round gives one of them +LOW_ATTACK_BONUS. */
  LOW_ATTACK_BONUS_STAT: 3,
  LOW_ATTACK_BONUS: 1,
  /**
   * Not a balance value: a duel that runs this many rounds means the config can no longer deal damage, so
   * the engine throws instead of looping forever. Real duels average about 7 rounds.
   */
  MAX_ROUNDS: 1000
} as const;

export type DuelConfig = {
  readonly [K in keyof typeof DUEL_CONFIG]: (typeof DUEL_CONFIG)[K] extends readonly number[] ? readonly number[] : number;
};
