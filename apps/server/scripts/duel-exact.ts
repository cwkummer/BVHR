/**
 * Duel balance check by exact probability: the same metrics as `duel-balance.ts`, computed as Markov
 * chains instead of simulated, so there is no sampling noise and it runs in seconds. It also checks the
 * combat spec's gear tables (win rate by gear gap, fight length by weapon − armor), which would take far
 * too long to simulate. Use it while tuning `DUEL_CONFIG`; use the simulation to confirm the engine itself.
 *
 *   bun run balance:duel:exact
 *   bun run balance:duel:exact --verbose   # also print every pairing's win rate and length
 *
 * It shares only the formulas (HP, DR, attack and defense totals) with the engine, not its round logic, so
 * agreement between the two scripts also checks `resolveRound`.
 *
 * How it works: a round's damage to each fighter depends only on that fighter's defense roll and the
 * other's attack roll, so damage to A and damage to B are independent, and each fighter's survival curve is
 * a 1-D chain over damage taken. The order of the two attacks only matters when both would drop in the
 * same round, and then the first attacker wins (the defender never strikes back), which is a fair coin.
 * Exits with code 1 if any metric is outside its target band.
 */
import { DUEL_CONFIG } from "../src/duel/config";
import { attackTotal, type DuelStats, damageReductionHalf, defenseTotal, maxHp, statArrays } from "../src/duel/rules";
import {
  Checker,
  collectMetrics,
  EXACT_TARGETS,
  finish,
  GEAR_TABLE_TARGETS,
  type Gear,
  type PairingResult,
  reportMetrics,
} from "./duel-targets";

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

