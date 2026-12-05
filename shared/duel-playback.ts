/**
 * Pure playback of a pre-decided duel: given the reveal and the clock, which attacks have happened, how much
 * HP each fighter has left, and whether the duel is over. Round `n` (1-based) starts at
 * `startedAt + (n - 1) × roundMs`; its second attack (if any) lands half a round later.
 */
import type { DuelAttack, DuelReveal } from "./protocol";

export type PlaybackEvent = { at: number; round: number; attack: DuelAttack };

export type DuelFrame = {
  /** Attacks that have already happened, oldest first. */
  events: PlaybackEvent[];
  /** HP left per fighter id, in half-points. */
  hpHalf: Record<string, number>;
  /** Round currently being shown (1-based), or the last round once the duel is over. */
  round: number;
  over: boolean;
};

export function duelFrame(reveal: DuelReveal, startedAt: number, roundMs: number, now: number): DuelFrame {
  const hpHalf: Record<string, number> = {};
  for (const f of reveal.fighters) hpHalf[f.id] = f.maxHpHalf;
  const events: PlaybackEvent[] = [];
  for (const r of reveal.rounds) {
    r.attacks.forEach((attack, i) => {
      const at = startedAt + (r.round - 1) * roundMs + (i * roundMs) / 2;
      if (now >= at) {
        events.push({ at, round: r.round, attack });
        hpHalf[attack.defenderId] = attack.defenderHpHalf;
      }
    });
  }
  const total = reveal.rounds.length;
  const elapsedRounds = Math.floor((now - startedAt) / roundMs) + 1;
  const round = Math.max(1, Math.min(total, elapsedRounds));
  return { events, hpHalf, round, over: now >= startedAt + total * roundMs };
}
