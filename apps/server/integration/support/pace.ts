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
  /** How often a client pings the room, and how long the room lets a socket stay silent before it counts as dropped. */
  pingMs: number;
  socketSilenceMs: number;
  /** How often the room looks for silent sockets, and how long a finished match waits to retry saving its result. */
  livenessCheckMs: number;
  finalizeRetryMs: number;
  /** How often a player waiting in the lobby asks whether a match is ready. */
  lobbyPollMs: number;
  /** The longest a hunter waits in a building, from its own arrival, for the duel with a player who is on the way there. */
  incomingWaitMs: number;
};

/**
 * The fastest a client polls the lobby, the real client's one second: joins are limited to 120 a minute per user, a
 * limit set in the Worker's configuration that no pace changes, so a tenth of a second would be refused.
 */
export const MIN_LOBBY_POLL_MS = 1_000;

/** The shortest silence limit and silence check a pace uses: less would drop healthy sockets when the test process stalls. */
export const MIN_SOCKET_SILENCE_MS = 3_000;
export const MIN_LIVENESS_CHECK_MS = 1_000;
/** The shortest ping interval a pace uses. */
export const MIN_PING_MS = 1_000;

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
  // The room's defaults (`room/liveness.ts`: a ping every 5 s, 15 s of silence, a check every 5 s; the finalize retry in `match-config.ts`).
  // The ping, the silence limit and the check for it are not shrunk below 1 s, 3 s and 1 s (production: 5 s, 15 s and
  // 5 s; a tenth would be 500 ms, 1.5 s and 500 ms), so a busy test process does not get its healthy sockets dropped.
  pingMs: Math.max(MIN_PING_MS, Math.round(5_000 * scale)),
  socketSilenceMs: Math.max(MIN_SOCKET_SILENCE_MS, Math.round(15_000 * scale)),
  livenessCheckMs: Math.max(MIN_LIVENESS_CHECK_MS, Math.round(5_000 * scale)),
  finalizeRetryMs: Math.round(5_000 * scale),
  lobbyPollMs: Math.max(MIN_LOBBY_POLL_MS, Math.round(1_000 * scale)),
  // 11 s at the real pace and 1.1 s at a tenth of it: a trip of two steps takes 10 s (1 s), and the rest covers the arrival.
  incomingWaitMs: Math.round(11_000 * scale),
});

/** A tenth of production: 500 ms steps, 275 ms rounds with a 25 ms grace period, trips announced after 100 ms, 3 s to connect and 6 s away, a ping every second, a check for silent sockets every second and 3 s of silence allowed. */
export const FAST_PACE = paceAt(0.1);
