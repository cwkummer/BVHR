/**
 * Pure projections of room state into the compact values sent to clients.
 */
import type { BattleState, BattleStatus, DuelAction, DuelFighter, DuelRound, SelfState, Trip } from "shared/protocol";

/** The columns of a `battles` row that clients are shown. */
export type BattleSource = {
  id: string;
  buildingId: number;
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
    buildingId: row.buildingId,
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

/** What a roster entry says about where a player is. */
export type PlacedPlayer = {
  playerId: string;
  username: string;
  buildingId: number;
  travelTo: number | null;
  departedAt: number;
  arrivesAt: number;
  hpHalf: number;
};

/** The public trip of a player who is travelling, or null when they are inside a building. */
export function toTrip(p: PlacedPlayer): Trip | null {
  if (p.travelTo === null) return null;
  return {
    playerId: p.playerId,
    username: p.username,
    from: p.buildingId,
    to: p.travelTo,
    departedAt: p.departedAt,
    arrivesAt: p.arrivesAt,
  };
}

/** What a player is told about themselves: where they are and their hit points. */
export function toSelfState(p: PlacedPlayer, maxHpHalf: number): SelfState {
  const trip = toTrip(p);
  return { username: p.username, buildingId: trip ? null : p.buildingId, trip, hpHalf: p.hpHalf, maxHpHalf };
}
