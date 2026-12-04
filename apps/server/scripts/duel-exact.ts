/**
 * Duel balance check by exact probability: the same metrics as `duel-balance.ts`, computed as Markov
 * chains instead of simulated, so there is no sampling noise and it runs in seconds. Use it while tuning
 * `DUEL_CONFIG`; use the simulation to confirm the engine itself.
 *
 *   bun run balance:duel:exact
 *   bun run balance:duel:exact --verbose
 *
 * It shares only the formulas (HP, DR, attack and defense totals) with the engine, not its round logic, so
 * agreement between the two scripts also checks `resolveRound`.
 *
 * How it works: a round's damage to each fighter depends only on the dice and the three-attack bonus coin.
 * The order of the two attacks only matters when both fighters would drop in the same round, and then the
 * first attacker wins (the defender never strikes back), which is a fair coin. So:
 *  - Without the bonus, damage to A and to B are independent each round, and each fighter's survival
 *    curve is a 1-D chain over damage taken.
 *  - With the bonus (both Attack 3), the coin couples the two, so a 2-D chain over (damage to A, damage
 *    to B) is used.
 * Checks against the strict `EXACT_TARGETS`. Exits with code 1 if any metric is outside its target band.
 */
import { DUEL_CONFIG } from "../src/duel/config";
import { attackTotal, damageReductionHalf, defenseTotal, maxHp, statArrays, type DuelStats } from "../src/duel/rules";
import { EXACT_TARGETS, finish, reportLevels, statLabel, type LevelMetrics } from "./duel-targets";

/** Probability mass below which a chain is treated as finished. */
const EPSILON = 1e-13;

/** Distribution of (attack dice − defense dice), e.g. 6d6 − 6d6, as [difference, probability] pairs. */
function diceDifference(): [number, number][] {
  let sums = new Map<number, number>([[0, 1]]);
  for (let i = 0; i < DUEL_CONFIG.DICE_COUNT; i++) {
    const next = new Map<number, number>();
    for (const [v, p] of sums) {
      for (let face = 1; face <= DUEL_CONFIG.DICE_SIDES; face++) {
        next.set(v + face, (next.get(v + face) ?? 0) + p / DUEL_CONFIG.DICE_SIDES);
      }
    }
    sums = next;
  }
  const diff = new Map<number, number>();
  for (const [a, pa] of sums) for (const [d, pd] of sums) diff.set(a - d, (diff.get(a - d) ?? 0) + pa * pd);
  return [...diff];
}
const DICE_DIFFERENCE = diceDifference();

/** P(damage = k half-points) for k = 0.. when `attacker` hits `defender` with `bonus` added to attack. */
function damageDistribution(attacker: DuelStats, defender: DuelStats, bonus: number): Float64Array {
  const base = attackTotal(attacker, 0, bonus) - defenseTotal(defender, 0);
  const dr = damageReductionHalf(defender.stamina);
  const out: number[] = [];
  for (const [d, p] of DICE_DIFFERENCE) {
    const dmg = Math.max(0, 2 * (d + base) - dr);
    out[dmg] = (out[dmg] ?? 0) + p;
  }
  return Float64Array.from(out, (p) => p ?? 0);
}

/** survival[t] = P(the fighter is still standing after t rounds), for t = 0, 1, … */
function survivalCurve(damage: Float64Array, hp: number): number[] {
  let taken = new Float64Array(hp); // taken[k] = P(alive with k half-points of damage)
  taken[0] = 1;
  const survival = [1];
  while (survival[survival.length - 1] > EPSILON) {
    const next = new Float64Array(hp);
    for (let k = 0; k < hp; k++) {
      const p = taken[k];
      if (p === 0) continue;
      for (let d = 0; d < damage.length && k + d < hp; d++) next[k + d] += p * damage[d];
    }
    taken = next;
    survival.push(taken.reduce((s, p) => s + p, 0));
  }
  return survival;
}

/** Exact P(a wins) and expected number of rounds for a duel of `a` against `b`. */
function exactDuel(a: DuelStats, b: DuelStats): { winRate: number; meanRounds: number } {
  const hpA = 2 * maxHp(a.stamina, a.level);
  const hpB = 2 * maxHp(b.stamina, b.level);
  const bonusApplies = a.attack === DUEL_CONFIG.LOW_ATTACK_BONUS_STAT && b.attack === DUEL_CONFIG.LOW_ATTACK_BONUS_STAT;
  if (!bonusApplies) return independentDuel(survivalCurve(damageDistribution(b, a, 0), hpA), survivalCurve(damageDistribution(a, b, 0), hpB));

  const bonus = DUEL_CONFIG.LOW_ATTACK_BONUS;
  return coupledDuel(hpA, hpB, [
    { toA: damageDistribution(b, a, 0), toB: damageDistribution(a, b, bonus) }, // a wins the bonus coin
    { toA: damageDistribution(b, a, bonus), toB: damageDistribution(a, b, 0) } // b wins it
  ]);
}

