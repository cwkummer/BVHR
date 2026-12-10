/**
 * Balance targets for the duel rules (revision 4), plus the code both balance scripts share. Win rates are
 * percentages; lengths are rounds. Unless a metric says otherwise, both fighters have full gear (+7 weapon,
 * +5 armor) and the metric covers all 49 ordered pairings of the seven builds.
 *
 * Each script has its own bands:
 *  - `EXACT_TARGETS` (`duel-exact.ts`) are strict, because exact results have no noise: about ±0.3 to ±0.5
 *    around the figures in the combat spec.
 *  - `SIMULATION_TARGETS` (`duel-balance.ts`) are wider, so sampling noise does not fail a correct engine.
 *    At the default 10,000 duels per pairing, a build's field win rate is within about ±0.4 points of the
 *    exact value, and each band leaves about 4 standard errors of room or more. The default seed is fixed, so
 *    the default run gives the same result every time.
 *
 * Exact values with the current rules, for reference: field win rate 47.26% (A5/D4/S3) to 52.74%
 * (A4/D3/S5), 50.01% for A4/D4/S4; average 5.78 rounds; shortest pairing 3.94 rounds, longest 8.40; one
 * less weapon 38.85%; one less armor 39.60%.
 */
import { DUEL_CONFIG } from "../src/duel/config";
import { type CoreStats, type DuelStats, statArrays } from "../src/duel/rules";

export type Band = { min: number; max: number };

export type DuelTargets = {
  /** Each build's average win rate against all seven builds, mirror match included. */
  fieldWinRate: Band;
  /** Mean fight length over all pairings. */
  averageRounds: Band;
  /** The shortest and the longest pairing's mean fight length. */
  shortestPairingRounds: Band;
  longestPairingRounds: Band;
  /** Win rate with one less weapon, or one less armor, than an otherwise equal opponent. */
  oneLessWeapon: Band;
  oneLessArmor: Band;
};

/** Strict bands for the exact calculation. The spec's figures are in the comments. */
export const EXACT_TARGETS: DuelTargets = {
  fieldWinRate: { min: 47, max: 53 }, // spec: 47.3–52.7
  averageRounds: { min: 5.6, max: 6.0 }, // spec: about 5.8
  shortestPairingRounds: { min: 3.7, max: 4.1 }, // spec: about 3.9
  longestPairingRounds: { min: 8.1, max: 8.7 }, // spec: about 8.4
  oneLessWeapon: { min: 38.3, max: 39.3 }, // spec: about 39 (38.8)
  oneLessArmor: { min: 39.1, max: 40.1 }, // spec: about 40 (39.6)
};

/** Wider bands for the simulation, leaving room for sampling noise. */
export const SIMULATION_TARGETS: DuelTargets = {
  fieldWinRate: { min: 46.5, max: 53.5 },
  averageRounds: { min: 5.5, max: 6.1 },
  shortestPairingRounds: { min: 3.6, max: 4.2 },
  longestPairingRounds: { min: 7.9, max: 8.9 },
  oneLessWeapon: { min: 38, max: 39.6 },
  oneLessArmor: { min: 38.8, max: 40.4 },
};

/**
 * Exact-script-only checks against the spec's gear tables. Each is checked within ±`tolerance` of the
 * spec's figure; gaps or differences the spec does not list are printed but not checked.
 */
export const GEAR_TABLE_TARGETS = {
  /**
   * Under-geared fighter's win rate (%) by total gear gap: any two gear sets whose weapon + armor totals
   * differ by the gap, averaged over all builds.
   */
  winRateByGearGap: { 1: 39.1, 2: 29.2, 3: 20.8, 4: 14.1, 5: 9.2, 6: 5.7, 7: 3.5, 8: 2.0, 10: 0.6 } as Record<
    number,
    number
  >,
  /** The same with only the weapon different, or only the armor, at a gap of 3. */
  weaponOnlyGap3: 18.2,
  armorOnlyGap3: 26.9,
  winRateTolerance: 0.5,
  /** Mean fight length with equal gear, by weapon − armor, averaged over all gear with that difference. */
  roundsByWeaponMinusArmor: {
    [-5]: 29.7,
    [-4]: 22.1,
    [-3]: 16.8,
    [-2]: 14.0,
    [-1]: 11.4,
    0: 9.3,
    1: 7.6,
    2: 6.3,
    3: 5.4,
    4: 4.8,
    5: 4.3,
    6: 3.7,
    7: 3.3,
  } as Record<number, number>,
  roundsTolerance: 0.3,
};

/** The result of one pairing: a's win rate (0–1) against b, and the mean number of rounds. */
export type PairingResult = { winRate: number; meanRounds: number };
export type Gear = Pick<DuelStats, "weaponBonus" | "armorBonus">;

export const FULL_GEAR: Gear = { weaponBonus: DUEL_CONFIG.WEAPON_MAX, armorBonus: DUEL_CONFIG.ARMOR_MAX };

export type DuelMetrics = {
  builds: CoreStats[];
  /** pairings[i][j] is build i against build j, both at full gear. */
  pairings: PairingResult[][];
  /** Win rate (0–1) of each build against the field, in `builds` order. */
  fieldWinRates: number[];
  meanRounds: number;
  shortest: { label: string; meanRounds: number };
  longest: { label: string; meanRounds: number };
  oneLessWeapon: number;
  oneLessArmor: number;
};

