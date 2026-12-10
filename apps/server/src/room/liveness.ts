/**
 * Detecting players whose connection has silently died (a closed laptop, lost wifi): the browser pings the room
 * every few seconds and the runtime answers on its own, so a socket that has not pinged for a while is gone.
 * Pure helpers, so the rule can be unit tested without sockets.
 */

/** How often the client pings (see `useGameRoom`). */
export const CLIENT_PING_MS = 5_000;
/** A socket silent for this long is treated as disconnected: three pings missed. */
export const SOCKET_SILENCE_MS = 15_000;
/** How often the room looks for silent sockets while any are open. */
export const LIVENESS_CHECK_MS = 5_000;

/** When a socket was last heard from: its latest ping, or the moment it connected if it has not pinged yet. */
export function lastHeardAt(connectedAt: number, lastPingAt: number | null): number {
  return lastPingAt === null ? connectedAt : Math.max(connectedAt, lastPingAt);
}

/** True when a socket last heard from at `heardAt` has been silent longer than `silenceMs` at `now`. */
export function isSilent(heardAt: number, now: number, silenceMs: number = SOCKET_SILENCE_MS): boolean {
  return now - heardAt > silenceMs;
}
