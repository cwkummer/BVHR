/**
 * Every tunable number of the one-on-one duel rules, in one place. Change balance here, not in
 * `apps/server/src/duel/rules.ts`. It lives in `shared/` so the client can offer the same stat arrays; the
 * server imports it through `apps/server/src/duel/config.ts`.
 *
 * The defaults are the balance-tested values (combat rules revision 4), for one-on-one duels only. There
 * are no levels. Run `bun run balance:duel:exact` after changing anything to see the effect on win rates and
 * fight length.
 */
export const DUEL_CONFIG = {
  /** Every attack and defense roll is DICE_COUNT dice of DICE_SIDES sides, summed (6d6). */
  DICE_COUNT: 6,
  DICE_SIDES: 6,
  /**
   * At creation the player picks one of these arrays and assigns its values to Attack, Defense and Stamina,
   * one each, in any order: 5/4/3 gives six builds and 4/4/4 one, seven in all.
   */
  STAT_ARRAYS: [
    [5, 4, 3],
    [4, 4, 4],
  ],
  /** maxHP = HP_BASE + HP_PER_STAMINA × Stamina (19, 22 and 25 for Stamina 3, 4 and 5). */
  HP_BASE: 10,
  HP_PER_STAMINA: 3,
  /**
   * Damage reduction: DR = Stamina / DR_STAMINA_DIVISOR − DR_OFFSET, not rounded. HP and damage are kept in
   * whole half-points, so DR must be a multiple of 0.5 for every stamina value (a divisor of 1 or 2).
   */
  DR_STAMINA_DIVISOR: 2,
  DR_OFFSET: 1,
  /** Equipment bonuses are whole numbers from 0 to these maximums. */
  WEAPON_MAX: 7,
  ARMOR_MAX: 5,
  /**
   * An attack gets +ATTACK_ROLL_BONUS on its total when the defender's armor bonus is at least
   * ARMOR_BONUS_THRESHOLD. The attacker's own armor never matters, and defense totals never get it.
   */
  ATTACK_ROLL_BONUS: 1,
  ARMOR_BONUS_THRESHOLD: 3,
  /**
   * Pacing, not balance: how long each round lasts, in milliseconds. Each player chooses Attack or Flee during
   * the round (no choice means Attack). Changing this does not change any win rate.
   */
  ROUND_MS: 2_750,
  /**
   * Pacing, not balance: how long after a round's end the room still accepts choices made during it, in
   * milliseconds. A choice made just before the timer runs out needs time to reach the server, so the room waits
   * this long before resolving the round. A round therefore takes ROUND_MS + ACTION_GRACE_MS from one start to the
   * next (3 seconds by default), and a duel of N rounds takes N times that.
   */
  ACTION_GRACE_MS: 250,
  /**
   * Not a balance value: a duel that runs this many rounds means the config can no longer deal damage, so
   * the engine throws instead of looping forever. Real duels average about 6 rounds at full gear, and the
   * slowest gear (+0 weapon, +5 armor) about 30.
   */
  MAX_ROUNDS: 1000,
} as const;

/** The shape of `DUEL_CONFIG` with plain numbers, so tests and balance tools can pass variations. */
export type DuelConfig = {
  readonly [K in keyof typeof DUEL_CONFIG]: K extends "STAT_ARRAYS" ? readonly (readonly number[])[] : number;
};

/** A character's three core stats. */
export type CoreStats = { attack: number; defense: number; stamina: number };

/**
 * Every build: the distinct ways to assign each of `STAT_ARRAYS` to Attack, Defense and Stamina, in config
 * order (six for 5/4/3, then one for 4/4/4).
 */
export function statArrays(config: DuelConfig = DUEL_CONFIG): CoreStats[] {
  const seen = new Set<string>();
  const result: CoreStats[] = [];
  for (const [a, b, c] of config.STAT_ARRAYS) {
    const orders: [number, number, number][] = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    for (const [attack, defense, stamina] of orders) {
      const key = `${attack}/${defense}/${stamina}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ attack, defense, stamina });
    }
  }
  return result;
}

/** True when Attack, Defense and Stamina use each value of one of `STAT_ARRAYS` exactly once. */
export function isValidStatArray(stats: CoreStats, config: DuelConfig = DUEL_CONFIG): boolean {
  const chosen = [stats.attack, stats.defense, stats.stamina].sort((x, y) => x - y);
  return config.STAT_ARRAYS.some((array) => {
    const allowed = [...array].sort((x, y) => x - y);
    return chosen.length === allowed.length && chosen.every((v, i) => v === allowed[i]);
  });
}
