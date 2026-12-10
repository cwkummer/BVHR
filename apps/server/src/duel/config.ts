/**
 * The duel rules' tunable numbers live in `shared/duel-config.ts` (so the client can use the same stat
 * arrays); this re-export keeps the server's imports short.
 */
export { type CoreStats, DUEL_CONFIG, type DuelConfig } from "shared/duel-config";
