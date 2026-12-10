/**
 * Shared WebSocket client-to-server and server-to-client message protocol for BHVR Edge RPG.
 * Overworld `PlayerSnapshot` broadcasts carry only identity and position; combat numbers are sent only to the
 * two players in a duel.
 *
 * A duel is resolved by the server in full the moment it starts. The two fighters get the whole result up
 * front (`DuelReveal`) and play it back one round at a time, on the schedule in `BattleState`; nothing the
 * client does changes the outcome, and the server settles the duel at `endsAt`.
 */

/**
 * Lifecycle states of a persisted battle. A battle row exists only while it is `ACTIVE`; it is deleted
 * when it ends. Add a state here (and handle it) before writing any other value.
 */
export const BATTLE_STATUSES = ["ACTIVE"] as const;
export type BattleStatus = (typeof BATTLE_STATUSES)[number];

/** XP and gold granted to a battle winner. */
export type BattleReward = { xp: number; gold: number };

/**
 * Lightweight overworld presence and identity snapshot sent for players in a shard room.
 */
export type PlayerSnapshot = {
  id: string;
  username: string;
  x: number;
  y: number;
  currentZoneId: string | null;
  battleId: string | null;
};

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

/** One round: who attacked first, and one or two attacks (one if the first defeated the defender). */
export type DuelRound = {
  round: number;
  firstAttackerId: string;
  attacks: DuelAttack[];
};

/** The complete, already decided result of a duel. */
export type DuelReveal = {
  fighters: [DuelFighter, DuelFighter];
  rounds: DuelRound[];
  winnerId: string;
};

/**
 * An active duel, synchronized to the two participants. Round `n` (1-based) is shown from
 * `startedAt + (n - 1) × roundMs` for `roundMs`, and the duel is settled at `endsAt`.
 */
export type BattleState = {
  id: string;
  zoneId: string;
  player1Id: string;
  player2Id: string;
  startedAt: number;
  endsAt: number;
  roundMs: number;
  status: BattleStatus;
  reveal: DuelReveal;
};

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
export type MatchInfo = { playersAlive: number; playersTotal: number; endsAt: number };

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
export type ClientMessage = { type: "WASD"; dx: -1 | 0 | 1; dy: -1 | 0 | 1 };

/**
 * Messages broadcast or unicast by `GameRoom` to connected clients.
 */
export type ServerMessage =
  | {
      type: "SYNC_STATE";
      serverNow: number;
      selfId: string;
      players: PlayerSnapshot[];
      battle: BattleState | null;
      match: MatchInfo;
    }
  | { type: "MATCH_UPDATE"; playersAlive: number }
  // This player lost a duel and is out; the room then closes their socket (`CLOSE_ELIMINATED`). There is no
  // spectating.
  | { type: "ELIMINATED"; place: number; playersTotal: number }
  // The match is over; sent to everyone still connected, then the room closes their sockets (`CLOSE_MATCH_OVER`).
  | { type: "GAME_OVER"; results: MatchResults }
  | { type: "SNAPSHOT"; players: Array<{ id: string; x: number; y: number; currentZoneId: string | null }> }
  | { type: "PLAYER_JOINED"; player: PlayerSnapshot }
  | { type: "PLAYER_LEFT"; playerId: string }
  | { type: "BATTLE_STARTED"; serverNow: number; battle: BattleState }
  // A battle could not start because valid player data could not be read; the server retries automatically.
  | { type: "BATTLE_START_FAILED"; reason: "STATS_UNAVAILABLE"; retryInMs: number }
  | {
      type: "BATTLE_ENDED";
      winnerId: string;
      participantIds: [string, string];
      log: string;
      /** What the winner was paid, or null when the battle ended without a reward (e.g. an opponent vanished). */
      reward: BattleReward | null;
    };
