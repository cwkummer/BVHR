/**
 * Plays a duel to completion and shapes the result for the wire and for storage. Pure: the random source and
 * the clock are passed in, so it is unit tested with a seeded source. The duel rules themselves live in
 * `../duel/rules.ts`.
 */
import type { DuelFighter, DuelReveal } from "shared/protocol";
import { DUEL_CONFIG, type DuelConfig } from "../duel/config";
import type { RandomSource } from "../duel/random";
import { createFighter, runDuel } from "../duel/rules";
import type { PlayerDuelStats } from "../player-identity";

/** Smallest and largest round length `DUEL_ROUND_MS` may set. */
const MIN_ROUND_MS = 50;
const MAX_ROUND_MS = 60_000;

/**
 * The duel config with the round length overridden by the optional `DUEL_ROUND_MS` environment variable
 * (whole milliseconds from 50 to 60,000). Anything else, or nothing, keeps the default in `DUEL_CONFIG`.
 */
export function duelConfigFromEnv(raw: string | undefined, base: DuelConfig = DUEL_CONFIG): DuelConfig {
  const ms = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(ms) && ms >= MIN_ROUND_MS && ms <= MAX_ROUND_MS ? { ...base, ROUND_MS: ms } : base;
}

export type Duelist = { id: string; username: string; stats: PlayerDuelStats };

export type PlayedDuel = {
  winnerId: string;
  loserId: string;
  reveal: DuelReveal;
  startedAt: number;
  /** When the last round has been shown: `startedAt + rounds × ROUND_MS`. */
  endsAt: number;
  roundMs: number;
};

/**
 * Fights `first` against `second` (the initiative coin decides who attacks first each round) and returns
 * the whole result. Round `n` is shown from `startedAt + (n − 1) × ROUND_MS`.
 */
export function playDuel(
  first: Duelist,
  second: Duelist,
  rng: RandomSource,
  now: number,
  config: DuelConfig = DUEL_CONFIG
): PlayedDuel {
  const a = createFighter(first.id, first.stats, config);
  const b = createFighter(second.id, second.stats, config);
  const result = runDuel(a, b, rng, config);

  const fighter = (d: Duelist, f: typeof a): DuelFighter => ({
    id: d.id,
    username: d.username,
    attack: f.stats.attack,
    defense: f.stats.defense,
    stamina: f.stats.stamina,
    weaponBonus: f.stats.weaponBonus,
    armorBonus: f.stats.armorBonus,
    maxHpHalf: f.maxHpHalf,
    drHalf: f.drHalf
  });

  const reveal: DuelReveal = {
    fighters: [fighter(first, a), fighter(second, b)],
    winnerId: result.winnerId,
    rounds: result.log.map((r) => ({
      round: r.round,
      firstAttackerId: r.firstAttackerId,
      attacks: r.attacks.map((x) => ({
        attackerId: x.attackerId,
        defenderId: x.defenderId,
        attackRoll: x.attackRoll,
        defenseRoll: x.defenseRoll,
        attackBonus: x.attackBonus,
        attackTotal: x.attackTotal,
        defenseTotal: x.defenseTotal,
        damageHalf: x.damageHalf,
        defenderHpHalf: x.defenderHpHalf
      }))
    }))
  };

  return {
    winnerId: result.winnerId,
    loserId: result.loserId,
    reveal,
    startedAt: now,
    endsAt: now + result.rounds * config.ROUND_MS,
    roundMs: config.ROUND_MS
  };
}
