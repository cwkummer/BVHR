/**
 * Balance targets for the duel rules, shared by `duel-balance.ts` (simulation) and `duel-exact.ts` (exact
 * probabilities). Win rates are percentages; lengths are rounds. Both fighters are at the same level and
 * max gear, over all 36 pairings of the six stat arrays.
 *
 * These are the targets from the combat spec. With the current rules the exact field win rates are
 * 47.70–52.27% at level 1 and 48.78–51.35% at levels 2–10, slightly wider than the spec's bands, so those
 * checks miss by up to about 0.35 points until either the rules or the targets change.
 */
export type Band = { min: number; max: number };

export const DUEL_TARGETS = {
  /** Each stat array's average win rate against all six arrays (mirror match included). */
  fieldWinRate: (level: number): Band => (level === 1 ? { min: 48, max: 52 } : { min: 49, max: 51 }),
  /** Mean fight length over all pairings ("about 6.8" at level 1). */
  averageRounds: (level: number): Band => (level === 1 ? { min: 6.6, max: 7.0 } : { min: 7.2, max: 7.6 }),
  /** The longest pairing's mean fight length ("about 8.3–9.5"). */
  longestPairingRounds: { min: 8.3, max: 9.5 } as Band,
  /** Win rate with one less armor than an otherwise equal opponent ("about 38–39%"). */
  oneLessArmor: { min: 37.5, max: 39.5 } as Band,
  /** Win rate with one less weapon than an otherwise equal opponent ("about 37–38%"). */
  oneLessWeapon: { min: 36.5, max: 38.5 } as Band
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
export function reportLevels(levels: Iterable<LevelMetrics>, verbose: boolean): string[] {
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
    const band = DUEL_TARGETS.fieldWinRate(r.level);
    const lo = check(Math.min(...rates), band, `L${r.level} lowest field win rate`, 2);
    const hi = check(Math.max(...rates), band, `L${r.level} highest field win rate`, 2);
    console.log(
      [
        String(r.level).padStart(3),
        `${lo}– ${hi}`.padEnd(21),
        check(r.meanRounds, DUEL_TARGETS.averageRounds(r.level), `L${r.level} average rounds`, 2).padEnd(10),
        `${check(r.longest.meanRounds, DUEL_TARGETS.longestPairingRounds, `L${r.level} longest pairing`, 2)} ${r.longest.label}`.padEnd(24),
        check(r.oneLessArmor * 100, DUEL_TARGETS.oneLessArmor, `L${r.level} one less armor`, 1).padEnd(14),
        check(r.oneLessWeapon * 100, DUEL_TARGETS.oneLessWeapon, `L${r.level} one less weapon`, 1)
      ].join(" | ")
    );
    if (verbose) for (const f of r.fieldWinRates) console.log(`      ${f.label}  ${(f.winRate * 100).toFixed(2)}%`);
  }

  const t = DUEL_TARGETS;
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
