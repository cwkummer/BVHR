/**
 * Trust-boundary types for `GameRoom`:
 *  - The Worker forwards only the verified user id, in the `X-Player-Id` header, after it has checked the
 *    ticket. Nothing else about the player crosses that boundary.
 *  - The room then reads that user's `username` and duel stats from D1 itself, in one query, when the
 *    player joins (`parsePlayerRecord`), and reads the stats again when a duel starts (`parseDuelStats`), so
 *    the room always uses the account's current values.
 * Everything read from the header or from D1 is range-checked before use. A player who has not made their
 * one-time stat choice has 0/0/0, which is not a valid stat array, so they read as invalid here and cannot
 * join a room.
 */
import { DUEL_CONFIG } from "./duel/config";
import { isValidStatArray } from "./duel/rules";

export type PlayerIdentity = {
  id: string;
  username: string;
};

/** The numbers a duel needs, as stored on the account. */
export type PlayerDuelStats = {
  attack: number;
  defense: number;
  stamina: number;
  weaponBonus: number;
  armorBonus: number;
};

const MAX_ID_LENGTH = 64;
const MAX_USERNAME_LENGTH = 32;

const isIntInRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/**
 * Validates the raw `X-Player-Id` header value; null if it is missing, empty or too long.
 */
export function parsePlayerIdHeader(rawHeader: string | null): string | null {
  if (!rawHeader || rawHeader.length > MAX_ID_LENGTH) return null;
  return rawHeader;
}

/**
 * Validates a D1 `users` row (selected as `attack`, `defense`, `stamina`, `weaponBonus`, `armorBonus`)
 * into `PlayerDuelStats`, or null if the row is absent, the stats are not a valid stat array (including
 * "not chosen yet") or a gear bonus is out of range.
 */
export function parseDuelStats(row: unknown): PlayerDuelStats | null {
  if (typeof row !== "object" || row === null) return null;
  const { attack, defense, stamina, weaponBonus, armorBonus } = row as Record<string, unknown>;
  if (!isIntInRange(attack, 0, 100) || !isIntInRange(defense, 0, 100) || !isIntInRange(stamina, 0, 100)) return null;
  if (!isValidStatArray({ attack, defense, stamina })) return null;
  if (!isIntInRange(weaponBonus, 0, DUEL_CONFIG.WEAPON_MAX)) return null;
  if (!isIntInRange(armorBonus, 0, DUEL_CONFIG.ARMOR_MAX)) return null;
  return { attack, defense, stamina, weaponBonus, armorBonus };
}

/**
 * Validates a D1 `users` row (selected as `username` plus the duel stats) for user `id` into the identity
 * and stats the room needs, or null if the row is absent or holds an impossible value.
 */
export function parsePlayerRecord(
  id: string,
  row: unknown
): { identity: PlayerIdentity; stats: PlayerDuelStats } | null {
  const stats = parseDuelStats(row);
  if (!stats) return null;
  const { username } = row as Record<string, unknown>;
  if (typeof username !== "string" || username.length < 1 || username.length > MAX_USERNAME_LENGTH) return null;
  return { identity: { id, username }, stats };
}
