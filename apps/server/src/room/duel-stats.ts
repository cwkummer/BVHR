/**
 * Reads authoritative player data (username and duel stats) from D1.
 */
import { parseDuelStats, parsePlayerRecord, type PlayerDuelStats, type PlayerIdentity } from "../player-identity";

const STAT_COLUMNS = "attack, defense, stamina, weapon_bonus AS weaponBonus, armor_bonus AS armorBonus";

/**
 * Reads a player's username and duel stats with a single D1 query, for when they join the room.
 * Returns null if the user is missing or holds invalid values (including stats not chosen yet); a D1
 * failure rejects.
 */
export async function loadPlayerRecord(
  d1: D1Database,
  userId: string
): Promise<{ identity: PlayerIdentity; stats: PlayerDuelStats } | null> {
  const row = await d1.prepare(`SELECT username, ${STAT_COLUMNS} FROM users WHERE id = ?`).bind(userId).first();
  return parsePlayerRecord(userId, row);
}

/**
 * Reads current duel stats for each user in a single D1 batch. Users that are missing or hold invalid
 * values are absent from the result; a D1 failure rejects.
 */
export async function loadDuelStats(d1: D1Database, userIds: string[]): Promise<Map<string, PlayerDuelStats>> {
  const statements = userIds.map((id) => d1.prepare(`SELECT ${STAT_COLUMNS} FROM users WHERE id = ?`).bind(id));
  const results = await d1.batch<Record<string, unknown>>(statements);
  const out = new Map<string, PlayerDuelStats>();
  results.forEach((result, i) => {
    const stats = parseDuelStats(result.results[0]);
    if (stats) out.set(userIds[i], stats);
  });
  return out;
}
