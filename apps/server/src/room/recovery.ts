/**
 * Rebuilds a room's in-memory state from its SQLite after a restart or hibernation wake-up.
 */

import { eq } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { battles, players, roster } from "../db/do-schema";
import { createLivePlayer, type LivePlayer } from "./live-player";

/**
 * Removes active duels whose participants no longer exist, clears dangling duel references, deletes idle
 * players with no open socket (after saving where they stood), and returns the survivors as live players. All writes happen in a single
 * transaction. A duel that is still running (or overdue) keeps its row: the alarm settles it.
 */
export function recoverRoomState(
  db: DrizzleSqliteDODatabase,
  storage: DurableObjectStorage,
  openPlayerIds: Set<string>,
  now: number,
): Map<string, LivePlayer> {
  const live = new Map<string, LivePlayer>();
  const playerRows = db.select().from(players).all();
  const persistedPlayerIds = new Set(playerRows.map((p) => p.id));
  const activeBattles = db.select().from(battles).where(eq(battles.status, "ACTIVE")).all();

  storage.transactionSync(() => {
    const validBattleIds = new Set<string>();
    for (const b of activeBattles) {
      if (persistedPlayerIds.has(b.player1Id) && persistedPlayerIds.has(b.player2Id)) {
        validBattleIds.add(b.id);
      } else {
        db.delete(battles).where(eq(battles.id, b.id)).run();
      }
    }

    for (const p of playerRows) {
      let battleId = p.battleId;

      if (battleId && !validBattleIds.has(battleId)) {
        battleId = null;
        db.update(players).set({ battleId: null }).where(eq(players.id, p.id)).run();
      }

      if (!battleId && !openPlayerIds.has(p.id)) {
        // The roster remembers where they stood so they return to the same spot. It is written here, and when a
        // player disconnects, rather than on every position save.
        db.update(roster).set({ x: p.x, y: p.y }).where(eq(roster.playerId, p.id)).run();
        db.delete(players).where(eq(players.id, p.id)).run();
        continue;
      }

      live.set(p.id, createLivePlayer({ ...p, battleId }, now));
    }
  });

  return live;
}

/**
 * Ends a battle for the given participants in memory and in SQLite: clears the battle reference, grants
 * post-battle immunity and disarms them. Call inside the caller's `transactionSync` so it commits together
 * with the battle row deletion.
 */
export function resetParticipantsAfterBattle(
  db: DrizzleSqliteDODatabase,
  participants: LivePlayer[],
  cooldownUntil: number,
): void {
  for (const p of participants) {
    p.battleId = null;
    p.battleCooldownUntil = cooldownUntil;
    p.zoneArmed = false;
    db.update(players).set({ battleId: null, battleCooldownUntil: cooldownUntil }).where(eq(players.id, p.id)).run();
  }
}