/** P(damage = k half-points) for k = 0.. per attack, given (attack total − defense total) before dice. */
function damageDistribution(base: number, drHalf: number): Float64Array {
  const out: number[] = [];
  for (const [d, p] of DICE_DIFFERENCE) {
    const dmg = Math.max(0, 2 * (d + base) - drHalf);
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

/** The defender's survival curve against this attacker. Cached: the gear tables reuse each curve often. */
const curves = new Map<string, number[]>();
function survivalAgainst(attacker: DuelStats, defender: DuelStats): number[] {
  const base = attackTotal(attacker, defender, 0) - defenseTotal(defender, 0);
  const drHalf = damageReductionHalf(defender.stamina);
  const hpHalf = 2 * maxHp(defender.stamina);
  const key = `${base}|${drHalf}|${hpHalf}`;
  let curve = curves.get(key);
  if (!curve) curves.set(key, (curve = survivalCurve(damageDistribution(base, drHalf), hpHalf)));
  return curve;
}

/** Exact P(a wins) and expected number of rounds for a duel of `a` against `b`. */
function exactDuel(a: DuelStats, b: DuelStats): PairingResult {
  const survivalA = survivalAgainst(b, a);
  const survivalB = survivalAgainst(a, b);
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

// ---------------------------------------------------------------------------------------------------------
// Gear tables
// ---------------------------------------------------------------------------------------------------------

const BUILDS = statArrays();

/** The pairing averaged over every ordered pair of builds, with fixed gear on each side. */
function overAllBuilds(gearA: Gear, gearB: Gear): PairingResult {
  let winRate = 0;
  let meanRounds = 0;
  for (const x of BUILDS) {
    for (const y of BUILDS) {
      const r = exactDuel({ ...x, ...gearA }, { ...y, ...gearB });
      winRate += r.winRate;
      meanRounds += r.meanRounds;
    }
  }
  const pairs = BUILDS.length ** 2;
  return { winRate: winRate / pairs, meanRounds: meanRounds / pairs };
}

function allGear(): Gear[] {
  const gear: Gear[] = [];
  for (let weaponBonus = 0; weaponBonus <= DUEL_CONFIG.WEAPON_MAX; weaponBonus++) {
    for (let armorBonus = 0; armorBonus <= DUEL_CONFIG.ARMOR_MAX; armorBonus++) gear.push({ weaponBonus, armorBonus });
  }
  return gear;
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

function reportGearTables(checker: Checker): void {
  const t = GEAR_TABLE_TARGETS;
  const gear = allGear();
  const total = (g: Gear) => g.weaponBonus + g.armorBonus;
  const byGap = new Map<number, number[]>();
  const weaponOnly: number[] = [];
  const armorOnly: number[] = [];
  for (const weak of gear) {
    for (const strong of gear) {
      const gap = total(strong) - total(weak);
      if (gap <= 0) continue;
      const winRate = overAllBuilds(weak, strong).winRate * 100;
      byGap.set(gap, [...(byGap.get(gap) ?? []), winRate]);
      if (gap === 3 && weak.armorBonus === strong.armorBonus) weaponOnly.push(winRate);
      if (gap === 3 && weak.weaponBonus === strong.weaponBonus) armorOnly.push(winRate);
    }
  }
  const near = (expected: number, tolerance: number) => ({
    min: Number((expected - tolerance).toFixed(2)),
    max: Number((expected + tolerance).toFixed(2)),
  });

  console.log(`\nUnder-geared fighter's win % by total gear gap (any two gear sets that far apart, all builds):`);
  console.log(`  Gap  Win %   Spec`);
  for (const [gap, rates] of [...byGap].sort(([a], [b]) => a - b)) {
    const expected = t.winRateByGearGap[gap];
    const value =
      expected === undefined
        ? `${mean(rates).toFixed(1)} `
        : checker.check(mean(rates), near(expected, t.winRateTolerance), `gear gap ${gap} win rate`, 1);
    console.log(`  ${String(gap).padStart(3)}  ${value.padEnd(6)}  ${expected?.toFixed(1) ?? "—"}`);
  }
  const weaponValue = checker.check(
    mean(weaponOnly),
    near(t.weaponOnlyGap3, t.winRateTolerance),
    "weapon-only gap 3 win rate",
    1,
  );
  const armorValue = checker.check(
    mean(armorOnly),
    near(t.armorOnlyGap3, t.winRateTolerance),
    "armor-only gap 3 win rate",
    1,
  );
  console.log(
    `  Gap 3, weapon only: ${weaponValue} (spec ${t.weaponOnlyGap3}); armor only: ${armorValue} (spec ${t.armorOnlyGap3})`,
  );

  console.log(`\nMean rounds with equal gear, by weapon − armor (all gear with that difference, all builds):`);
  console.log(`  W−A  Rounds  Spec`);
  const byDifference = new Map<number, number[]>();
  for (const g of gear) {
    const diff = g.weaponBonus - g.armorBonus;
    byDifference.set(diff, [...(byDifference.get(diff) ?? []), overAllBuilds(g, g).meanRounds]);
  }
  for (const [diff, lengths] of [...byDifference].sort(([a], [b]) => a - b)) {
    const expected = t.roundsByWeaponMinusArmor[diff];
    const value =
      expected === undefined
        ? `${mean(lengths).toFixed(1)} `
        : checker.check(mean(lengths), near(expected, t.roundsTolerance), `weapon − armor ${diff} mean rounds`, 1);
    const sign = diff > 0 ? "+" : "";
    console.log(`  ${`${sign}${diff}`.padStart(3)}  ${value.padEnd(6)}  ${expected?.toFixed(1) ?? "—"}`);
  }
}

const verbose = process.argv.includes("--verbose");
console.log(
  `Duel balance (exact): ${BUILDS.length} builds, ${BUILDS.length ** 2} pairings, full gear ` +
    `(+${DUEL_CONFIG.WEAPON_MAX} weapon, +${DUEL_CONFIG.ARMOR_MAX} armor)\n`,
);
const started = performance.now();
const checker = new Checker();
reportMetrics(collectMetrics(exactDuel), EXACT_TARGETS, checker, verbose);
reportGearTables(checker);
console.log(`\nComputed in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
finish(checker);
