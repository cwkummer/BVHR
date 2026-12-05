/**
 * Drizzle SQLite schema for each `GameRoom` Durable Object instance.
 * Holds per-shard ephemeral/active runtime state so a room can survive hibernation or restarts:
 *  - `players`: currently active or in-duel players in this shard and their last persisted coordinates.
 *  - `battles`: active duels. A duel is resolved in full when it starts and stored here with its round log,
 *    then revealed to the two players on a timer and settled at `endsAt`.
 *  - `pending_rewards`: transactional outbox of D1 XP/gold grants awaiting confirmation.
 */
import { sqliteTable, text, integer, real, index } from "drizzle-orm/sqlite-core";
import { BATTLE_STATUSES } from "shared/protocol";

export const players = sqliteTable("players", {
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  x: real("x").notNull().default(120),
  y: real("y").notNull().default(120),
  currentZoneId: text("current_zone_id"),
  battleId: text("battle_id"),
  // Post-battle encounter immunity deadline (epoch ms), persisted atomically with battle settlement.
  battleCooldownUntil: integer("battle_cooldown_until").notNull().default(0)
});

export const battles = sqliteTable(
  "battles",
  {
    id: text("id").primaryKey(),
    zoneId: text("zone_id").notNull(),
    player1Id: text("player1_id").notNull(),
    player2Id: text("player2_id").notNull(),
    winnerId: text("winner_id").notNull(),
    startedAt: integer("started_at").notNull(),
    // When the last round has been shown and the duel is settled (epoch ms).
    endsAt: integer("ends_at").notNull(),
    // The duel's two fighters and rounds as JSON (`DuelReveal` in shared/protocol.ts).
    revealJson: text("reveal_json").notNull(),
    status: text("status", { enum: BATTLE_STATUSES }).notNull().default("ACTIVE")
  },
  (table) => [index("idx_battles_status_ends").on(table.status, table.endsAt)]
);

export const pendingRewards = sqliteTable(
  "pending_rewards",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    xp: integer("xp").notNull(),
    gold: integer("gold").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: integer("next_retry_at").notNull()
  },
  (table) => [index("idx_pending_rewards_retry").on(table.nextRetryAt)]
);

export type PlayerRow = typeof players.$inferSelect;
export type BattleRow = typeof battles.$inferSelect;
export type PendingRewardRow = typeof pendingRewards.$inferSelect;
