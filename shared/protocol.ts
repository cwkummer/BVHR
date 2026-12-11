/**
 * Shared WebSocket client-to-server and server-to-client message protocol for BHVR Edge RPG.
 * Players are inside buildings and nobody can see where: the only public information is a trip in progress (who is
 * travelling, from where to where, and when they leave and arrive). A player is told only about their own building,
 * their own hit points and their own duel; combat numbers go only to the two players in a duel.
 *
 * A duel is played in rounds of `roundMs` (2.75 seconds). During a round each fighter picks `ATTACK` or `FLEE`
 * (`DUEL_ACTION`); a fighter who has not picked when the round ends attacks. The server accepts choices for a
 * further 0.25 seconds (the grace period for choices that arrive just late), then resolves the round and sends
 * `ROUND_RESOLVED`; the duel ends when someone is defeated or flees.
 */

/**
 * Lifecycle states of a persisted battle. A battle row exists only while it is `ACTIVE`; it is deleted
 * when it ends. Add a state here (and handle it) before writing any other value.
 */
export const BATTLE_STATUSES = ["ACTIVE"] as const;
export type BattleStatus = (typeof BATTLE_STATUSES)[number];

import type { Trip } from "./building-map";

export type { Trip };

/** One duelist, as shown on the duel screen. HP, damage and damage reduction are in half-points (HP × 2). */
export type DuelFighter = {
  id: string;
  username: string;
  attack: number;
  defense: number;
  stamina: number;
  weaponBonus: number;
  armorBonus: number;
  maxHpHalf: number;
  /** Hit points the fighter brought into this duel: hit points carry over from one duel to the next. */
  startHpHalf: number;
  drHalf: number;
};

/** One attack: the dice, the totals, the damage dealt and what the defender has left (half-points). */
export type DuelAttack = {
  attackerId: string;
  defenderId: string;
  attackRoll: number;
  defenseRoll: number;
  /** +1 when the defender's armor is high enough, else 0; already included in `attackTotal`. */
  attackBonus: number;
  attackTotal: number;
  defenseTotal: number;
  damageHalf: number;
  defenderHpHalf: number;
};

/** What a fighter does in a round. Fleeing means leaving the duel at the end of the round, without attacking. */
export const DUEL_ACTIONS = ["ATTACK", "FLEE"] as const;
export type DuelAction = (typeof DUEL_ACTIONS)[number];

/**
 * One resolved round: who attacked first, what each fighter chose, the attacks that happened (none, one or two:
 * a fleeing fighter does not attack, and a fighter defeated by the first attack does not strike back) and who
 * fled (a fighter who flees and is not defeated this round leaves the duel).
 */
export type DuelRound = {
  round: number;
  firstAttackerId: string;
  actions: Record<string, DuelAction>;
  attacks: DuelAttack[];
  fledIds: string[];
};

/**
 * An active duel, synchronized to the two participants. `rounds` are the rounds resolved so far; the current
 * round `round` (1-based) ends at `roundEndsAt`, when the server resolves it with whatever each fighter chose
 * (an unchosen action is `ATTACK`). `myAction` is what the receiving player has chosen so far this round.
 */
export type BattleState = {
  id: string;
  /** The building the duel is in (known only to the two fighters). */
  buildingId: number;
  player1Id: string;
  player2Id: string;
  fighters: [DuelFighter, DuelFighter];
  rounds: DuelRound[];
  round: number;
  roundStartedAt: number;
  roundEndsAt: number;
  roundMs: number;
  status: BattleStatus;
  myAction: DuelAction | null;
};

/** How a duel ended: someone was defeated, or someone fled. */
export type BattleOutcome = "defeat" | "fled";

/** One player's final standing: 1 is the winner, and a player eliminated while N were alive places Nth. */
export type MatchPlacement = { playerId: string; username: string; place: number };

