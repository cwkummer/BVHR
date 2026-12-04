/**
 * Duel balance check by simulation: fights every pairing of the six stat arrays at each level, with both
 * fighters at the same level and max gear, using the real engine (`src/duel/rules.ts`), and compares the
 * results with the targets in `duel-targets.ts`.
 *
 *   bun run balance:duel                         # 3,000 duels per pairing, levels 1–10 (about 25 seconds)
 *   bun run balance:duel --duels 10000 --seed 7  # slower, less noise (about 75 seconds)
 *   bun run balance:duel --verbose               # also print each stat array's win rate per level
 *
 * Results are estimates: with 3,000 duels per pairing a field win rate is within about ±0.75 points of the
 * exact value (±0.4 at 10,000). The simulation's bands (`SIMULATION_TARGETS`) are wider than the exact
 * script's to leave room for that: a correct engine fails about 1 run in 46,000 at 3,000. `duel-exact.ts` computes the exact values in seconds and should agree within
 * that noise.
 * Exits with code 1 if any metric is outside its target band.
 */
import { DUEL_CONFIG } from "../src/duel/config";
import { seededRandom, type RandomSource } from "../src/duel/random";
import { createFighter, runDuel, statArrays, type CoreStats } from "../src/duel/rules";
import { SIMULATION_TARGETS, finish, reportLevels, statLabel, type LevelMetrics } from "./duel-targets";

type Options = { duels: number; seed: number; verbose: boolean };

function parseArgs(argv: string[]): Options {
  const opts: Options = { duels: 3_000, seed: 1, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--duels") opts.duels = Number(argv[++i]);
    else if (arg === "--seed") opts.seed = Number(argv[++i]);
    else if (arg === "--verbose") opts.verbose = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!Number.isInteger(opts.duels) || opts.duels < 1) throw new Error("--duels must be a positive whole number");
  return opts;
}

type Gear = { weaponBonus: number; armorBonus: number };
const MAX_GEAR: Gear = { weaponBonus: DUEL_CONFIG.WEAPON_MAX, armorBonus: DUEL_CONFIG.ARMOR_MAX };

/** Fights `duels` duels of `a` against `b`; returns a's win rate (0–1) and the mean number of rounds. */
function simulatePairing(a: CoreStats & Gear, b: CoreStats & Gear, level: number, duels: number, rng: RandomSource) {
  const fa = createFighter("a", { ...a, level });
  const fb = createFighter("b", { ...b, level });
  let wins = 0;
  let rounds = 0;
  for (let i = 0; i < duels; i++) {
    const duel = runDuel(fa, fb, rng);
    if (duel.winnerId === "a") wins++;
    rounds += duel.rounds;
  }
  return { winRate: wins / duels, meanRounds: rounds / duels };
}

function simulateLevel(level: number, duels: number, rng: RandomSource): LevelMetrics {
  const arrays = statArrays();
  const n = arrays.length;
  const field = Array<number>(n).fill(0);
  let totalRounds = 0;
  let longest = { label: "", meanRounds: 0 };
  let armorDown = 0;
  let weaponDown = 0;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const a = { ...arrays[i], ...MAX_GEAR };
      const b = { ...arrays[j], ...MAX_GEAR };
      const even = simulatePairing(a, b, level, duels, rng);
      field[i] += even.winRate / n;
      totalRounds += even.meanRounds;
      if (even.meanRounds > longest.meanRounds) {
        longest = { label: `${statLabel(arrays[i])} v ${statLabel(arrays[j])}`, meanRounds: even.meanRounds };
      }
      armorDown += simulatePairing({ ...a, armorBonus: a.armorBonus - 1 }, b, level, duels, rng).winRate;
      weaponDown += simulatePairing({ ...a, weaponBonus: a.weaponBonus - 1 }, b, level, duels, rng).winRate;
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

function* simulateAllLevels(opts: Options): Generator<LevelMetrics> {
  const rng = seededRandom(opts.seed);
  for (let level = DUEL_CONFIG.MIN_LEVEL; level <= DUEL_CONFIG.MAX_LEVEL; level++) yield simulateLevel(level, opts.duels, rng);
}

const opts = parseArgs(process.argv.slice(2));
console.log(
  `Duel balance (simulation): ${opts.duels.toLocaleString()} duels per pairing, ${statArrays().length ** 2} pairings, ` +
    `levels ${DUEL_CONFIG.MIN_LEVEL}–${DUEL_CONFIG.MAX_LEVEL}, max gear (+${MAX_GEAR.weaponBonus} weapon, ` +
    `+${MAX_GEAR.armorBonus} armor), seed ${opts.seed}\n`
);
const started = performance.now();
const failures = reportLevels(simulateAllLevels(opts), SIMULATION_TARGETS, opts.verbose);
console.log(`Simulated in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
finish(failures);
