/**
 * Pure helpers for showing a duel from its resolved rounds, shared by the client and the tests.
 */
import type { DuelFighter, DuelRound } from "./protocol";

/** Hit points left per fighter id (half-points) after the given resolved rounds; full health before any attack. */
export function hpAfterRounds(fighters: readonly DuelFighter[], rounds: readonly DuelRound[]): Record<string, number> {
  const hp: Record<string, number> = {};
  for (const f of fighters) hp[f.id] = f.maxHpHalf;
  for (const r of rounds) for (const a of r.attacks) hp[a.defenderId] = a.defenderHpHalf;
  return hp;
}

/** Fraction (0 to 1) of the current round still to run, for the countdown bar: 1 at its start, 0 at its end. */
export function roundTimeLeft(startedAt: number, endsAt: number, now: number): number {
  const length = endsAt - startedAt;
  if (length <= 0) return 0;
  return Math.min(1, Math.max(0, (endsAt - now) / length));
}
