/**
 * The duel rules' tunable numbers live in `shared/duel-config.ts` (so the client can use the same stat
 * arrays); this re-export keeps the server's imports short.
 */
export { DUEL_CONFIG, type CoreStats, type DuelConfig } from "shared/duel-config";
