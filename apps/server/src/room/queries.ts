/**
 * The questions the room asks all the time, as plain SQL with `?` parameters: building the same statements with the
 * query builder made up a large part of the room's processor time, more than running them. Each one has a condition
 * that a partial index on the roster (see `db/do-schema.ts`) covers, so the database reads only the rows the question
 * is about and not the whole roster. The statements are exported so that a test can ask the database how it would run
 * each, and compare the rows with what the query builder returns.
 */
import type { BattleRow, RosterRow } from "../db/do-schema";
import type { RosterCache } from "./roster-cache";

type Row = Record<string, SqlStorageValue>;

const ROSTER_COLUMNS =
  "player_id, username, attack, defense, stamina, weapon_bonus, armor_bonus, place, eliminated_at, absent_since, has_connected, building_id, arrived_at, travel_to, departed_at, arrives_at, hp_half, battle_id";

export const ROSTER_SQL = {
  travellers: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NOT NULL`,
  dueArrivals: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND travel_to IS NOT NULL AND arrives_at <= ? ORDER BY arrives_at ASC, player_id ASC`,
  nextArrival: "SELECT MIN(arrives_at) AS next FROM roster WHERE place IS NULL AND travel_to IS NOT NULL",
  absentPlayers: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE place IS NULL AND absent_since IS NOT NULL`,
  allRows: `SELECT ${ROSTER_COLUMNS} FROM roster`,
  playerRow: `SELECT ${ROSTER_COLUMNS} FROM roster WHERE player_id = ?`,
  nextRoundEnd: "SELECT MIN(round_ends_at) AS next FROM battles WHERE status = 'ACTIVE'",
  dueBattleIds: "SELECT id FROM battles WHERE status = 'ACTIVE' AND round_ends_at <= ?",
} as const;

/** The room's writes and the duel reads, as plain SQL too (see the top of the file). */
export const WRITE_SQL = {
  connect: "UPDATE roster SET absent_since = NULL, has_connected = 1 WHERE player_id = ?",
  startTrip: "UPDATE roster SET travel_to = ?, departed_at = ?, arrives_at = ? WHERE player_id = ?",
  completeArrival: "UPDATE roster SET building_id = ?, travel_to = NULL, arrived_at = ? WHERE player_id = ?",
  markAbsent: "UPDATE roster SET absent_since = ? WHERE player_id = ? AND absent_since IS NULL AND place IS NULL",
  setBattle: "UPDATE roster SET battle_id = ? WHERE player_id = ?",
  leaveDuel: "UPDATE roster SET battle_id = NULL, hp_half = ? WHERE player_id = ?",
  eliminate: "UPDATE roster SET place = ?, eliminated_at = ?, battle_id = NULL, travel_to = NULL WHERE player_id = ?",
  insertBattle:
    "INSERT INTO battles (id, building_id, player1_id, player2_id, fighters_json, rounds_json, round, round_started_at, round_ends_at, hp1_half, hp2_half, action1, action2, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  setAction1: "UPDATE battles SET action1 = ? WHERE id = ?",
  setAction2: "UPDATE battles SET action2 = ? WHERE id = ?",
  nextRound:
    "UPDATE battles SET rounds_json = ?, round = ?, round_started_at = ?, round_ends_at = ?, hp1_half = ?, hp2_half = ?, action1 = NULL, action2 = NULL WHERE id = ?",
  deleteBattle: "DELETE FROM battles WHERE id = ?",
  battleById: "SELECT * FROM battles WHERE id = ?",
  battleForAction: "SELECT id, status, round, round_ends_at, player1_id FROM battles WHERE id = ?",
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

/** Every roster row, read once and then kept in the cache (see `roster-cache.ts`). */
const allRows = (sql: SqlStorage, cache: RosterCache): RosterRow[] => {
  const cached = cache.all();
  if (cached) return cached;
  const read = rows(sql, ROSTER_SQL.allRows);
  cache.fill(read);
  return read;
};

/** Alive players inside the given buildings (not on a trip), in a duel or not: the ones who may be paired there. */
export const insideBuildings = (sql: SqlStorage, cache: RosterCache, buildingIds: number[]) =>
  allRows(sql, cache).filter((r) => r.place === null && r.travelTo === null && buildingIds.includes(r.buildingId));

/** Every alive player inside a building. */
export const insideAnyBuilding = (sql: SqlStorage, cache: RosterCache) =>
  allRows(sql, cache).filter((r) => r.place === null && r.travelTo === null);

/** One player, from the cache when the room has read them before (see `roster-cache.ts`). */
export const playerRow = (sql: SqlStorage, cache: RosterCache, playerId: string): RosterRow | undefined => {
  const cached = cache.get(playerId);
  if (cached) return cached;
  const row = rows(sql, ROSTER_SQL.playerRow, playerId)[0];
  if (row) cache.set(row);
  return row;
};

/** When the current round of the next duel to end is due (null when no duel is being played). */
export const nextRoundEnd = (sql: SqlStorage) => single(sql, ROSTER_SQL.nextRoundEnd);

/** The duels whose round deadline has passed by `dueBy`. */
export const dueBattleIds = (sql: SqlStorage, dueBy: number): string[] =>
  sql
    .exec(ROSTER_SQL.dueBattleIds, dueBy)
    .toArray()
    .map((r) => r.id as string);

const run = (sql: SqlStorage, query: string, ...params: SqlStorageValue[]) => void sql.exec(query, ...params);

/** A player connects: they are no longer away, and have now connected at least once. */
export const connect = (sql: SqlStorage, cache: RosterCache, playerId: string) => {
  run(sql, WRITE_SQL.connect, playerId);
  cache.patch(playerId, { absentSince: null, hasConnected: true });
};

/** Starts a player's trip. */
export const startTrip = (
  sql: SqlStorage,
  cache: RosterCache,
  playerId: string,
  to: number,
  departedAt: number,
  arrivesAt: number,
) => {
  run(sql, WRITE_SQL.startTrip, to, departedAt, arrivesAt, playerId);
  cache.patch(playerId, { travelTo: to, departedAt, arrivesAt });
};

/** Puts a player into the building their trip ended at. */
export const completeArrival = (
  sql: SqlStorage,
  cache: RosterCache,
  playerId: string,
  buildingId: number,
  arrivedAt: number,
) => {
  run(sql, WRITE_SQL.completeArrival, buildingId, arrivedAt, playerId);
  cache.patch(playerId, { buildingId, travelTo: null, arrivedAt });
};

/** Starts a player's absence clock (keeps the earlier time when it is running; never for a player who is out). */
export const markAbsent = (sql: SqlStorage, cache: RosterCache, playerId: string, now: number) => {
  run(sql, WRITE_SQL.markAbsent, now, playerId);
  const row = cache.get(playerId);
  if (row && row.absentSince === null && row.place === null) cache.patch(playerId, { absentSince: now });
};

/** Marks a player as being in a duel. */
export const setBattle = (sql: SqlStorage, cache: RosterCache, playerId: string, battleId: string) => {
  run(sql, WRITE_SQL.setBattle, battleId, playerId);
  cache.patch(playerId, { battleId });
};

/** Takes a player out of their duel and keeps the hit points they have left. */
export const leaveDuel = (sql: SqlStorage, cache: RosterCache, playerId: string, hpHalf: number) => {
  run(sql, WRITE_SQL.leaveDuel, hpHalf, playerId);
  cache.patch(playerId, { battleId: null, hpHalf });
};

/** Puts a player out of the match in the given place. */
export const eliminate = (sql: SqlStorage, cache: RosterCache, playerId: string, place: number, at: number) => {
  run(sql, WRITE_SQL.eliminate, place, at, playerId);
  cache.patch(playerId, { place, eliminatedAt: at, battleId: null, travelTo: null });
};

/** Stores a new duel. */
export const insertBattle = (sql: SqlStorage, b: BattleRow) =>
  run(
    sql,
    WRITE_SQL.insertBattle,
    b.id,
    b.buildingId,
    b.player1Id,
    b.player2Id,
    b.fightersJson,
    b.roundsJson,
    b.round,
    b.roundStartedAt,
    b.roundEndsAt,
    b.hp1Half,
    b.hp2Half,
    b.action1,
    b.action2,
    b.status,
  );

/** Records what one fighter chose for the current round. */
export const setAction = (sql: SqlStorage, battleId: string, isFirstFighter: boolean, action: string) =>
  run(sql, isFirstFighter ? WRITE_SQL.setAction1 : WRITE_SQL.setAction2, action, battleId);

/** Moves a duel on to its next round. */
export const nextRound = (
  sql: SqlStorage,
  battleId: string,
  next: { roundsJson: string; round: number; startedAt: number; endsAt: number; hp1Half: number; hp2Half: number },
) =>
  run(
    sql,
    WRITE_SQL.nextRound,
    next.roundsJson,
    next.round,
    next.startedAt,
    next.endsAt,
    next.hp1Half,
    next.hp2Half,
    battleId,
  );

export const deleteBattle = (sql: SqlStorage, battleId: string) => run(sql, WRITE_SQL.deleteBattle, battleId);

const toBattle = (r: Row): BattleRow => ({
  id: r.id as string,
  buildingId: r.building_id as number,
  player1Id: r.player1_id as string,
  player2Id: r.player2_id as string,
  fightersJson: r.fighters_json as string,
  roundsJson: r.rounds_json as string,
  round: r.round as number,
  roundStartedAt: r.round_started_at as number,
  roundEndsAt: r.round_ends_at as number,
  hp1Half: r.hp1_half as number,
  hp2Half: r.hp2_half as number,
  action1: r.action1 as string | null,
  action2: r.action2 as string | null,
  status: r.status as BattleRow["status"],
});

/** A duel by id. */
export const battleById = (sql: SqlStorage, battleId: string): BattleRow | undefined => {
  const row = sql.exec(WRITE_SQL.battleById, battleId).toArray()[0];
  return row ? toBattle(row) : undefined;
};

/** Only what a choice for the current round needs of a duel. */
export const battleForAction = (sql: SqlStorage, battleId: string) => {
  const r = sql.exec(WRITE_SQL.battleForAction, battleId).toArray()[0];
  return r
    ? {
        id: r.id as string,
        status: r.status as BattleRow["status"],
        round: r.round as number,
        roundEndsAt: r.round_ends_at as number,
        player1Id: r.player1_id as string,
      }
    : undefined;
};
