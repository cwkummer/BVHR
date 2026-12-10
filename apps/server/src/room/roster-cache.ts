/**
 * The roster rows the room has read, kept in memory so that a message from a player does not read the database again.
 * Every write the room makes to a roster row goes through `room/queries.ts`, which changes the cached copy in the same
 * way (a row that was never read is left out and read when it is first needed), and anything that changes rows
 * in bulk clears the cache. A room that restarts begins with an empty one.
 */
import type { RosterRow } from "../db/do-schema";

export class RosterCache {
  private readonly rows = new Map<string, RosterRow>();

  get(playerId: string): RosterRow | undefined {
    return this.rows.get(playerId);
  }

  set(row: RosterRow): void {
    this.rows.set(row.playerId, row);
  }

  /** Applies the same change the database just got, when this row is cached. */
  patch(playerId: string, change: Partial<RosterRow>): void {
    const row = this.rows.get(playerId);
    if (row) this.rows.set(playerId, { ...row, ...change });
  }

  clear(): void {
    this.rows.clear();
  }
}
