/**
 * Pure projections of room state into the compact values sent to clients.
 */
import type { BattleState, BattleStatus, DuelAction, DuelFighter, DuelRound, PlayerSnapshot } from "shared/protocol";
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
    battleId: p.battleId,
  };
}

/** The columns of a `battles` row that clients are shown. */
export type BattleSource = {
  id: string;
  zoneId: string;
  player1Id: string;
  player2Id: string;
  fightersJson: string;
  roundsJson: string;
  round: number;
  roundStartedAt: number;
  roundEndsAt: number;
  action1: string | null;
  action2: string | null;
  status: BattleStatus;
};

const asAction = (v: string | null): DuelAction | null => (v === "ATTACK" || v === "FLEE" ? v : null);

/**
 * Projects a stored duel into the `BattleState` sent to one of its players: the rounds resolved so far, the
 * current round's deadline, and what that player (only) has chosen for the current round.
 */
export function toBattleState(row: BattleSource, forPlayerId: string): BattleState {
  const mine = forPlayerId === row.player1Id ? row.action1 : forPlayerId === row.player2Id ? row.action2 : null;
  return {
    id: row.id,
    zoneId: row.zoneId,
    player1Id: row.player1Id,
    player2Id: row.player2Id,
    fighters: JSON.parse(row.fightersJson) as [DuelFighter, DuelFighter],
    rounds: JSON.parse(row.roundsJson) as DuelRound[],
    round: row.round,
    roundStartedAt: row.roundStartedAt,
    roundEndsAt: row.roundEndsAt,
    roundMs: row.roundEndsAt - row.roundStartedAt,
    status: row.status,
    myAction: asAction(mine),
  };
}
