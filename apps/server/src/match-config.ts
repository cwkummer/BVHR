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
};

export const MATCH_CONFIG: MatchConfig = {
  maxPlayers: 20,
  minPlayers: 2,
  startWaitSeconds: 15,
  maxMinutes: 20
};

export type MatchConfigEnv = {
  MATCH_MAX_PLAYERS?: string;
  MATCH_MIN_PLAYERS?: string;
  MATCH_START_WAIT_SECONDS?: string;
  MATCH_MAX_MINUTES?: string;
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
  const maxPlayers = intOr(env.MATCH_MAX_PLAYERS, base.maxPlayers, 2, 100);
  const minPlayers = Math.min(intOr(env.MATCH_MIN_PLAYERS, base.minPlayers, 2, 100), maxPlayers);
  return {
    maxPlayers,
    minPlayers,
    startWaitSeconds: intOr(env.MATCH_START_WAIT_SECONDS, base.startWaitSeconds, 0, 3600),
    maxMinutes: intOr(env.MATCH_MAX_MINUTES, base.maxMinutes, 1, 24 * 60)
  };
}