function independentDuel(survivalA: number[], survivalB: number[]): { winRate: number; meanRounds: number } {
  const at = (s: number[], t: number) => (t < s.length ? s[t] : 0);
  let winRate = 0;
  let meanRounds = 0;
  const last = Math.max(survivalA.length, survivalB.length);
  for (let t = 1; t <= last; t++) {
    const aDrops = at(survivalA, t - 1) - at(survivalA, t);
    const bDrops = at(survivalB, t - 1) - at(survivalB, t);
    // a wins if b drops in round t while a is still standing, or both would drop and a attacked first.
    winRate += bDrops * at(survivalA, t) + 0.5 * bDrops * aDrops;
    // Round t is fought if both were standing after round t − 1.
    meanRounds += at(survivalA, t - 1) * at(survivalB, t - 1);
  }
  return { winRate, meanRounds };
}

function coupledDuel(
  hpA: number,
  hpB: number,
  coinOutcomes: { toA: Float64Array; toB: Float64Array }[]
): { winRate: number; meanRounds: number } {
  // alive[i * hpB + j] = P(both standing, a has taken i and b has taken j half-points of damage)
  let alive = new Float64Array(hpA * hpB);
  alive[0] = 1;
  let winRate = 0;
  let meanRounds = 0;
  const share = 1 / coinOutcomes.length;

  for (let mass = 1; mass > EPSILON; mass = alive.reduce((s, p) => s + p, 0)) {
    meanRounds += mass;
    const next = new Float64Array(hpA * hpB);
    for (const { toA, toB } of coinOutcomes) {
      // Damage to b first, remembering per row how much mass dropped b.
      const afterB = new Float64Array(hpA * hpB);
      const bDropped = new Float64Array(hpA);
      for (let i = 0; i < hpA; i++) {
        for (let j = 0; j < hpB; j++) {
          const p = alive[i * hpB + j] * share;
          if (p === 0) continue;
          for (let d = 0; d < toB.length; d++) {
            if (j + d < hpB) afterB[i * hpB + j + d] += p * toB[d];
            else bDropped[i] += p * toB[d];
          }
        }
      }
      // Then damage to a.
      for (let i = 0; i < hpA; i++) {
        let aStands = 0;
        for (let d = 0; d < toA.length && i + d < hpA; d++) aStands += toA[d];
        // b dropped: a wins if a stands, or half the time if both would drop.
        winRate += bDropped[i] * (aStands + 0.5 * (1 - aStands));
        for (let j = 0; j < hpB; j++) {
          const p = afterB[i * hpB + j];
          if (p === 0) continue;
          for (let d = 0; d < toA.length && i + d < hpA; d++) next[(i + d) * hpB + j] += p * toA[d];
        }
      }
    }
    alive = next;
  }
  return { winRate, meanRounds };
}

function exactLevel(level: number): LevelMetrics {
  const arrays = statArrays();
  const n = arrays.length;
  const gear = { weaponBonus: DUEL_CONFIG.WEAPON_MAX, armorBonus: DUEL_CONFIG.ARMOR_MAX };
  const field = Array<number>(n).fill(0);
  let totalRounds = 0;
  let longest = { label: "", meanRounds: 0 };
  let armorDown = 0;
  let weaponDown = 0;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const a: DuelStats = { ...arrays[i], level, ...gear };
      const b: DuelStats = { ...arrays[j], level, ...gear };
      const even = exactDuel(a, b);
      field[i] += even.winRate / n;
      totalRounds += even.meanRounds;
      if (even.meanRounds > longest.meanRounds) {
        longest = { label: `${statLabel(arrays[i])} v ${statLabel(arrays[j])}`, meanRounds: even.meanRounds };
      }
      armorDown += exactDuel({ ...a, armorBonus: a.armorBonus - 1 }, b).winRate;
      weaponDown += exactDuel({ ...a, weaponBonus: a.weaponBonus - 1 }, b).winRate;
    }
  }
  return {
    level,
    fieldWinRates: arrays.map((s, i) => ({ label: statLabel(s), winRate: field[i] })),
    meanRounds: totalRounds / (n * n),
    longest,
    oneLessArmor: armorDown / (n * n),
    oneLessWeapon: weaponDown / (n * n)
  };
}

function* exactAllLevels(): Generator<LevelMetrics> {
  for (let level = DUEL_CONFIG.MIN_LEVEL; level <= DUEL_CONFIG.MAX_LEVEL; level++) yield exactLevel(level);
}

const verbose = process.argv.includes("--verbose");
console.log(
  `Duel balance (exact): ${statArrays().length ** 2} pairings, levels ${DUEL_CONFIG.MIN_LEVEL}–${DUEL_CONFIG.MAX_LEVEL}, ` +
    `max gear (+${DUEL_CONFIG.WEAPON_MAX} weapon, +${DUEL_CONFIG.ARMOR_MAX} armor)\n`
);
const started = performance.now();
const failures = reportLevels(exactAllLevels(), EXACT_TARGETS, verbose);
console.log(`Computed in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
finish(failures);
