/**
 * Pure projections of room state into the compact values sent to clients.
 */
import type { BattleState, BattleStatus, DuelReveal, PlayerSnapshot } from "shared/protocol";
import type { LivePlayer } from "./live-player";

/**
 * Lean overworld snapshot of a player for roster sync messages (no stats).
 */
export function toPlayerSnapshot(p: LivePlayer): PlayerSnapshot {
  return {
    id: p.id,
    username: p.username,
    x: p.x,
    y: p.y,
    currentZoneId: p.currentZoneId,
    battleId: p.battleId
  };
}

/** The columns of a `battles` row that clients are shown. */
export type BattleSource = {
  id: string;
  zoneId: string;
  player1Id: string;
  player2Id: string;
  startedAt: number;
  endsAt: number;
  revealJson: string;
  status: BattleStatus;
};

/**
 * Projects a stored duel into the `BattleState` sent to its two players. The round length is derived from
 * the stored times, so a duel started before a config change is still played back at its own pace.
 */
export function toBattleState(row: BattleSource): BattleState {
  const reveal = JSON.parse(row.revealJson) as DuelReveal;
  const rounds = Math.max(1, reveal.rounds.length);
  return {
    id: row.id,
    zoneId: row.zoneId,
    player1Id: row.player1Id,
    player2Id: row.player2Id,
    startedAt: row.startedAt,
    endsAt: row.endsAt,
    roundMs: Math.round((row.endsAt - row.startedAt) / rounds),
    status: row.status,
    reveal
  };
}
