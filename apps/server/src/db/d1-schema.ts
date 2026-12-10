/**
 * Drizzle SQLite schema for the global Cloudflare D1 database.
 * Stores persistent player accounts (`users`, including duel stats and their current match), the `matches` they play
 * in and an idempotency ledger (`reward_claims`)
 * so battle XP/gold rewards cannot be double-credited across retries or Durable Object restarts.
 */
import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    googleSub: text("google_sub").notNull().unique(),
    email: text("email").notNull(),
    username: text("username").notNull(),
    xp: integer("xp").notNull().default(0),
    gold: integer("gold").notNull().default(50),
    // Duel stats: a permutation of 5/4/3 or 4/4/4 (see `duel/config.ts`). All three are 0 until the player
    // makes their one-time choice, and 0/0/0 is not a valid array, so "not chosen yet" needs no extra flag.
    attack: integer("attack").notNull().default(0),
    defense: integer("defense").notNull().default(0),
    stamina: integer("stamina").notNull().default(0),
    // Equipment bonuses (weapon 0-7, armor 0-5); there is no way to earn gear yet, so they stay 0.
    weaponBonus: integer("weapon_bonus").notNull().default(0),
    armorBonus: integer("armor_bonus").notNull().default(0),
    // The match the player is assigned to, or null when they are free to queue. It is set when the lobby builds
    // a match's roster and cleared when the player leaves the results or elimination screen, so a player always
    // returns to the same match until they have seen how it ended.
    matchId: text("match_id")
  },
  (table) => [
    // Usernames are unique ignoring case; sign-up relies on this to retry with a new suffix on a clash.
    uniqueIndex("users_username_lower_unique").on(sql`lower(${table.username})`)
  ]
);

export type UserProfile = typeof users.$inferSelect;

export const MATCH_STATUSES = ["ACTIVE", "FINISHED"] as const;

/**
 * Every match, so a player can always find the one they belong to. The room owns a match while it is
 * `ACTIVE`; when it ends the room writes `FINISHED` and the results here (the room's own storage is then wiped).
 */
export const matches = sqliteTable("matches", {
  id: text("id").primaryKey(),
  region: text("region").notNull(),
  status: text("status", { enum: MATCH_STATUSES }).notNull().default("ACTIVE"),
  createdAt: integer("created_at").notNull(),
  finishedAt: integer("finished_at"),
  // `MatchResults` (shared/protocol.ts) as JSON; null until the match is finished.
  resultsJson: text("results_json")
});

export type MatchRow = typeof matches.$inferSelect;

export const rewardClaims = sqliteTable("reward_claims", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  xp: integer("xp").notNull(),
  gold: integer("gold").notNull(),
  createdAt: integer("created_at").notNull()
});

export type RewardClaim = typeof rewardClaims.$inferSelect;
