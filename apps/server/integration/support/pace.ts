/**
 * The pace the test servers run at. The load test's fast pace and the integration suite share one set of timers, each a
 * tenth of its production length, so a number measured in one means the same in the other.
 */
import { TRAVEL_STEP_MS } from "shared/building-map";
import { DUEL_CONFIG } from "shared/duel-config";

export type Pace = {
  /** Production length multiplied by this. */
  scale: number;
  stepMs: number;
  roundMs: number;
  /** How long late duel choices still count after a round ends. */
  graceMs: number;
  tripAnnounceMs: number;
  matchMinutes: number;
  /** Seconds after the match starts that a player who has not connected forfeits. */
  noShowSeconds: number;
  /** Seconds a player who dropped may stay away before they forfeit. */
  absentSeconds: number;
};

/** The pace of the real game (the trip announcement batch is the room's 1 second; the match limit 20 minutes). */
export const paceAt = (scale: number): Pace => ({
  scale,
  stepMs: Math.round(TRAVEL_STEP_MS * scale),
  roundMs: Math.round(DUEL_CONFIG.ROUND_MS * scale),
  graceMs: Math.round(DUEL_CONFIG.ACTION_GRACE_MS * scale),
  tripAnnounceMs: Math.round(1_000 * scale),
  matchMinutes: Math.round(20 * scale),
  // The room's defaults (`match-config.ts`: 30 s and 60 s); the settings take whole seconds, at least one.
  noShowSeconds: Math.max(1, Math.round(30 * scale)),
  absentSeconds: Math.max(1, Math.round(60 * scale)),
});

/** A tenth of production: 500 ms steps, 275 ms rounds with a 25 ms grace period, trips announced after 100 ms, 3 s to connect and 6 s away. */
export const FAST_PACE = paceAt(0.1);
