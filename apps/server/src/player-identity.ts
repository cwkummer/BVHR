/**
 * Trust-boundary types for `GameRoom`: the Worker forwards only the verified user id, in the `X-Player-Id`
 * header, after it has checked the ticket. Nothing else about the player crosses that boundary; the room knows
 * the player's username and stats for this game from its roster.
 */
import { DUEL_CONFIG } from "./duel/config";
import { isValidStatArray } from "./duel/rules";

export type PlayerIdentity = {
  id: string;
  username: string;
};

/** The numbers a duel needs: the stats chosen for this game plus the account's gear. */
export type PlayerDuelStats = {
  attack: number;
  defense: number;
  stamina: number;
  weaponBonus: number;
  armorBonus: number;
};

const MAX_ID_LENGTH = 64;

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
 * Validates stats chosen by a player (untrusted input from a request body) into `PlayerDuelStats` with the
 * given gear, or null if they are not a whole-number assignment of one of the allowed stat arrays or a gear
 * bonus is out of range.
 */
export function parseChosenStats(
  chosen: unknown,
  gear: { weaponBonus: number; armorBonus: number },
): PlayerDuelStats | null {
  if (typeof chosen !== "object" || chosen === null) return null;
  const { attack, defense, stamina } = chosen as Record<string, unknown>;
  if (!isIntInRange(attack, 0, 100) || !isIntInRange(defense, 0, 100) || !isIntInRange(stamina, 0, 100)) return null;
  if (!isValidStatArray({ attack, defense, stamina })) return null;
  if (!isIntInRange(gear.weaponBonus, 0, DUEL_CONFIG.WEAPON_MAX)) return null;
  if (!isIntInRange(gear.armorBonus, 0, DUEL_CONFIG.ARMOR_MAX)) return null;
  return { attack, defense, stamina, weaponBonus: gear.weaponBonus, armorBonus: gear.armorBonus };
}
