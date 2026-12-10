/**
 * The questions the room asks all the time, as plain SQL with `?` parameters: building the same statements with the
 * query builder made up a large part of the room's processor time, more than running them. Each one has a condition
 * that a partial index on the roster (see `db/do-schema.ts`) covers, so the database reads only the rows the question
 * is about and not the whole roster. The statements are exported so that a test can ask the database how it would run
 * each, and compare the rows with what the query builder returns.
 */
import type { RosterRow } from "../db/do-schema";

type Row = Record<string, SqlStorageValue>;

const ROSTER_COLUMNS =
  "player_id, username, attack, defense, stamina, weapon_bonus, armor_bonus, place, eliminated_at, absent_since, has_connected, building_id, arrived_at, travel_to, departed_at, arrives_at, hp_half, battle_id";

export const ROSTER_SQL = {
  travellers: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NOT NULL`,
  dueArrivals: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NOT NULL AND arrives_at <= ? ORDER BY arrives_at ASC, player_id ASC`,
  nextArrival: "SELECT MIN(arrives_at) AS next FROM roster WHERE place IS NULL AND travel_to IS NOT NULL",
  absentPlayers: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND absent_since IS NOT NULL`,
  insideAnyBuilding: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NULL`,
  insideBuildings: (count: number) =>
    `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NULL AND building_id IN (${Array(count).fill("?").join(", ")})`,
  playerRow: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE player_id = ?`,
  nextRoundEnd: "SELECT MIN(round_ends_at) AS next FROM battles WHERE status = 'ACTIVE'",
  dueBattleIds: "SELECT id FROM battles WHERE status = 'ACTIVE' AND round_ends_at <= ?",
} as const;

/** A roster row as the query builder returns it (camel-case names, a boolean for `has_connected`). */
const toRoster = (r: Row): RosterRow => ({
  playerId: r.player_id as string,
  username: r.username as string,
  attack: r.attack as number,
  defense: r.defense as number,
  stamina: r.stamina as number,
  weaponBonus: r.weapon_bonus as number,
  armorBonus: r.armor_bonus as number,
  place: r.place as number | null,
  eliminatedAt: r.eliminated_at as number | null,
  absentSince: r.absent_since as number | null,
  hasConnected: r.has_connected === 1,
  buildingId: r.building_id as number,
  arrivedAt: r.arrived_at as number,
  travelTo: r.travel_to as number | null,
  departedAt: r.departed_at as number,
  arrivesAt: r.arrives_at as number,
  hpHalf: r.hp_half as number,
  battleId: r.battle_id as string | null,
});

const rows = (sql: SqlStorage, query: string, ...params: SqlStorageValue[]): RosterRow[] =>
  sql
    .exec(query, ...params)
    .toArray()
    .map(toRoster);

const single = (sql: SqlStorage, query: string, ...params: SqlStorageValue[]): number | null =>
  (sql.exec(query, ...params).toArray()[0]?.next as number | null | undefined) ?? null;

/** Players who are alive and on a trip. */
export const travellers = (sql: SqlStorage) => rows(sql, ROSTER_SQL.travellers);

/** Trips that have reached their destination by `now`, in the order they arrived. */
export const dueArrivals = (sql: SqlStorage, now: number) => rows(sql, ROSTER_SQL.dueArrivals, now);

/** When the next trip ends (null when nobody is travelling). */
export const nextArrival = (sql: SqlStorage) => single(sql, ROSTER_SQL.nextArrival);

/** Alive players who are away from the match: the only ones who can forfeit. */
export const absentPlayers = (sql: SqlStorage) => rows(sql, ROSTER_SQL.absentPlayers);

/** Alive players inside the given buildings (not on a trip), in a duel or not: the ones who may be paired there. */
export const insideBuildings = (sql: SqlStorage, buildingIds: number[]) =>
  buildingIds.length === 0 ? [] : rows(sql, ROSTER_SQL.insideBuildings(buildingIds.length), ...buildingIds);

/** Every alive player inside a building. */
export const insideAnyBuilding = (sql: SqlStorage) => rows(sql, ROSTER_SQL.insideAnyBuilding);

/** One player. */
export const playerRow = (sql: SqlStorage, playerId: string): RosterRow | undefined =>
  rows(sql, ROSTER_SQL.playerRow, playerId)[0];

/** When the current round of the next duel to end is due (null when no duel is being played). */
export const nextRoundEnd = (sql: SqlStorage) => single(sql, ROSTER_SQL.nextRoundEnd);

/** The duels whose round deadline has passed by `dueBy`. */
export const dueBattleIds = (sql: SqlStorage, dueBy: number): string[] =>
  sql
    .exec(ROSTER_SQL.dueBattleIds, dueBy)
    .toArray()
    .map((r) => r.id as string);
