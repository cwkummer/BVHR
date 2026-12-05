/**
 * Battle constants shared by `GameRoom` and its tests. The duel rules and their balance numbers are in
 * `duel/config.ts`; these are what happens around a duel.
 */

// Post-battle encounter immunity window (3s) and the winner's rewards.
export const POST_BATTLE_IMMUNITY_MS = 3_000;
export const BATTLE_REWARD_XP = 50;
export const BATTLE_REWARD_GOLD = 25;
