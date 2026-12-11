/**
 * The roster rows the room has read, kept in memory so that a message from a player does not read the database again.
 * Every write the room makes to a roster row goes through `room/queries.ts`, which changes the cached copy in the same
 * way (a row that was never read is left out and read when it is first needed), and anything that changes rows
 * in bulk clears the cache. A room that restarts begins with an empty one.
 *
 * Once the whole roster has been read (`fill`) the cache is complete: the roster's rows are fixed for the match, so
 * questions about everyone (who is inside a building) can be answered from memory until the cache is cleared.
 */
import type { RosterRow } from "../db/do-schema";

export class RosterCache {
  private readonly rows = new Map<string, RosterRow>();
  private complete = false;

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

  /** Replaces the cache with the whole roster. */
  fill(all: RosterRow[]): void {
    this.rows.clear();
    for (const row of all) this.rows.set(row.playerId, row);
    this.complete = true;
  }

  /** Every row, or null when the cache does not hold the whole roster. */
  all(): RosterRow[] | null {
    return this.complete ? [...this.rows.values()] : null;
  }

  clear(): void {
    this.rows.clear();
    this.complete = false;
  }
}
