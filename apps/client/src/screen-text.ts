/** Wording and small decisions for the screens, kept apart from `App` so they can be tested on their own. */

/** Shown on the build screen after the server dropped a queued player (no polls reached it for a few seconds). */
export const QUEUE_DROPPED_NOTICE =
  "You were removed from the queue because we lost contact with this tab. Browsers pause background tabs. Choose your build to rejoin.";

/** Whether an answer to a lobby poll means the server dropped the player: they were queued and are now asked to choose. */
export function wasDroppedFromQueue(before: string | undefined, after: string): boolean {
  return before === "lobby" && after === "choose_stats";
}

/** The match line of the HUD. The internal match id is deliberately not shown. */
export function matchStatusText(info: { playersAlive: number; playersTotal: number } | null | undefined): string {
  return info ? `In a match · ${info.playersAlive} of ${info.playersTotal} players left` : "In a match";
}

/** The connection line of the HUD. */
export function connectionStatusText(connected: boolean, superseded: boolean): string {
  if (connected) return "🟢 Connected";
  return superseded ? "🟡 This match is open in another tab" : "🔴 Reconnecting...";
}
