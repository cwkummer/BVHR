import { type BuildingMap, buildingLabel } from "shared/building-map";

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

/**
 * Where the player is, for the HUD: the building they are in, or the trip they are on and how long it has left.
 * `now` is on the server's clock.
 */
export function placeText(
  self: { buildingId: number | null; trip: { to: number; arrivesAt: number } | null } | null,
  map: BuildingMap | null,
  now: number,
): string {
  if (!self || !map) return "Finding your building…";
  if (self.trip) {
    const seconds = Math.max(0, Math.ceil((self.trip.arrivesAt - now) / 1000));
    return `On the road to ${buildingLabel(map, self.trip.to)} · arrives in ${seconds} s`;
  }
  return self.buildingId === null
    ? "Finding your building…"
    : `You are in building ${buildingLabel(map, self.buildingId)}`;
}

/** The player's hit points, from half-points: "HP 9.5 / 19". */
export function hpText(self: { hpHalf: number; maxHpHalf: number } | null): string {
  if (!self) return "";
  const half = (n: number) => (n % 2 === 0 ? String(n / 2) : (n / 2).toFixed(1));
  return `HP ${half(Math.max(0, self.hpHalf))} / ${half(self.maxHpHalf)}`;
}
