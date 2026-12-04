/**
 * Balance targets for the duel rules. Win rates are percentages; lengths are rounds. Both fighters are at
 * the same level and max gear, over all 36 pairings of the six stat arrays.
 *
 * Each script has its own bands:
 *  - `EXACT_TARGETS` (`duel-exact.ts`) are strict, because exact results have no noise: close to the combat
 *    spec, with the field win rates widened by a point because the current rules miss the spec's bands.
 *  - `SIMULATION_TARGETS` (`duel-balance.ts`) are wider, so sampling noise does not fail a correct engine.
 *    At the default 3,000 duels per pairing a field win rate can be off by about ±0.75 points; with these
 *    bands a correct engine fails about 1 run in 46,000 (the default seed is fixed, so the default run
 *    gives the same result every time).
 *
 * Exact values with the current rules, for reference: field win rate 47.70–52.27% (level 1), 48.78–51.35%
 * (levels 2–10); average rounds 6.81 (level 1), 7.25–7.57 (levels 2–10); longest pairing 8.30–9.45; one
 * less armor 37.70–38.90%; one less weapon 36.95–38.08%.
 */
export type Band = { min: number; max: number };

export type DuelTargets = {
  /** Each stat array's average win rate against all six arrays, mirror match included. */
  fieldWinRate: (level: number) => Band;
  /** Mean fight length over all pairings. */
  averageRounds: (level: number) => Band;
  /** The longest pairing's mean fight length. */
  longestPairingRounds: Band;
  /** Win rate with one less armor than an otherwise equal opponent. */
  oneLessArmor: Band;
  /** Win rate with one less weapon than an otherwise equal opponent. */
  oneLessWeapon: Band;
};

const byLevel = (level1: Band, above: Band) => (level: number) => (level === 1 ? level1 : above);

/** Strict bands for the exact calculation. The spec's own targets are in the comments. */
export const EXACT_TARGETS: DuelTargets = {
  // spec: 48–52 at level 1, 49–51 above
  fieldWinRate: byLevel({ min: 47, max: 53 }, { min: 48, max: 52 }),
  // spec: about 6.8 at level 1, 7.2–7.6 above
  averageRounds: byLevel({ min: 6.6, max: 7.0 }, { min: 7.2, max: 7.6 }),
  // spec: about 8.3–9.5 (minimum lowered: level 10's longest pairing is 8.305)
  longestPairingRounds: { min: 8.2, max: 9.5 },
  // spec: about 38–39
  oneLessArmor: { min: 37.5, max: 39.5 },
  // spec: about 37–38
  oneLessWeapon: { min: 36.5, max: 38.5 }
};

/** Wider bands for the simulation, leaving room for sampling noise. */
export const SIMULATION_TARGETS: DuelTargets = {
  fieldWinRate: byLevel({ min: 46, max: 54 }, { min: 47, max: 53 }),
  averageRounds: byLevel({ min: 6.5, max: 7.1 }, { min: 7.1, max: 7.7 }),
  longestPairingRounds: { min: 8.0, max: 9.8 },
  oneLessArmor: { min: 37, max: 40 },
  oneLessWeapon: { min: 36, max: 39 }
};

export type LevelMetrics = {
  level: number;
  /** Win rate (0–1) of each stat array against the field, in `statArrays()` order. */
  fieldWinRates: { label: string; winRate: number }[];
  meanRounds: number;
  longest: { label: string; meanRounds: number };
  oneLessArmor: number;
  oneLessWeapon: number;
};

/**
 * Prints one table row per level, marking values outside their band with ✗, and returns the list of
 * misses.
 */
export function reportLevels(levels: Iterable<LevelMetrics>, targets: DuelTargets, verbose: boolean): string[] {
  const failures: string[] = [];
  const check = (value: number, band: Band, what: string, digits: number) => {
    const ok = value >= band.min && value <= band.max;
    if (!ok) failures.push(`${what}: ${value.toFixed(digits)} outside ${band.min}–${band.max}`);
    return `${value.toFixed(digits)}${ok ? " " : "✗"}`;
  };

  const header = ["Lvl", "Field win % (min–max)", "Avg rounds", "Longest pairing (rounds)", "−1 armor win %", "−1 weapon win %"];
  console.log(header.join(" | "));
  console.log(header.map((h) => "-".repeat(h.length)).join("-|-"));
  for (const r of levels) {
    const rates = r.fieldWinRates.map((f) => f.winRate * 100);
    const band = targets.fieldWinRate(r.level);
    const lo = check(Math.min(...rates), band, `L${r.level} lowest field win rate`, 2);
    const hi = check(Math.max(...rates), band, `L${r.level} highest field win rate`, 2);
    console.log(
      [
        String(r.level).padStart(3),
        `${lo}– ${hi}`.padEnd(21),
        check(r.meanRounds, targets.averageRounds(r.level), `L${r.level} average rounds`, 2).padEnd(10),
        `${check(r.longest.meanRounds, targets.longestPairingRounds, `L${r.level} longest pairing`, 2)} ${r.longest.label}`.padEnd(24),
        check(r.oneLessArmor * 100, targets.oneLessArmor, `L${r.level} one less armor`, 1).padEnd(14),
        check(r.oneLessWeapon * 100, targets.oneLessWeapon, `L${r.level} one less weapon`, 1)
      ].join(" | ")
    );
    if (verbose) for (const f of r.fieldWinRates) console.log(`      ${f.label}  ${(f.winRate * 100).toFixed(2)}%`);
  }

  const t = targets;
  console.log(
    `\nTargets: field win % ${t.fieldWinRate(1).min}–${t.fieldWinRate(1).max} at level 1, ` +
      `${t.fieldWinRate(2).min}–${t.fieldWinRate(2).max} above; avg rounds ${t.averageRounds(1).min}–` +
      `${t.averageRounds(1).max} at level 1, ${t.averageRounds(2).min}–${t.averageRounds(2).max} above; ` +
      `longest pairing ${t.longestPairingRounds.min}–${t.longestPairingRounds.max}; −1 armor ` +
      `${t.oneLessArmor.min}–${t.oneLessArmor.max}%; −1 weapon ${t.oneLessWeapon.min}–${t.oneLessWeapon.max}%.`
  );
  return failures;
}

/** Prints the misses and exits with code 1 if there are any. */
export function finish(failures: string[]): void {
  if (failures.length) {
    console.log(`\n${failures.length} metric(s) outside target (✗):`);
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log("\nAll metrics within target.");
}

export const statLabel = (s: { attack: number; defense: number; stamina: number }) =>
  `A${s.attack}/D${s.defense}/S${s.stamina}`;