/** How a match ended and who placed where. `winnerId` is null when time ran out with several survivors. */
export type MatchResults = {
  matchId: string;
  winnerId: string | null;
  endedBy: "last_standing" | "time_limit";
  /** Best place first. Survivors of a timed-out match all share place 1. */
  placements: MatchPlacement[];
};

/** Live match numbers for the HUD, sent with `SYNC_STATE` and kept up to date by `MATCH_UPDATE`. */
export type MatchInfo = { playersAlive: number; playersTotal: number; endsAt: number; buildingCount: number };

/**
 * What a player knows about themselves: their name, the building they are in (null while travelling), their trip if they are
 * on one, and their hit points (half-points), which carry over between duels and never regenerate.
 */
export type SelfState = {
  username: string;
  buildingId: number | null;
  trip: Trip | null;
  hpHalf: number;
  maxHpHalf: number;
};

/** Where the regional lobby stands for a player waiting in it. `startsAt` is null until enough have queued. */
export type LobbyStatus = {
  queued: number;
  minPlayers: number;
  maxPlayers: number;
  startsAt: number | null;
  serverNow: number;
};

/** WebSocket close codes with a meaning to the client (it does not reconnect after either). */
export const CLOSE_ELIMINATED = 4002;
export const CLOSE_MATCH_OVER = 4003;

/**
 * Messages sent by connected clients over the room WebSocket.
 */
export type ClientMessage =
  // Start a trip to another building. Allowed only from a building, not during a duel or another trip.
  | { type: "TRAVEL"; to: number }
  // The player's choice for the current round of their duel; the last choice before the round ends counts.
  | { type: "DUEL_ACTION"; battleId: string; round: number; action: DuelAction };

/**
 * Messages broadcast or unicast by `GameRoom` to connected clients.
 */
export type ServerMessage =
  | {
      type: "SYNC_STATE";
      serverNow: number;
      selfId: string;
      self: SelfState;
      /** Everyone who is travelling right now (public). Players inside buildings are not listed. */
      trips: Trip[];
      battle: BattleState | null;
      match: MatchInfo;
    }
  | { type: "MATCH_UPDATE"; playersAlive: number }
  // This player lost a duel and is out; the room then closes their socket (`CLOSE_ELIMINATED`). There is no
  // spectating.
  | { type: "ELIMINATED"; place: number; playersTotal: number }
  // The match is over; sent to everyone still connected, then the room closes their sockets (`CLOSE_MATCH_OVER`).
  | { type: "GAME_OVER"; results: MatchResults }
  // Trips that started since the last announcement (anyone's: the traveller is told too). The room announces trips in
  // batches, at most once per `tripAnnounceMs` (one second by default), so that a busy room sends one message to
  // each player instead of one per trip. A trip may therefore be announced up to that long after it started.
  | { type: "TRIPS_STARTED"; trips: Trip[] }
  // The receiving player's own state changed (arrived in a building, hit points after a duel).
  | { type: "SELF_UPDATE"; self: SelfState }
  // A duel ended in a death. Sent to everyone, by name only: nothing about where it happened.
  | { type: "PLAYER_KILLED"; winnerName: string; loserName: string }
  | { type: "BATTLE_STARTED"; serverNow: number; battle: BattleState }
  // A round was resolved. `next` is the following round's deadline, or null when this round ended the duel.
  | {
      type: "ROUND_RESOLVED";
      battleId: string;
      serverNow: number;
      round: DuelRound;
      /** Hit points left per fighter, in half-points. */
      hpHalf: Record<string, number>;
      next: { round: number; startedAt: number; endsAt: number } | null;
    }
  | {
      type: "BATTLE_ENDED";
      outcome: BattleOutcome;
      /** The fighter who was defeated, or null if the duel ended because someone fled. */
      loserId: string | null;
      /** Fighters who fled (and were not defeated this round). */
      fledIds: string[];
      participantIds: [string, string];
      log: string;
    };
