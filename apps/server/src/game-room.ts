/**
 * Match Durable Object (`GameRoom`): one instance is one match. The lobby creates it for a fixed roster
 * (`initMatch`); it runs real-time movement, zone encounters, live round-by-round duels and elimination on the
 * Durable Object runtime (sockets, SQLite, alarms); and when the match is over and its result is safely in D1 it
 * wipes its own storage, so the room exists only for one game.
 * The logic that does not need the runtime lives in `./room/*` so it can be unit tested on its own:
 *   movement.ts, duels.ts, rate-limit.ts, snapshots.ts  - pure game rules
 *   encounters.ts                                       - who fights whom
 *   keyed-queue.ts                                      - per-battle serialization
 *   recovery.ts                                         - SQLite persistence
 *   socket-hub.ts, alarm-schedule.ts                    - runtime wrappers
 *
 * Concurrency & durability guarantees:
 *  - `ctx.blockConcurrencyWhile(...)` runs DO SQLite migrations, recovers active players/battles,
 *    prunes orphaned rows, and arms the next alarm.
 *  - Movement runs on a 50ms on-demand loop while players hold non-zero WASD vectors and flushes
 *    dirty coordinates to DO SQLite at most once per second or when movement stops.
 *  - A duel runs in rounds of `ROUND_MS`. Each player chooses Attack or Flee (`DUEL_ACTION`; no choice means
 *    Attack); the alarm resolves the round at its deadline, stores it in the round log and starts the next one,
 *    until someone is defeated or flees. A per-battle queue makes sure each round is resolved exactly once.
 *  - There are no rewards. The only thing written to D1 is the finished match's result, retried until it succeeds.
 */