/**
 * Plays every ordered pairing of the builds at full gear, and again with the first fighter one weapon
 * point and one armor point short, through `pair` (exact or simulated).
 */
export function collectMetrics(pair: (a: DuelStats, b: DuelStats) => PairingResult): DuelMetrics {
  const builds = statArrays();
  const n = builds.length;
  const pairings: PairingResult[][] = [];
  const fieldWinRates = Array<number>(n).fill(0);
  let totalRounds = 0;
  let shortest = { label: "", meanRounds: Infinity };
  let longest = { label: "", meanRounds: 0 };
  let weaponDown = 0;
  let armorDown = 0;

  for (let i = 0; i < n; i++) {
    pairings.push([]);
    for (let j = 0; j < n; j++) {
      const a: DuelStats = { ...builds[i], ...FULL_GEAR };
      const b: DuelStats = { ...builds[j], ...FULL_GEAR };
      const even = pair(a, b);
      pairings[i].push(even);
      fieldWinRates[i] += even.winRate / n;
      totalRounds += even.meanRounds;
      const label = `${statLabel(builds[i])} v ${statLabel(builds[j])}`;
      if (even.meanRounds < shortest.meanRounds) shortest = { label, meanRounds: even.meanRounds };
      if (even.meanRounds > longest.meanRounds) longest = { label, meanRounds: even.meanRounds };
      weaponDown += pair({ ...a, weaponBonus: a.weaponBonus - 1 }, b).winRate;
      armorDown += pair({ ...a, armorBonus: a.armorBonus - 1 }, b).winRate;
    }
  }
  return {
    builds,
    pairings,
    fieldWinRates,
    meanRounds: totalRounds / (n * n),
    shortest,
    longest,
    oneLessWeapon: weaponDown / (n * n),
    oneLessArmor: armorDown / (n * n),
  };
}

/** Collects misses and formats checked values with a ✗ when outside their band. */
export class Checker {
  readonly failures: string[] = [];

  check(value: number, band: Band, what: string, digits: number): string {
    const ok = value >= band.min && value <= band.max;
    if (!ok) this.failures.push(`${what}: ${value.toFixed(digits)} outside ${band.min}–${band.max}`);
    return `${value.toFixed(digits)}${ok ? " " : "✗"}`;
  }
}

/** Prints the full-gear metrics against `targets`, recording misses in `checker`. */
export function reportMetrics(m: DuelMetrics, targets: DuelTargets, checker: Checker, verbose: boolean): void {
  const t = targets;
  const range = (b: Band) => `${b.min}–${b.max}`;
  const row = (name: string, value: string, band: Band, note = "") =>
    console.log(`${name.padEnd(28)} ${value.padEnd(9)} ${range(band).padEnd(11)} ${note}`);

  console.log(`${"Metric".padEnd(28)} ${"Value".padEnd(9)} ${"Target".padEnd(11)} Notes`);
  console.log(`${"-".repeat(28)} ${"-".repeat(9)} ${"-".repeat(11)} ${"-".repeat(24)}`);
  m.builds.forEach((build, i) => {
    const label = statLabel(build);
    row(
      `Field win % ${label}`,
      checker.check(m.fieldWinRates[i] * 100, t.fieldWinRate, `${label} field win rate`, 2),
      t.fieldWinRate,
    );
  });
  row("Average rounds", checker.check(m.meanRounds, t.averageRounds, "average rounds", 2), t.averageRounds);
  row(
    "Shortest pairing (rounds)",
    checker.check(m.shortest.meanRounds, t.shortestPairingRounds, "shortest pairing", 2),
    t.shortestPairingRounds,
    m.shortest.label,
  );
  row(
    "Longest pairing (rounds)",
    checker.check(m.longest.meanRounds, t.longestPairingRounds, "longest pairing", 2),
    t.longestPairingRounds,
    m.longest.label,
  );
  row("−1 weapon win %", checker.check(m.oneLessWeapon * 100, t.oneLessWeapon, "one less weapon", 2), t.oneLessWeapon);
  row("−1 armor win %", checker.check(m.oneLessArmor * 100, t.oneLessArmor, "one less armor", 2), t.oneLessArmor);

  if (verbose) {
    const labels = m.builds.map(statLabel);
    console.log(`\nWin % of the row build against the column build (mean rounds in brackets):`);
    console.log(`${"".padEnd(9)}${labels.map((l) => l.padStart(15)).join("")}`);
    m.pairings.forEach((rowResults, i) => {
      const cells = rowResults.map((p) => `${(p.winRate * 100).toFixed(1)} (${p.meanRounds.toFixed(1)})`.padStart(15));
      console.log(`${labels[i].padEnd(9)}${cells.join("")}`);
    });
  }
}

/** Prints the misses and exits with code 1 if there are any. */
export function finish(checker: Checker): void {
  if (checker.failures.length) {
    console.log(`\n${checker.failures.length} metric(s) outside target (✗):`);
    for (const f of checker.failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log("\nAll metrics within target.");
}

export const statLabel = (s: { attack: number; defense: number; stamina: number }) =>
  `A${s.attack}/D${s.defense}/S${s.stamina}`;
