/**
 * Live duels, round by round: building a duel's fighters, and resolving one round from the actions chosen.
 * Pure: the random source and the clock are passed in, so it is unit tested with a seeded source. The duel
 * rules themselves live in `../duel/rules.ts`.
 */
import type { DuelAction, DuelFighter, DuelRound } from "shared/protocol";
import { DUEL_CONFIG, type DuelConfig } from "../duel/config";
import type { RandomSource } from "../duel/random";
import { createFighter, type DuelStats, type Fighter, resolveRound } from "../duel/rules";

/** Smallest and largest round length `DUEL_ROUND_MS` may set. */
const MIN_ROUND_MS = 50;
const MAX_ROUND_MS = 60_000;

/** Largest grace period `DUEL_ACTION_GRACE_MS` may set (0 is allowed: late choices then never count). */
const MAX_GRACE_MS = 5_000;

/**
 * The duel config with the round length and the grace period for late choices overridden by the optional
 * `DUEL_ROUND_MS` (whole milliseconds from 50 to 60,000) and `DUEL_ACTION_GRACE_MS` (whole milliseconds from 0 to
 * 5,000) environment variables. Anything else, or nothing, keeps the default in `DUEL_CONFIG`; each is checked alone.
 */
export function duelConfigFromEnv(
  raw: string | undefined,
  graceRaw?: string,
  base: DuelConfig = DUEL_CONFIG,
): DuelConfig {
  const ms = raw === undefined ? NaN : Number(raw);
  const grace = graceRaw === undefined || graceRaw === "" ? NaN : Number(graceRaw);
  return {
    ...base,
    ...(Number.isInteger(ms) && ms >= MIN_ROUND_MS && ms <= MAX_ROUND_MS ? { ROUND_MS: ms } : {}),
    ...(Number.isInteger(grace) && grace >= 0 && grace <= MAX_GRACE_MS ? { ACTION_GRACE_MS: grace } : {}),
  };
}

/** When a round that ends (for the players) at `roundEndsAt` is resolved: after the grace for late choices. */
export function roundResolveAt(roundEndsAt: number, config: Pick<DuelConfig, "ACTION_GRACE_MS">): number {
  return roundEndsAt + config.ACTION_GRACE_MS;
}

/** Whether a choice arriving at `now` still counts for a round that ends at `roundEndsAt` (see `ACTION_GRACE_MS`). */
export function isActionOnTime(now: number, roundEndsAt: number, config: Pick<DuelConfig, "ACTION_GRACE_MS">): boolean {
  return now < roundResolveAt(roundEndsAt, config);
}

/** A player about to duel: their stats and the hit points (half-points) they bring, which carry over from earlier duels. */
export type Duelist = { id: string; username: string; stats: DuelStats; hpHalf: number };

/** A player's maximum hit points (half-points) for the stats they chose: what they start the match with. */
export function maxHpHalfFor(stats: DuelStats, config: DuelConfig = DUEL_CONFIG): number {
  return createFighter("max-hp", stats, config).maxHpHalf;
}

/** The two fighters of a new duel as sent to the players (and stored), each with the hit points they bring. */
export function createDuelFighters(
  first: Duelist,
  second: Duelist,
  config: DuelConfig = DUEL_CONFIG,
): [DuelFighter, DuelFighter] {
  const wire = (d: Duelist): DuelFighter => {
    const f = createFighter(d.id, d.stats, config);
    return {
      id: d.id,
      username: d.username,
      attack: f.stats.attack,
      defense: f.stats.defense,
      stamina: f.stats.stamina,
      weaponBonus: f.stats.weaponBonus,
      armorBonus: f.stats.armorBonus,
      maxHpHalf: f.maxHpHalf,
      startHpHalf: d.hpHalf,
      drHalf: f.drHalf,
    };
  };
  return [wire(first), wire(second)];
}

export type ResolvedRound = {
  round: DuelRound;
  /** Hit points left per fighter after the round, in half-points. */
  hpHalf: [number, number];
  defeatedId: string | null;
  fledIds: string[];
  /** True when this round ended the duel: someone was defeated or fled. */
  over: boolean;
};

/**
 * Resolves round number `roundNumber` for the two fighters, who have `hpHalf` hit points left, given what each
 * chose (a missing choice attacks). Returns the round as sent to the players and the fighters' new hit points.
 */
export function resolveDuelRound(
  fighters: readonly [DuelFighter, DuelFighter],
  hpHalf: readonly [number, number],
  roundNumber: number,
  actions: Readonly<Record<string, DuelAction>>,
  rng: RandomSource,
  config: DuelConfig = DUEL_CONFIG,
): ResolvedRound {
  const toFighter = (f: DuelFighter, hp: number): Fighter => ({
    id: f.id,
    stats: {
      attack: f.attack,
      defense: f.defense,
      stamina: f.stamina,
      weaponBonus: f.weaponBonus,
      armorBonus: f.armorBonus,
    },
    maxHpHalf: f.maxHpHalf,
    drHalf: f.drHalf,
    hpHalf: hp,
  });
  const state = {
    round: roundNumber - 1,
    fighters: [toFighter(fighters[0], hpHalf[0]), toFighter(fighters[1], hpHalf[1])] as [Fighter, Fighter],
    winnerId: null,
  };
  const { state: next, result } = resolveRound(state, rng, config, actions);
  const round: DuelRound = {
    round: result.round,
    firstAttackerId: result.firstAttackerId,
    actions: result.actions,
    attacks: result.attacks.map((x) => ({
      attackerId: x.attackerId,
      defenderId: x.defenderId,
      attackRoll: x.attackRoll,
      defenseRoll: x.defenseRoll,
      attackBonus: x.attackBonus,
      attackTotal: x.attackTotal,
      defenseTotal: x.defenseTotal,
      damageHalf: x.damageHalf,
      defenderHpHalf: x.defenderHpHalf,
    })),
    fledIds: result.fledIds,
  };
  return {
    round,
    hpHalf: [next.fighters[0].hpHalf, next.fighters[1].hpHalf],
    defeatedId: result.defeatedId,
    fledIds: result.fledIds,
    over: result.defeatedId !== null || result.fledIds.length > 0,
  };
}
