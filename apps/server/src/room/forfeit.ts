/**
 * The forfeit rule: a player who is away from the match for too long is eliminated, so a match is never held up
 * by someone who left. Pure functions, so the rule can be unit tested without a room.
 *
 *  - A player who never connects (a no-show) forfeits `noShowMs` after the match starts.
 *  - A player who connected and then dropped forfeits `absentMs` after their last connection ended.
 *  - A player in a duel never forfeits mid-duel (the duel still ends normally); the clock keeps running, so they
 *    forfeit as soon as it is over if they are still away.
 */

export type ForfeitTimes = { noShowMs: number; absentMs: number };

/** What the rule needs to know about a roster entry. */
export type ForfeitEntry = {
  playerId: string;
  place: number | null;
  absentSince: number | null;
  hasConnected: boolean;
};

/** When `entry` forfeits, or null if it cannot (eliminated, or currently connected). */
export function forfeitDeadline(entry: ForfeitEntry, times: ForfeitTimes): number | null {
  if (entry.place !== null || entry.absentSince === null) return null;
  return entry.absentSince + (entry.hasConnected ? times.absentMs : times.noShowMs);
}

/** Ids of players whose deadline has passed and who are not in a duel, the longest-overdue first. */
export function dueForfeits(
  entries: Iterable<ForfeitEntry>,
  inDuel: (playerId: string) => boolean,
  now: number,
  times: ForfeitTimes,
): string[] {
  const due: { id: string; at: number }[] = [];
  for (const entry of entries) {
    const at = forfeitDeadline(entry, times);
    if (at !== null && at <= now && !inDuel(entry.playerId)) due.push({ id: entry.playerId, at });
  }
  return due.sort((a, b) => a.at - b.at).map((d) => d.id);
}

/** The earliest deadline among players who are not in a duel (a duelist's is handled once the duel ends), if any. */
export function nextForfeitDeadline(
  entries: Iterable<ForfeitEntry>,
  inDuel: (playerId: string) => boolean,
  times: ForfeitTimes,
): number | undefined {
  let next: number | undefined;
  for (const entry of entries) {
    const at = forfeitDeadline(entry, times);
    if (at === null || inDuel(entry.playerId)) continue;
    next = next === undefined ? at : Math.min(next, at);
  }
  return next;
}
