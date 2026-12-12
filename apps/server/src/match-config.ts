import { BUILDINGS_PER_PLAYER, TRAVEL_STEP_MS } from "shared/building-map";
import { LIVENESS_CHECK_MS, SOCKET_SILENCE_MS } from "./room/liveness";

/**
 * Tunable numbers of a match, in one place. Defaults can be overridden per deployment with the optional
 * `MATCH_*` variables (see `matchConfigFromEnv`); anything missing or invalid falls back to the default.
 */
export type MatchConfig = {
  /** Most players in one match; a full queue starts a match at once. */
  maxPlayers: number;
  /** Fewest players that may start a match. */
  minPlayers: number;
  /** Seconds the lobby waits, once `minPlayers` are queued, before starting the match. */
  startWaitSeconds: number;
  /** Longest a match may run, in minutes; when it runs out the survivors share first place. */
  maxMinutes: number;
  /** Seconds after the match starts that a player who has not connected forfeits. */
  noShowSeconds: number;
  /** Seconds a player who dropped may stay away before they forfeit. */
  absentSeconds: number;
  /** Milliseconds a socket may stay silent (no ping) before the room treats its player as disconnected. */
  socketSilenceMs: number;
  /** Milliseconds between the room's looks for silent sockets while any are open. */
  livenessCheckMs: number;
  /** Milliseconds a finished match waits before trying again to record its result after a failure. */
  finalizeRetryMs: number;
  /** Milliseconds one step of a trip takes (5 seconds in a real game; tests shorten it). */
  travelStepMs: number;
  /** Milliseconds the room waits before telling the players about the trips that have started (they go out together). */
  tripAnnounceMs: number;
  /**
   * Milliseconds the room's alarm is rounded up to: an alarm that is wanted at some time goes off at the next multiple
   * of this, so events due within the same tick are handled by one alarm (each alarm has a fixed cost). 0 (the default)
   * turns it off: every alarm then goes off exactly when it is due. A load test at the real pace saved about one point
   * of CPU with a 100 ms tick, and round and arrival messages came about 100 ms late.
   */
  alarmTickMs: number;
  /** Buildings on the map for every player in the match (a test setting; the game uses 4). */
  buildingsPerPlayer: number;
  /** Test knob: players start in the buildings 0, 1, 2… in roster order, not spread evenly across the map. */
  orderedStart: boolean;
};

export const MATCH_CONFIG: MatchConfig = {
  maxPlayers: 20,
  minPlayers: 2,
  startWaitSeconds: 15,
  maxMinutes: 20,
  noShowSeconds: 30,
  absentSeconds: 60,
  socketSilenceMs: SOCKET_SILENCE_MS,
  livenessCheckMs: LIVENESS_CHECK_MS,
  finalizeRetryMs: 5_000,
  travelStepMs: TRAVEL_STEP_MS,
  tripAnnounceMs: 1000,
  alarmTickMs: 0,
  buildingsPerPlayer: BUILDINGS_PER_PLAYER,
  orderedStart: false,
};

export type MatchConfigEnv = {
  MATCH_MAX_PLAYERS?: string;
  MATCH_MIN_PLAYERS?: string;
  MATCH_START_WAIT_SECONDS?: string;
  MATCH_MAX_MINUTES?: string;
  MATCH_NO_SHOW_SECONDS?: string;
  MATCH_ABSENT_SECONDS?: string;
  MATCH_SOCKET_SILENCE_MS?: string;
  MATCH_LIVENESS_CHECK_MS?: string;
  MATCH_FINALIZE_RETRY_MS?: string;
  MATCH_TRAVEL_STEP_MS?: string;
  MATCH_TRIP_ANNOUNCE_MS?: string;
  MATCH_ALARM_TICK_MS?: string;
  MATCH_BUILDINGS_PER_PLAYER?: string;
  MATCH_ORDERED_START?: string;
};

function intOr(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/**
 * The match config with environment overrides. The minimum is at least 2 (a match needs an opponent) and
 * never above the maximum.
 */
export function matchConfigFromEnv(env: MatchConfigEnv, base: MatchConfig = MATCH_CONFIG): MatchConfig {
  const maxPlayers = intOr(env.MATCH_MAX_PLAYERS, base.maxPlayers, 2, 20);
  const minPlayers = Math.min(intOr(env.MATCH_MIN_PLAYERS, base.minPlayers, 2, 20), maxPlayers);
  return {
    maxPlayers,
    minPlayers,
    startWaitSeconds: intOr(env.MATCH_START_WAIT_SECONDS, base.startWaitSeconds, 0, 3600),
    maxMinutes: intOr(env.MATCH_MAX_MINUTES, base.maxMinutes, 1, 24 * 60),
    noShowSeconds: intOr(env.MATCH_NO_SHOW_SECONDS, base.noShowSeconds, 1, 3600),
    absentSeconds: intOr(env.MATCH_ABSENT_SECONDS, base.absentSeconds, 1, 3600),
    socketSilenceMs: intOr(env.MATCH_SOCKET_SILENCE_MS, base.socketSilenceMs, 200, 300_000),
    livenessCheckMs: intOr(env.MATCH_LIVENESS_CHECK_MS, base.livenessCheckMs, 50, 60_000),
    finalizeRetryMs: intOr(env.MATCH_FINALIZE_RETRY_MS, base.finalizeRetryMs, 50, 60_000),
    travelStepMs: intOr(env.MATCH_TRAVEL_STEP_MS, base.travelStepMs, 10, 60_000),
    tripAnnounceMs: intOr(env.MATCH_TRIP_ANNOUNCE_MS, base.tripAnnounceMs, 0, 60_000),
    alarmTickMs: intOr(env.MATCH_ALARM_TICK_MS, base.alarmTickMs, 0, 5_000),
    buildingsPerPlayer: intOr(env.MATCH_BUILDINGS_PER_PLAYER, base.buildingsPerPlayer, 1, 8),
    orderedStart: env.MATCH_ORDERED_START === undefined ? base.orderedStart : env.MATCH_ORDERED_START.trim() === "1",
  };
}
