/**
 * Drizzle SQLite schema for each `GameRoom` Durable Object instance.
 * Holds the match's runtime state so a room can survive hibernation or restarts:
 *  - `match_state` and `roster`: the one match this room hosts and its fixed list of players, each with where they are
 *    (a building, or a trip between two), their hit points and their duel.
 *  - `battles`: active duels, played round by round: each row holds the fighters, the rounds resolved so far, the
 *    current round's deadline and what each player has chosen for it.
 */
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { BATTLE_STATUSES } from "shared/protocol";
import { MATCH_STATUSES } from "./d1-schema";

/**
 * The single match this room hosts (one row, written by `initMatch`). The room is the match: it is created
 * for a fixed roster and wiped when the match is over and its result is safe in D1.
 */
export const matchState = sqliteTable("match_state", {
  id: text("id").primaryKey(),
  region: text("region").notNull(),
  startedAt: integer("started_at").notNull(),
  // Time limit (epoch ms): if the match is still running then, it ends with the survivors sharing first place.
  endsAt: integer("ends_at").notNull(),
  status: text("status", { enum: MATCH_STATUSES }).notNull().default("ACTIVE"),
  // `MatchResults` as JSON once the match has finished.
  resultsJson: text("results_json"),
});

/**
 * The fixed roster. `place` is null while the player is alive; a duel loser is given the number of players
 * who were alive when they lost, and the last one standing is given 1.
 */
export const roster = sqliteTable(
  "roster",
  {
    playerId: text("player_id").primaryKey(),
    username: text("username").notNull(),
    // The stats this player chose for this game (their gear is the account's, read when the match was created).
    attack: integer("attack").notNull().default(0),
    defense: integer("defense").notNull().default(0),
    stamina: integer("stamina").notNull().default(0),
    weaponBonus: integer("weapon_bonus").notNull().default(0),
    armorBonus: integer("armor_bonus").notNull().default(0),
    place: integer("place"),
    eliminatedAt: integer("eliminated_at"),
    // When the player went away (epoch ms): from the start of the match until they first connect, and from the moment
    // their last connection ends; null while they are connected. A player away too long forfeits (see `room/forfeit.ts`).
    absentSince: integer("absent_since"),
    // Whether the player has ever connected to this match (a no-show forfeits sooner than a player who dropped).
    hasConnected: integer("has_connected", { mode: "boolean" }).notNull().default(false),
    // Where the player is: the building they are in (or the one their current trip left from), and when they entered it
    // (epoch ms; the start of the match for a starting building), which orders the players waiting there.
    buildingId: integer("building_id").notNull().default(0),
    arrivedAt: integer("arrived_at").notNull().default(0),
    // The current trip: its destination (null while the player is inside a building). The departure and arrival times
    // stay as the last trip's, which breaks ties between players who arrive together.
    travelTo: integer("travel_to"),
    departedAt: integer("departed_at").notNull().default(0),
    arrivesAt: integer("arrives_at").notNull().default(0),
    // Hit points in half-points: they start at the maximum and carry from duel to duel (they never regenerate).
    hpHalf: integer("hp_half").notNull().default(0),
    // The duel the player is in, if any.
    battleId: text("battle_id"),
  },
  // Partial indexes, so that the questions the room asks all the time read only the rows they are about and not the
  // whole roster: who is on a trip (and when each arrives), who is away from the match, and who is waiting where.
  (table) => [
    index("idx_roster_trips").on(table.arrivesAt).where(sql`${table.place} IS NULL AND ${table.travelTo} IS NOT NULL`),
    index("idx_roster_absent")
      .on(table.absentSince)
      .where(sql`${table.place} IS NULL AND ${table.absentSince} IS NOT NULL`),
    index("idx_roster_waiting").on(table.buildingId).where(sql`${table.place} IS NULL AND ${table.travelTo} IS NULL`),
  ],
);

export const battles = sqliteTable(
  "battles",
  {
    id: text("id").primaryKey(),
    buildingId: integer("building_id").notNull(),
    player1Id: text("player1_id").notNull(),
    player2Id: text("player2_id").notNull(),
    // The duel's two fighters (`DuelFighter[]` in shared/protocol.ts) and the rounds resolved so far (`DuelRound[]`).
    fightersJson: text("fighters_json").notNull(),
    roundsJson: text("rounds_json").notNull().default("[]"),
    // The round being played (1-based), when it started and when the alarm resolves it (epoch ms).
    round: integer("round").notNull().default(1),
    roundStartedAt: integer("round_started_at").notNull(),
    roundEndsAt: integer("round_ends_at").notNull(),
    // Each fighter's hit points in half-points.
    hp1Half: integer("hp1_half").notNull(),
    hp2Half: integer("hp2_half").notNull(),
    // What each fighter has chosen for the current round ("ATTACK" or "FLEE"); null means not chosen, which attacks.
    action1: text("action1"),
    action2: text("action2"),
    status: text("status", { enum: BATTLE_STATUSES }).notNull().default("ACTIVE"),
  },
  (table) => [index("idx_battles_status_ends").on(table.status, table.roundEndsAt)],
);

export type MatchStateRow = typeof matchState.$inferSelect;
export type RosterRow = typeof roster.$inferSelect;
export type BattleRow = typeof battles.$inferSelect;