import { DurableObject } from "cloudflare:workers";
import { and, count, eq, isNull, lte, min } from "drizzle-orm";
import { type DrizzleSqliteDODatabase, drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import {
  type BattleOutcome,
  CLOSE_ELIMINATED,
  CLOSE_MATCH_OVER,
  type ClientMessage,
  type DuelAction,
  type DuelFighter,
  type DuelRound,
  type MatchInfo,
  type MatchResults,
  type ServerMessage,
} from "shared/protocol";
import migrations from "../drizzle-do/migrations/migrations";
import { d1Run, storageDeleteAlarm, storageDeleteAll } from "./cf-async";
import { POST_BATTLE_IMMUNITY_MS } from "./combat";
import { battles, type MatchStateRow, matchState, type PlayerRow, players, roster } from "./db/do-schema";
import { cryptoRandom, type RandomSource } from "./duel/random";
import { pickEncounterPairs } from "./encounters";
import type { Env } from "./index";
import { matchConfigFromEnv } from "./match-config";
import { type PlayerIdentity, parsePlayerIdHeader } from "./player-identity";
import { AlarmScheduler, earliestCooldownExpiry, earliestTime } from "./room/alarm-schedule";
import {
  createDuelFighters,
  type Duelist,
  duelConfigFromEnv,
  isActionOnTime,
  resolveDuelRound,
  roundResolveAt,
} from "./room/duels";
import { dueForfeits, type ForfeitTimes, nextForfeitDeadline } from "./room/forfeit";
import { KeyedSerialQueue } from "./room/keyed-queue";
import { createLivePlayer, type LivePlayer } from "./room/live-player";
import { isSilent, LIVENESS_CHECK_MS } from "./room/liveness";
import { advanceMovement, anyPlayerMoving, tickDeltaSeconds, toDirection } from "./room/movement";
import { isFreeStop, MAX_MESSAGE_CHARS, tryConsumeMessageToken } from "./room/rate-limit";
import { recoverRoomState, resetParticipantsAfterBattle } from "./room/recovery";
import { toBattleState, toPlayerSnapshot } from "./room/snapshots";
import { SocketHub } from "./room/socket-hub";
import { spawnFor } from "./room/spawn";

const MOVEMENT_TICK_MS = 50;
const POSITION_FLUSH_MS = 1_000;
/** How long to wait before retrying the final D1 write of a finished match. */
const FINALIZE_RETRY_MS = 5_000;

/** What the lobby tells a new room: its id, region, fixed roster and how long the match may last. */
export type MatchSpec = {
  matchId: string;
  region: string;
  players: {
    id: string;
    username: string;
    /** The stats the player chose for this game, and their gear. */
    attack: number;
    defense: number;
    stamina: number;
    weaponBonus: number;
    armorBonus: number;
  }[];
  maxMinutes: number;
};

export class GameRoom extends DurableObject<Env> {
  db: DrizzleSqliteDODatabase;
  private state = new Map<string, LivePlayer>();
  private readonly hub: SocketHub;
  private readonly alarms: AlarmScheduler;
  private readonly battleQueue = new KeyedSerialQueue();
  private loop: ReturnType<typeof setTimeout> | null = null;
  private loopTickActive = false;
  private lastTickAt = 0;
  private lastPositionFlushAt = 0;
  // Earliest time the final D1 write of a finished match may be retried; null when not backing off.
  private finalizeRetryAt: number | null = null;
  // Set once the room has wiped its storage after the match; it then refuses everything.
  private wiped = false;
  // Where duel dice and initiative come from. Real randomness; only a test would replace it.
  private readonly rng: RandomSource = cryptoRandom;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    this.hub = new SocketHub(ctx);
    this.alarms = new AlarmScheduler(ctx.storage);
    // Respond automatically to lightweight "ping" frames without waking or running full message handlers.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      const now = Date.now();
      this.lastTickAt = now;
      this.lastPositionFlushAt = now;
      this.alarms.reset();
      this.state = recoverRoomState(this.db, ctx.storage, this.hub.openPlayerIds(), now);
      // After a restart, anyone on the roster without a connection starts their forfeit clock now.
      const connected = this.hub.openPlayerIds();
      for (const entry of this.db.select().from(roster).where(isNull(roster.place)).all()) {
        if (!connected.has(entry.playerId)) this.markAbsent(entry.playerId, now);
      }
      await this.syncNextAlarm();
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Joining and leaving
  // ---------------------------------------------------------------------------------------------

  /**
   * Called by the lobby (over RPC) to turn this room into a match with a fixed roster. Repeating the call for a
   * match that already exists changes nothing, so the lobby can safely retry.
   */
  async initMatch(spec: MatchSpec): Promise<void> {
    if (this.getMatch()) return;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.db
        .insert(matchState)
        .values({
          id: spec.matchId,
          region: spec.region,
          startedAt: now,
          endsAt: now + spec.maxMinutes * 60_000,
          status: "ACTIVE",
        })
        .run();
      for (const p of spec.players) {
        this.db
          .insert(roster)
          .values({
            playerId: p.id,
            username: p.username,
            attack: p.attack,
            defense: p.defense,
            stamina: p.stamina,
            weaponBonus: p.weaponBonus,
            armorBonus: p.armorBonus,
            // Nobody has connected yet: the forfeit clock for a no-show starts with the match.
            absentSince: now,
          })
          .run();
      }
    });
    await this.syncNextAlarm();
  }

  /**
   * Whether `playerId` may leave this match for the lobby: they are on the roster and either eliminated or the
   * match is over. Called by the Worker for "Back to lobby" while the match is still running.
   */
  canLeave(playerId: string): boolean {
    if (this.wiped) return true;
    const match = this.getMatch();
    if (!match || match.status === "FINISHED") return true;
    const entry = this.db.select().from(roster).where(eq(roster.playerId, playerId)).get();
    return !entry || entry.place !== null;
  }

  /**
   * Handles WebSocket upgrade requests forwarded by the Worker entry point. Only players on the match's roster
   * get in; an eliminated player, or anyone arriving after the match ended, is told so and disconnected.
   */
  async fetch(request: Request): Promise<Response> {
    if (this.wiped) return Response.json({ error: "This match is over" }, { status: 404 });

    if (request.headers.get("Upgrade") !== "websocket") {
      return Response.json({ error: "Expected WebSocket upgrade" }, { status: 426 });
    }

    const playerId = parsePlayerIdHeader(request.headers.get("X-Player-Id"));
    if (!playerId) {
      return Response.json({ error: "Missing or invalid player id header" }, { status: 400 });
    }
    const match = this.getMatch();
    if (!match) return Response.json({ error: "No such match" }, { status: 404 });
    const entry = this.db.select().from(roster).where(eq(roster.playerId, playerId)).get();
    if (!entry) return Response.json({ error: "You are not in this match" }, { status: 403 });
    const gone = this.refusalFor(playerId);
    if (gone) return gone;
    const profile: PlayerIdentity = { id: playerId, username: entry.username };

    const [client, server] = Object.values(new WebSocketPair());
    this.hub.accept(server, profile.id);
    this.hub.closeSuperseded(profile.id, server);
    this.db.update(roster).set({ absentSince: null, hasConnected: true }).where(eq(roster.playerId, profile.id)).run();

    const { player, isNewJoin } = this.hydrateOrCreatePlayer(profile, entry);
    this.sendInitialSync(server, profile.id, player, isNewJoin);
    // Start the periodic check for silent sockets now that someone is connected.
    await this.syncNextAlarm();

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------------------------------------
  // The match
  // ---------------------------------------------------------------------------------------------

  private getMatch(): MatchStateRow | undefined {
    return this.db.select().from(matchState).get();
  }

  private rosterCounts(): { alive: number; total: number } {
    const all = this.db.select({ n: count() }).from(roster).get()?.n ?? 0;
    const alive = this.db.select({ n: count() }).from(roster).where(isNull(roster.place)).get()?.n ?? 0;
    return { alive, total: all };
  }

  private matchInfo(match: MatchStateRow): MatchInfo {
    const { alive, total } = this.rosterCounts();
    return { playersAlive: alive, playersTotal: total, endsAt: match.endsAt };
  }

  /**
   * For a player who may not play any more (the match is over, or they were eliminated) returns a WebSocket
   * that delivers that news and closes at once, so the client can show the right screen; null for a player
   * who is still in the game.
   */
  private refusalFor(playerId: string): Response | null {
    const match = this.getMatch();
    if (!match) return null;
    const entry = this.db.select().from(roster).where(eq(roster.playerId, playerId)).get();
    let message: ServerMessage;
    let code: number;
    if (match.status === "FINISHED" && match.resultsJson) {
      message = { type: "GAME_OVER", results: JSON.parse(match.resultsJson) as MatchResults };
      code = CLOSE_MATCH_OVER;
    } else if (entry && entry.place !== null) {
      message = { type: "ELIMINATED", place: entry.place, playersTotal: this.rosterCounts().total };
      code = CLOSE_ELIMINATED;
    } else {
      return null;
    }
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.send(JSON.stringify(message));
    server.close(code, "Not playing");
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Re-syncs an existing `LivePlayer` on reconnect (resetting movement/dirty state and refreshing
   * the username from the roster when outside combat) or inserts and registers a brand-new player row.
   */
  private hydrateOrCreatePlayer(
    profile: PlayerIdentity,
    entry: { x: number | null; y: number | null },
  ): { player: LivePlayer; isNewJoin: boolean } {
    const existing = this.state.get(profile.id);

    if (existing) {
      // Reset stale movement vectors and dirty flag when a socket reconnects.
      existing.dx = 0;
      existing.dy = 0;
      existing.dirty = false;

      // Sync the username from the roster when reconnecting outside of an active battle.
      if (!existing.battleId) {
        existing.username = profile.username;
        this.db.update(players).set({ username: existing.username }).where(eq(players.id, existing.id)).run();
      }
      return { player: existing, isNewJoin: false };
    }

    // A player coming back (or a first-time player) appears where they last stood, or at the spawn point.
    const spawn = spawnFor(entry);
    const row: PlayerRow = {
      id: profile.id,
      username: profile.username,
      x: spawn.x,
      y: spawn.y,
      currentZoneId: spawn.currentZoneId,
      battleId: null,
      battleCooldownUntil: 0,
    };
    this.db.insert(players).values(row).run();
    const player = createLivePlayer(row, Date.now());
    this.state.set(profile.id, player);
    return { player, isNewJoin: true };
  }

  /**
   * Sends the initial `SYNC_STATE` snapshot (including the active duel and its full round log if the
   * player reconnects mid-duel, so their client can pick the duel up at the right round) to the newly
   * connected socket and broadcasts `PLAYER_JOINED` to other players on fresh joins.
   */
  private sendInitialSync(server: WebSocket, selfId: string, player: LivePlayer, isNewJoin: boolean): void {
    const rawBattle = player.battleId
      ? (this.db.select().from(battles).where(eq(battles.id, player.battleId)).get() ?? null)
      : null;

    const syncMsg: ServerMessage = {
      type: "SYNC_STATE",
      serverNow: Date.now(),
      selfId,
      players: Array.from(this.state.values(), toPlayerSnapshot),
      battle: rawBattle ? toBattleState(rawBattle, selfId) : null,
      match: this.matchInfo(this.getMatch()!),
    };
    server.send(JSON.stringify(syncMsg));

    if (isNewJoin) {
      this.hub.broadcast({ type: "PLAYER_JOINED", player: toPlayerSnapshot(player) }, server);
    }
  }

  /**
   * Removes a player who has no open socket and is not in a duel (a player in a duel stays until it is
   * settled), notifying the room via `PLAYER_LEFT`. Always stops their movement.
   */
  private removeIfDisconnected(playerId: string): void {
    this.markAbsent(playerId, Date.now());
    const p = this.state.get(playerId);
    if (!p) return;
    // Remember where they stood so they return to the same spot.
    this.db.update(roster).set({ x: p.x, y: p.y }).where(eq(roster.playerId, playerId)).run();
    p.dx = 0;
    p.dy = 0;
    if (!p.battleId) {
      this.state.delete(playerId);
      this.db.delete(players).where(eq(players.id, playerId)).run();
      this.hub.broadcast({ type: "PLAYER_LEFT", playerId });
    }
  }

  /** Starts the forfeit clock for a player with no connection (keeps the earlier time if it is already running). */
  private markAbsent(playerId: string, now: number): void {
    this.db
      .update(roster)
      .set({ absentSince: now })
      .where(and(eq(roster.playerId, playerId), isNull(roster.absentSince), isNull(roster.place)))
      .run();
  }

  private forfeitTimes(): ForfeitTimes {
    const config = matchConfigFromEnv(this.env);
    return { noShowMs: config.noShowSeconds * 1000, absentMs: config.absentSeconds * 1000 };
  }

  /**
   * Eliminates players who have been away too long (see `room/forfeit.ts`), longest-away first, exactly as if
   * they had lost a duel: they place last among those alive, and the match ends when one player is left.
   */
  private forfeitAbsentPlayers(now: number): void {
    const times = this.forfeitTimes();
    const inDuel = (id: string) => Boolean(this.state.get(id)?.battleId);
    const due = dueForfeits(this.db.select().from(roster).all(), inDuel, now, times);
    for (const id of due) {
      if (this.getMatch()?.status !== "ACTIVE") return;
      let elimination: ReturnType<GameRoom["eliminateInTx"]>;
      this.ctx.storage.transactionSync(() => {
        elimination = this.eliminateInTx(id, now);
      });
      this.announceElimination(id, elimination);
    }
  }

  /**
   * Closes every socket that has not pinged for `SOCKET_SILENCE_MS` (its player's connection died without a close
   * frame) and removes its player from the world unless they are in a duel, exactly as if the socket had closed.
   */
  private dropSilentSockets(now: number): void {
    for (const { ws, playerId, heardAt } of this.hub.openSockets()) {
      if (!isSilent(heardAt, now)) continue;
      try {
        ws.close(1001, "No ping");
      } catch {
        // Already closing.
      }
      if (!this.hub.hasOpenSocket(playerId, ws)) this.removeIfDisconnected(playerId);
    }
  }

  /**
   * Removes each listed player that no longer has an open socket and is not in an active battle.
   */
  private pruneDisconnectedPlayers(playerIds: string[]) {
    for (const playerId of playerIds) {
      if (this.hub.hasOpenSocket(playerId)) continue;
      this.removeIfDisconnected(playerId);
    }
  }

  /**
   * Handles WebSocket close frames: closes the socket with a valid code and prunes the player
   * if they have no other open sockets and are not in an active battle.
   */
  async webSocketClose(ws: WebSocket, code: number) {
    const playerId = SocketHub.playerIdOf(ws);
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    try {
      ws.close(safeCode, "Closed");
    } catch {
      // Ignore already-closed sockets.
    }

    if (playerId && !this.hub.hasOpenSocket(playerId, ws)) {
      this.removeIfDisconnected(playerId);
      // The player's forfeit clock has started: make sure the alarm will be there when it runs out.
      await this.syncNextAlarm();
    }
  }

  /**
   * Handles WebSocket error events by delegating to `webSocketClose` with code 1011.
   */
  async webSocketError(ws: WebSocket, error: unknown) {
    console.error("WebSocket error:", error);
    await this.webSocketClose(ws, 1011);
  }

  // ---------------------------------------------------------------------------------------------
  // Client messages
  // ---------------------------------------------------------------------------------------------

  /**
   * Processes incoming client WebSocket frames (`WASD` movement vectors and `DUEL_ACTION` round choices),
   * enforcing per-player token-bucket rate limiting (allowing stop `{ dx: 0, dy: 0 }` inputs through).
   */
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    const playerId = SocketHub.playerIdOf(ws);
    if (!playerId) return;
    const p = this.state.get(playerId);
    if (!p) return;
    if (raw.length > MAX_MESSAGE_CHARS) return;

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }
    // Valid JSON can still be `null`, a number or a string: only an object is a message.
    if (typeof msg !== "object" || msg === null) return;

    if (!tryConsumeMessageToken(p, Date.now(), isFreeStop(msg, p.dx !== 0 || p.dy !== 0))) return;

    if (msg.type === "DUEL_ACTION") {
      this.recordDuelAction(p, msg);
      return;
    }

    if (msg.type === "WASD" && !p.battleId) {
      p.dx = toDirection(msg.dx);
      p.dy = toDirection(msg.dy);
      if (p.dx !== 0 || p.dy !== 0) {
        this.ensureLoopRunning();
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Movement loop
  // ---------------------------------------------------------------------------------------------

  /**
   * Advances movement for active non-battle players, starts any due encounters, flushes dirty positions
   * periodically, and broadcasts position `SNAPSHOT` updates.
   */
  private async runMovementTick(): Promise<void> {
    const now = Date.now();
    const dt = tickDeltaSeconds(now, this.lastTickAt);
    this.lastTickAt = now;

    const { anyoneMoving, moved } = advanceMovement(this.state.values(), dt, now);

    // Synchronous: the roster is read from this room's own SQLite, so a due duel starts before the broadcast below.
    this.startDueEncounters(now);

    const flushNow = Date.now();
    if (!anyoneMoving || flushNow - this.lastPositionFlushAt >= POSITION_FLUSH_MS) {
      this.flushDirtyPositions();
      this.lastPositionFlushAt = flushNow;
    }

    if (moved.length > 0) {
      this.hub.broadcast({ type: "SNAPSHOT", players: moved });
    }
  }

  /**
   * Schedules the next movement loop tick if no timer is already pending.
   */
  private scheduleNextTick() {
    if (this.loop) return;
    this.loop = setTimeout(() => {
      this.loop = null;
      this.loopTickActive = true;
      void this.runMovementTick()
        .catch((err) => {
          console.error("Movement tick error:", err);
        })
        .finally(() => {
          this.loopTickActive = false;
          if (anyPlayerMoving(this.state.values())) {
            this.scheduleNextTick();
          }
        });
    }, MOVEMENT_TICK_MS);
  }

  /**
   * Starts the movement loop if idle and not currently mid-tick.
   */
  private ensureLoopRunning() {
    if (this.loop || this.loopTickActive) return;
    this.lastTickAt = Date.now();
    this.scheduleNextTick();
  }

  /**
   * Persists coordinates and `currentZoneId` for all players flagged `dirty` in a single DO transaction. One row per
   * moving player: the roster's copy of the position is written only when a player leaves (disconnect or recovery).
   */
  private flushDirtyPositions() {
    const dirtyPlayers = Array.from(this.state.values()).filter((p) => p.dirty);
    if (dirtyPlayers.length === 0) return;

    this.ctx.storage.transactionSync(() => {
      for (const p of dirtyPlayers) {
        this.db
          .update(players)
          .set({ x: p.x, y: p.y, currentZoneId: p.currentZoneId })
          .where(eq(players.id, p.id))
          .run();
        p.dirty = false;
      }
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Encounters and duels
  // ---------------------------------------------------------------------------------------------

  /**
   * Begins every currently due zone encounter (see `pickEncounterPairs`). The players' stats for this game are
   * on the roster, so a duel starts at once.
   */
  private startDueEncounters(now: number): void {
    // No new duel once the time limit has passed: each one would hold the match open past its limit (it only ends
    // when no duel is running), and could knock players out after time is up.
    const match = this.getMatch();
    if (match?.status !== "ACTIVE" || now >= match.endsAt) return;
    const candidates = Array.from(this.state.values());
    let started = false;
    for (const { zoneId, first, second } of pickEncounterPairs(candidates, now)) {
      const a = this.duelist(first);
      const b = this.duelist(second);
      if (!a || !b) continue;
      first.dx = first.dy = second.dx = second.dy = 0;
      this.startBattle(a, b, zoneId, now);
      started = true;
    }
    // The first round of a new duel needs an alarm at its deadline.
    if (started) this.syncNextAlarm().catch((err) => console.error("Could not schedule the duel's alarm:", err));
  }

  /** A player as a duelist: their username and the stats they chose for this game, from the roster. */
  private duelist(p: LivePlayer): Duelist | null {
    const entry = this.db.select().from(roster).where(eq(roster.playerId, p.id)).get();
    if (!entry) return null;
    return {
      id: p.id,
      username: p.username,
      stats: {
        attack: entry.attack,
        defense: entry.defense,
        stamina: entry.stamina,
        weaponBonus: entry.weaponBonus,
        armorBonus: entry.armorBonus,
      },
    };
  }

  /**
   * Stores a new duel (round 1 starts now) and marks both participants as in it, then sends each of them
   * `BATTLE_STARTED`. The alarm resolves each round at its deadline.
   */
  private startBattle(p1: Duelist, p2: Duelist, zoneId: string, now: number) {
    this.flushDirtyPositions();
    const config = duelConfigFromEnv(this.env.DUEL_ROUND_MS);
    const fighters = createDuelFighters(p1, p2, config);
    const battle = {
      id: crypto.randomUUID(),
      zoneId,
      player1Id: p1.id,
      player2Id: p2.id,
      fightersJson: JSON.stringify(fighters),
      roundsJson: "[]",
      round: 1,
      roundStartedAt: now,
      roundEndsAt: now + config.ROUND_MS,
      hp1Half: fighters[0].maxHpHalf,
      hp2Half: fighters[1].maxHpHalf,
      action1: null,
      action2: null,
      status: "ACTIVE" as const,
    };

    this.ctx.storage.transactionSync(() => {
      this.db.insert(battles).values(battle).run();
      for (const id of [p1.id, p2.id]) {
        const p = this.state.get(id);
        if (p) p.battleId = battle.id;
        this.db.update(players).set({ battleId: battle.id }).where(eq(players.id, id)).run();
      }
    });

    for (const id of [p1.id, p2.id]) {
      this.hub.sendToPlayers([id], { type: "BATTLE_STARTED", serverNow: now, battle: toBattleState(battle, id) });
    }
  }

  /**
   * Records a player's choice for the current round of their duel. Choices for another duel or a round that has
   * already ended are ignored; within a round the last choice counts.
   */
  private recordDuelAction(p: LivePlayer, msg: Extract<ClientMessage, { type: "DUEL_ACTION" }>): void {
    if (!p.battleId || msg.battleId !== p.battleId) return;
    if (msg.action !== "ATTACK" && msg.action !== "FLEE") return;
    const battle = this.db.select().from(battles).where(eq(battles.id, p.battleId)).get();
    if (battle?.status !== "ACTIVE") return;
    // A choice made just before the timer ran out may arrive a moment after it: it still counts (see `ACTION_GRACE_MS`).
    const config = duelConfigFromEnv(this.env.DUEL_ROUND_MS);
    if (msg.round !== battle.round || !isActionOnTime(Date.now(), battle.roundEndsAt, config)) return;
    this.db
      .update(battles)
      .set(battle.player1Id === p.id ? { action1: msg.action } : { action2: msg.action })
      .where(eq(battles.id, battle.id))
      .run();
  }

  /**
   * Resolves the current round of a duel whose deadline has passed, inside the battle queue so it happens exactly
   * once. A player who chose nothing attacks. If someone is defeated or flees the duel ends; otherwise the next
   * round starts at once.
   */
  private async advanceDuelLocked(battleId: string) {
    const battle = this.db.select().from(battles).where(eq(battles.id, battleId)).get();
    const now = Date.now();
    const config = duelConfigFromEnv(this.env.DUEL_ROUND_MS);
    const resolveAt = battle ? roundResolveAt(battle.roundEndsAt, config) : 0;
    if (battle?.status !== "ACTIVE" || resolveAt > now) return;

    const participantIds: [string, string] = [battle.player1Id, battle.player2Id];
    const present = participantIds.map((id) => this.state.get(id)).filter((p): p is LivePlayer => p !== undefined);
    if (present.length < 2) {
      // A participant vanished from the room (this should not happen while a duel is running): end the duel.
      this.ctx.storage.transactionSync(() => {
        this.db.delete(battles).where(eq(battles.id, battle.id)).run();
        resetParticipantsAfterBattle(this.db, present, now + POST_BATTLE_IMMUNITY_MS);
      });
      this.hub.sendToPlayers(participantIds, {
        type: "BATTLE_ENDED",
        outcome: "fled",
        loserId: null,
        fledIds: [],
        participantIds,
        log: "Opponent was unavailable; the duel ended.",
      });
      this.pruneDisconnectedPlayers(participantIds);
      return;
    }

    const fighters = JSON.parse(battle.fightersJson) as [DuelFighter, DuelFighter];
    const rounds = JSON.parse(battle.roundsJson) as DuelRound[];
    const chosen: Record<string, DuelAction> = {};
    if (battle.action1 === "ATTACK" || battle.action1 === "FLEE") chosen[battle.player1Id] = battle.action1;
    if (battle.action2 === "ATTACK" || battle.action2 === "FLEE") chosen[battle.player2Id] = battle.action2;

    const resolved = resolveDuelRound(
      fighters,
      [battle.hp1Half, battle.hp2Half],
      battle.round,
      chosen,
      this.rng,
      config,
    );
    rounds.push(resolved.round);
    const hpHalf = { [fighters[0].id]: resolved.hpHalf[0], [fighters[1].id]: resolved.hpHalf[1] };

    if (!resolved.over) {
      // The next round starts as this one is resolved, or now if the alarm was late, and gets its full length.
      const startedAt = Math.max(resolveAt, now);
      const next = { round: battle.round + 1, startedAt, endsAt: startedAt + config.ROUND_MS };
      this.db
        .update(battles)
        .set({
          roundsJson: JSON.stringify(rounds),
          round: next.round,
          roundStartedAt: next.startedAt,
          roundEndsAt: next.endsAt,
          hp1Half: resolved.hpHalf[0],
          hp2Half: resolved.hpHalf[1],
          action1: null,
          action2: null,
        })
        .where(eq(battles.id, battle.id))
        .run();
      this.hub.sendToPlayers(participantIds, {
        type: "ROUND_RESOLVED",
        battleId: battle.id,
        serverNow: now,
        round: resolved.round,
        hpHalf,
        next,
      });
      return;
    }

    // The duel is over: remove it, free the players with their immunity and, if someone was defeated,
    // eliminate them (which ends the match if one player is left), all in one transaction.
    const outcomeKind: BattleOutcome = resolved.defeatedId ? "defeat" : "fled";
    const outcome: { elimination?: { place: number; results: MatchResults | null } } = {};
    this.ctx.storage.transactionSync(() => {
      this.db.delete(battles).where(eq(battles.id, battle.id)).run();
      resetParticipantsAfterBattle(this.db, present, now + POST_BATTLE_IMMUNITY_MS);
      if (resolved.defeatedId) outcome.elimination = this.eliminateInTx(resolved.defeatedId, now);
    });

    const name = (id: string) => fighters.find((f) => f.id === id)?.username ?? "A fighter";
    const winnerName = resolved.defeatedId ? name(participantIds.find((id) => id !== resolved.defeatedId)!) : null;
    const log = resolved.defeatedId
      ? `${winnerName} defeated ${name(resolved.defeatedId)} in ${rounds.length} round${rounds.length === 1 ? "" : "s"}!`
      : resolved.fledIds.length === 2
        ? "Both fighters fled the duel."
        : `${name(resolved.fledIds[0])} fled the duel.`;

    this.hub.sendToPlayers(participantIds, {
      type: "ROUND_RESOLVED",
      battleId: battle.id,
      serverNow: now,
      round: resolved.round,
      hpHalf,
      next: null,
    });
    this.hub.sendToPlayers(participantIds, {
      type: "BATTLE_ENDED",
      outcome: outcomeKind,
      loserId: resolved.defeatedId,
      fledIds: resolved.fledIds,
      participantIds,
      log,
    });
    if (resolved.defeatedId) this.announceElimination(resolved.defeatedId, outcome.elimination);
    this.pruneDisconnectedPlayers(participantIds);
  }

  // ---------------------------------------------------------------------------------------------
  // Elimination and the end of the match
  // ---------------------------------------------------------------------------------------------

  /**
   * Eliminates `loserId` (call inside `transactionSync`): they place as many players as were alive, leave the
   * world, and if only one player is left the match finishes with that player as the winner. Returns the place
   * and the results when the match finished, or null if the player was already out.
   */
  private eliminateInTx(loserId: string, now: number): { place: number; results: MatchResults | null } | undefined {
    const entry = this.db.select().from(roster).where(eq(roster.playerId, loserId)).get();
    if (!entry || entry.place !== null) return undefined;
    const { alive } = this.rosterCounts();
    this.db.update(roster).set({ place: alive, eliminatedAt: now }).where(eq(roster.playerId, loserId)).run();
    this.state.delete(loserId);
    this.db.delete(players).where(eq(players.id, loserId)).run();
    const results = alive - 1 <= 1 ? this.finishMatchInTx("last_standing", now) : null;
    return { place: alive, results };
  }

  /**
   * Ends the match (call inside `transactionSync`): survivors take first place (all of them, if time ran out),
   * the results are stored, and everyone leaves the world. Returns the results.
   */
  private finishMatchInTx(endedBy: MatchResults["endedBy"], now: number): MatchResults {
    const match = this.getMatch()!;
    this.db.update(roster).set({ place: 1, eliminatedAt: now }).where(isNull(roster.place)).run();
    const rows = this.db.select().from(roster).all();
    const placements = rows
      .map((r) => ({ playerId: r.playerId, username: r.username, place: r.place ?? 1 }))
      .sort((a, b) => a.place - b.place || a.username.localeCompare(b.username));
    const winners = placements.filter((p) => p.place === 1);
    const results: MatchResults = {
      matchId: match.id,
      winnerId: winners.length === 1 ? winners[0].playerId : null,
      endedBy,
      placements,
    };
    this.db
      .update(matchState)
      .set({ status: "FINISHED", resultsJson: JSON.stringify(results) })
      .where(eq(matchState.id, match.id))
      .run();
    this.db.delete(players).run();
    this.state.clear();
    return results;
  }

  /**
   * Tells everyone what an elimination did (after the transaction committed): the loser is told their place and
   * disconnected, the others see them leave, and if the match is over everyone gets the results.
   */
  private announceElimination(
    loserId: string,
    elimination: { place: number; results: MatchResults | null } | undefined,
  ): void {
    if (!elimination) return;
    // The final duel's loser hears the whole result (like everyone else) rather than just their own place.
    if (elimination.results) {
      this.announceMatchOver(elimination.results);
      return;
    }
    const { total, alive } = this.rosterCounts();
    this.hub.sendToPlayers([loserId], { type: "ELIMINATED", place: elimination.place, playersTotal: total });
    this.hub.closePlayer(loserId, CLOSE_ELIMINATED, "Eliminated");
    this.hub.broadcast({ type: "PLAYER_LEFT", playerId: loserId });
    this.hub.broadcast({ type: "MATCH_UPDATE", playersAlive: alive });
  }

  private announceMatchOver(results: MatchResults): void {
    this.hub.broadcast({ type: "GAME_OVER", results });
    this.hub.closeAll(CLOSE_MATCH_OVER, "Match over");
    this.finalizeRetryAt = Date.now();
  }

  /** Ends the match when its time limit has passed and no duel is still being played. */
  private finishIfTimeUp(now: number): void {
    const match = this.getMatch();
    if (match?.status !== "ACTIVE" || now < match.endsAt) return;
    if (this.db.select().from(battles).get()) return;
    let results: MatchResults | undefined;
    this.ctx.storage.transactionSync(() => {
      results = this.finishMatchInTx("time_limit", now);
    });
    if (results) this.announceMatchOver(results);
  }

  /**
   * Once the match is over: records the result in D1 (what a player sees if they
   * come back later) and then wipes this room's storage. Anything that fails is retried, so a D1 outage delays
   * the wipe but never loses the result.
   */
  private async finalizeMatch(now: number): Promise<void> {
    const match = this.getMatch();
    if (match?.status !== "FINISHED") return;
    if (this.finalizeRetryAt !== null && now < this.finalizeRetryAt) return;
    this.finalizeRetryAt = null;
    try {
      await d1Run(this.env.DB, {
        sql: "UPDATE matches SET status = 'FINISHED', finished_at = ?, results_json = ? WHERE id = ?",
        params: [now, match.resultsJson, match.id],
      });
    } catch (err) {
      console.error(`Match ${match.id} is over but could not be finalized yet; retrying:`, err);
      this.finalizeRetryAt = Date.now() + FINALIZE_RETRY_MS;
      return;
    }
    this.wiped = true;
    this.hub.closeAll(CLOSE_MATCH_OVER, "Match over");
    await storageDeleteAlarm(this.ctx.storage);
    await storageDeleteAll(this.ctx.storage);
  }

  // ---------------------------------------------------------------------------------------------
  // Alarm
  // ---------------------------------------------------------------------------------------------

  /**
   * Arms (or clears) the alarm for the earliest of: the end of an active duel's current round, the match's time
   * limit (once no duel is running), a finished match's final D1 write, a standing player's post-battle
   * immunity expiry, or the next check for silent sockets while anyone is connected.
   */
  private async syncNextAlarm() {
    const battleRow = this.db
      .select({ nextEnd: min(battles.roundEndsAt) })
      .from(battles)
      .where(eq(battles.status, "ACTIVE"))
      .get();

    const match = this.getMatch();
    const finished = match?.status === "FINISHED";
    await this.alarms.schedule(
      earliestTime([
        // A duel's round is resolved once its grace for late choices has passed.
        battleRow?.nextEnd == null
          ? undefined
          : roundResolveAt(battleRow.nextEnd, duelConfigFromEnv(this.env.DUEL_ROUND_MS)),
        // A running match ends at its time limit, but not while a duel is still being played.
        match && !finished && battleRow?.nextEnd == null ? match.endsAt : undefined,
        // A finished match waits only for its result to reach D1 before it wipes itself.
        finished ? (this.finalizeRetryAt ?? Date.now()) : undefined,
        finished ? undefined : earliestCooldownExpiry(this.state.values(), Date.now()),
        // The next player due to forfeit for being away too long.
        finished
          ? undefined
          : nextForfeitDeadline(
              this.db.select().from(roster).all(),
              (id) => Boolean(this.state.get(id)?.battleId),
              this.forfeitTimes(),
            ),
        // While anyone is connected, look for sockets that have gone silent.
        finished || this.hub.openCount() === 0 ? undefined : Date.now() + LIVENESS_CHECK_MS,
      ]),
    );
  }

  /**
   * Durable Object alarm handler: drops sockets that stopped pinging, resolves the rounds of duels whose deadline has passed, prunes disconnected
   * players, ends the match at its time limit, starts any encounter that became possible, writes a finished
   * match's result, and schedules the next alarm.
   */
  async alarm() {
    this.alarms.reset();
    const now = Date.now();
    this.dropSilentSockets(now);
    const dueBattles = this.db
      .select()
      .from(battles)
      .where(
        and(
          eq(battles.status, "ACTIVE"),
          lte(battles.roundEndsAt, now - duelConfigFromEnv(this.env.DUEL_ROUND_MS).ACTION_GRACE_MS),
        ),
      )
      .all();

    await Promise.allSettled(dueBattles.map((b) => this.battleQueue.run(b.id, () => this.advanceDuelLocked(b.id))));

    this.forfeitAbsentPlayers(Date.now());
    this.finishIfTimeUp(Date.now());
    if (this.getMatch()?.status === "FINISHED") {
      await this.finalizeMatch(Date.now());
      if (this.wiped) return;
    } else {
      this.startDueEncounters(Date.now());
    }
    await this.syncNextAlarm();
  }
}
