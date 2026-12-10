/**
 * Duel balance check by simulation: fights every ordered pairing of the seven builds at full gear, using
 * the real engine (`src/duel/rules.ts`), and compares the results with the targets in `duel-targets.ts`.
 *
 *   bun run balance:duel                         # 10,000 duels per pairing (under 10 seconds)
 *   bun run balance:duel --duels 3000 --seed 7   # faster, more noise
 *   bun run balance:duel --verbose               # also print every pairing's win rate and length
 *
 * Results are estimates: with 10,000 duels per pairing a build's field win rate is within about ±0.4 points
 * of the exact value. The simulation's bands (`SIMULATION_TARGETS`) are wider than the exact script's to
 * leave room for that. `duel-exact.ts` computes the exact values, and the spec's gear tables, in under a
 * second and should agree within that noise.
 * Exits with code 1 if any metric is outside its target band.
 */
import { type RandomSource, seededRandom } from "../src/duel/random";
import { createFighter, type DuelStats, runDuel, statArrays } from "../src/duel/rules";
import {
  Checker,
  collectMetrics,
  FULL_GEAR,
  finish,
  type PairingResult,
  reportMetrics,
  SIMULATION_TARGETS,
} from "./duel-targets";

type Options = { duels: number; seed: number; verbose: boolean };

function parseArgs(argv: string[]): Options {
  const opts: Options = { duels: 10_000, seed: 1, verbose: false };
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

/** Fights `duels` duels of `a` against `b`; returns a's win rate (0–1) and the mean number of rounds. */
function simulatePairing(a: DuelStats, b: DuelStats, duels: number, rng: RandomSource): PairingResult {
  const fa = createFighter("a", a);
  const fb = createFighter("b", b);
  let wins = 0;
  let rounds = 0;
  for (let i = 0; i < duels; i++) {
    const duel = runDuel(fa, fb, rng);
    if (duel.winnerId === "a") wins++;
    rounds += duel.rounds;
  }
  return { winRate: wins / duels, meanRounds: rounds / duels };
}

const opts = parseArgs(process.argv.slice(2));
const builds = statArrays().length;
console.log(
  `Duel balance (simulation): ${opts.duels.toLocaleString()} duels per pairing, ${builds} builds, ${builds ** 2} ` +
    `pairings, full gear (+${FULL_GEAR.weaponBonus} weapon, +${FULL_GEAR.armorBonus} armor), seed ${opts.seed}\n`,
);
const started = performance.now();
const rng = seededRandom(opts.seed);
const checker = new Checker();
reportMetrics(
  collectMetrics((a, b) => simulatePairing(a, b, opts.duels, rng)),
  SIMULATION_TARGETS,
  checker,
  opts.verbose,
);
console.log(`\nSimulated in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
finish(checker);
