/**
 * Repairs a room's SQLite after a restart or hibernation wake-up.
 */

import { eq } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { battles, roster } from "../db/do-schema";

/**
 * Removes active duels whose participants are no longer both in the match, and clears dangling duel references on
 * the roster. A duel that is still running (or overdue) keeps its row: the alarm settles it. All writes happen in a
 * single transaction.
 */
export function recoverRoomState(db: DrizzleSqliteDODatabase, storage: DurableObjectStorage): void {
  const rows = db.select({ id: roster.playerId, place: roster.place, battleId: roster.battleId }).from(roster).all();
  const alive = new Set(rows.filter((r) => r.place === null).map((r) => r.id));
  const activeBattles = db.select().from(battles).where(eq(battles.status, "ACTIVE")).all();

  storage.transactionSync(() => {
    const validBattleIds = new Set<string>();
    for (const b of activeBattles) {
      if (alive.has(b.player1Id) && alive.has(b.player2Id)) validBattleIds.add(b.id);
      else db.delete(battles).where(eq(battles.id, b.id)).run();
    }
    for (const r of rows) {
      if (r.battleId && !validBattleIds.has(r.battleId)) {
        db.update(roster).set({ battleId: null }).where(eq(roster.playerId, r.id)).run();
      }
    }
  });
}
