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
};

/** The pace of the real game (the trip announcement batch is the room's 1 second; the match limit 20 minutes). */
export const paceAt = (scale: number): Pace => ({
  scale,
  stepMs: Math.round(TRAVEL_STEP_MS * scale),
  roundMs: Math.round(DUEL_CONFIG.ROUND_MS * scale),
  graceMs: Math.round(DUEL_CONFIG.ACTION_GRACE_MS * scale),
  tripAnnounceMs: Math.round(1_000 * scale),
  matchMinutes: Math.round(20 * scale),
});

/** A tenth of production: 500 ms steps, 275 ms rounds with a 25 ms grace period, trips announced after 100 ms. */
export const FAST_PACE = paceAt(0.1);
