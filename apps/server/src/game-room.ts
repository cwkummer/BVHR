/**
 * Match Durable Object (`GameRoom`): one instance is one match. The lobby creates it for a fixed roster
 * (`initMatch`); it runs real-time movement, zone encounters, duels, elimination and the reward outbox on the
 * Durable Object runtime (sockets, SQLite, alarms); and when the match is over and its result is safely in D1 it
 * wipes its own storage, so the room exists only for one game.
 * The logic that does not need the runtime lives in `./room/*` so it can be unit tested on its own:
 *   movement.ts, duels.ts, rate-limit.ts, snapshots.ts  - pure game rules
 *   encounters.ts                                       - who fights whom
 *   keyed-queue.ts                                      - per-battle serialization
 *   recovery.ts, reward-outbox.ts, duel-stats.ts        - SQLite / D1 persistence
 *   socket-hub.ts, alarm-schedule.ts                    - runtime wrappers
 *
 * Concurrency & durability guarantees:
 *  - `ctx.blockConcurrencyWhile(...)` runs DO SQLite migrations, recovers active players/battles,
 *    prunes orphaned rows, and arms the next alarm.
 *  - Movement runs on a 50ms on-demand loop while players hold non-zero WASD vectors and flushes
 *    dirty coordinates to DO SQLite at most once per second or when movement stops.
 *  - A duel is decided in full when it starts (`room/duels.ts`), stored with its round log, revealed to the
 *    two players on a timer and settled by the alarm at its end time; a per-battle queue makes sure it is
 *    settled exactly once.
 *  - Battle rewards are recorded in DO `pending_rewards` and idempotently credited to D1, retrying with
 *    exponential backoff via `alarm()` on failure (never dropped).
 */
import { DurableObject } from "cloudflare:workers";
import { drizzle, DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { and, count, eq, isNull, lte, min } from "drizzle-orm";
import migrations from "../drizzle-do/migrations/migrations";
import { players, battles, matchState, roster, type MatchStateRow, type PlayerRow } from "./db/do-schema";
import { parsePlayerIdHeader, type PlayerDuelStats, type PlayerIdentity } from "./player-identity";
import {
  CLOSE_ELIMINATED,
  CLOSE_MATCH_OVER,
  type BattleState,
  type ClientMessage,
  type DuelReveal,
  type MatchInfo,
  type MatchResults,
  type ServerMessage
} from "shared/protocol";
import type { Env } from "./index";
import { BATTLE_REWARD_GOLD, BATTLE_REWARD_XP, POST_BATTLE_IMMUNITY_MS } from "./combat";
import { cryptoRandom, type RandomSource } from "./duel/random";
import { pickEncounterPairs } from "./encounters";
import { AlarmScheduler, earliestCooldownExpiry, earliestTime } from "./room/alarm-schedule";
import { duelConfigFromEnv, playDuel, type Duelist } from "./room/duels";
import { loadDuelStats, loadPlayerRecord } from "./room/duel-stats";
import { KeyedSerialQueue } from "./room/keyed-queue";
import { createLivePlayer, type LivePlayer } from "./room/live-player";
import { advanceMovement, anyPlayerMoving, tickDeltaSeconds, toDirection } from "./room/movement";
import { tryConsumeMessageToken } from "./room/rate-limit";
import { recoverRoomState, resetParticipantsAfterBattle } from "./room/recovery";
import { RewardOutbox } from "./room/reward-outbox";
import { toBattleState, toPlayerSnapshot } from "./room/snapshots";
import { SocketHub } from "./room/socket-hub";

const ENCOUNTER_RETRY_MS = 2_000;
const MOVEMENT_TICK_MS = 50;
const POSITION_FLUSH_MS = 1_000;
/** How long to wait before retrying the final D1 write of a finished match. */
const FINALIZE_RETRY_MS = 5_000;

/** What the lobby tells a new room: its id, region, fixed roster and how long the match may last. */
export type MatchSpec = {
  matchId: string;
  region: string;
  players: { id: string; username: string }[];
  maxMinutes: number;
};

export class GameRoom extends DurableObject<Env> {
  db: DrizzleSqliteDODatabase;
  private state = new Map<string, LivePlayer>();
  private readonly hub: SocketHub;
  private readonly alarms: AlarmScheduler;
  private readonly outbox: RewardOutbox;
  private readonly battleQueue = new KeyedSerialQueue();
  private loop: ReturnType<typeof setTimeout> | null = null;
  private loopTickActive = false;
  private lastTickAt = 0;
  private lastPositionFlushAt = 0;
  // Earliest time a failed encounter start (D1 stats unavailable) may be retried; null when not backing off.
  private encounterRetryAt: number | null = null;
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
    this.outbox = new RewardOutbox(this.db, env.DB);
    // Respond automatically to lightweight "ping" frames without waking or running full message handlers.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    ctx.blockConcurrencyWhile(async () => {
      migrate(this.db, migrations);
      const now = Date.now();
      this.lastTickAt = now;
      this.lastPositionFlushAt = now;
      this.alarms.reset();
      this.state = recoverRoomState(this.db, ctx.storage, this.hub.openPlayerIds(), now);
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
          status: "ACTIVE"
        })
        .run();
      for (const p of spec.players) {
        this.db.insert(roster).values({ playerId: p.id, username: p.username }).run();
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
    if (!this.db.select().from(roster).where(eq(roster.playerId, playerId)).get()) {
      return Response.json({ error: "You are not in this match" }, { status: 403 });
    }
    const early = this.refusalFor(playerId);
    if (early) return early;

    // Read the player's username and combat stats from D1 (one query) before touching any room state: the
    // await lets other events interleave, so the capacity check and player creation below must run after
    // it, synchronously.
    let record: Awaited<ReturnType<typeof loadPlayerRecord>>;
    try {
      record = await loadPlayerRecord(this.env.DB, playerId);
    } catch (err) {
      console.error("Failed to load player from D1:", err);
      return Response.json({ error: "Player stats are temporarily unavailable" }, { status: 503 });
    }
    if (!record) {
      return Response.json({ error: "Player not found" }, { status: 404 });
    }
    const { identity: profile } = record;

    // Re-read the match after the await: it may have finished or the player may have been eliminated meanwhile.
    const gone = this.refusalFor(profile.id);
    if (gone) return gone;

    const [client, server] = Object.values(new WebSocketPair());
    this.hub.accept(server, profile.id);
    this.hub.closeSuperseded(profile.id, server);

    const { player, isNewJoin } = this.hydrateOrCreatePlayer(profile);
    this.sendInitialSync(server, profile.id, player, isNewJoin);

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
   * D1 stats when outside combat) or inserts and registers a brand-new player row.
   */
  private hydrateOrCreatePlayer(profile: PlayerIdentity): { player: LivePlayer; isNewJoin: boolean } {
    const existing = this.state.get(profile.id);

    if (existing) {
      // Reset stale movement vectors and dirty flag when a socket reconnects.
      existing.dx = 0;
      existing.dy = 0;
      existing.dirty = false;

      // Sync the username from D1 when reconnecting outside of an active battle.
      if (!existing.battleId) {
        existing.username = profile.username;
        this.db.update(players).set({ username: existing.username }).where(eq(players.id, existing.id)).run();
      }
      return { player: existing, isNewJoin: false };
    }

    const row: PlayerRow = {
      id: profile.id,
      username: profile.username,
      x: 120,
      y: 120,
      currentZoneId: null,
      battleId: null,
      battleCooldownUntil: 0
    };
    this.db.insert(players).values(row).run();
    const player = createLivePlayer(row, Date.now());
    this.state.set(profile.id, player);
    return { player, isNewJoin: true };
  }

  /**
   * Sends the initial `SYNC_STATE` snapshot (including the active duel and its full round log if the
   * player reconnects mid-duel, so their client can pick the playback up at the right round) to the newly
   * connected socket and broadcasts `PLAYER_JOINED` to other players on fresh joins.
   */
  private sendInitialSync(server: WebSocket, selfId: string, player: LivePlayer, isNewJoin: boolean): void {
    const rawBattle = player.battleId
      ? this.db.select().from(battles).where(eq(battles.id, player.battleId)).get() ?? null
      : null;

    const syncMsg: ServerMessage = {
      type: "SYNC_STATE",
      serverNow: Date.now(),
      selfId,
      players: Array.from(this.state.values(), toPlayerSnapshot),
      battle: rawBattle ? toBattleState(rawBattle) : null,
      match: this.matchInfo(this.getMatch()!)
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
    const p = this.state.get(playerId);
    if (!p) return;
    p.dx = 0;
    p.dy = 0;
    if (!p.battleId) {
      this.state.delete(playerId);
      this.db.delete(players).where(eq(players.id, playerId)).run();
      this.hub.broadcast({ type: "PLAYER_LEFT", playerId });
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
   * Processes incoming client WebSocket frames (`WASD` movement vectors; duels take no input),
   * enforcing per-player token-bucket rate limiting (allowing stop `{ dx: 0, dy: 0 }` inputs through).
   */
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    const playerId = SocketHub.playerIdOf(ws);
    if (!playerId) return;
    const p = this.state.get(playerId);
    if (!p) return;

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }

    const isStopInput = msg.type === "WASD" && Number(msg.dx) === 0 && Number(msg.dy) === 0;
    if (!tryConsumeMessageToken(p, Date.now(), isStopInput)) return;

    if (msg.type === "WASD" && !p.battleId && !p.encounterPending) {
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

    // Not awaited: reading stats from D1 must not delay this tick's position broadcast.
    void this.startDueEncounters(now);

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
   * Persists coordinates and `currentZoneId` for all players flagged `dirty` in a single DO transaction.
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
  // Encounters
  // ---------------------------------------------------------------------------------------------

  /**
   * Begins every currently due zone encounter (see `pickEncounterPairs`). Matched players are frozen and
   * flagged pending synchronously, then each battle starts once their combat stats have been read from
   * D1. Skipped while backing off after a failed stats read. Never rejects; failures are logged.
   */
  private async startDueEncounters(now: number): Promise<void> {
    if (this.encounterRetryAt !== null) {
      if (now < this.encounterRetryAt) return;
      this.encounterRetryAt = null;
    }
    const candidates = Array.from(this.state.values()).filter((p) => !p.encounterPending);
    const tasks = pickEncounterPairs(candidates, now).map(({ zoneId, first, second }) => {
      for (const p of [first, second]) {
        p.dx = 0;
        p.dy = 0;
        p.encounterPending = true;
      }
      return this.beginEncounter(first, second, zoneId);
    });
    const settled = await Promise.allSettled(tasks);
    for (const r of settled) {
      if (r.status === "rejected") console.error("Failed to begin encounter:", r.reason);
    }
  }

  /**
   * Reads both players' duel stats from D1, re-checks that the pair is still eligible after the await, then
   * plays the duel and starts it. D1 is the only source of stats, so if either player's stats cannot be read
   * (outage, missing user, invalid values) no duel starts: the players stay where they are and the match is
   * retried after `ENCOUNTER_RETRY_MS` via the alarm.
   */
  private async beginEncounter(first: LivePlayer, second: LivePlayer, zoneId: string): Promise<void> {
    try {
      let fresh: Map<string, PlayerDuelStats>;
      try {
        fresh = await loadDuelStats(this.env.DB, [first.id, second.id]);
      } catch (err) {
        console.error("Battle not started: could not read stats from D1:", err);
        await this.deferEncounterRetry([first, second]);
        return;
      }
      const firstStats = fresh.get(first.id);
      const secondStats = fresh.get(second.id);
      if (!firstStats || !secondStats) {
        console.error(`Battle not started: missing or invalid D1 stats for ${first.id} / ${second.id}`);
        await this.deferEncounterRetry([first, second]);
        return;
      }

      const now = Date.now();
      const stillEligible = [first, second].every(
        (p) =>
          this.state.get(p.id) === p &&
          !p.battleId &&
          p.currentZoneId === zoneId &&
          now >= p.battleCooldownUntil
      );
      if (!stillEligible) return;

      first.startFailureNotified = false;
      second.startFailureNotified = false;
      this.startBattle(
        { id: first.id, username: first.username, stats: firstStats },
        { id: second.id, username: second.username, stats: secondStats },
        zoneId
      );
      await this.syncNextAlarm();
    } finally {
      first.encounterPending = false;
      second.encounterPending = false;
    }
  }

  /**
   * Backs off encounter matching, tells the affected players (once per failure streak, not on every
   * retry) that the battle could not start, and arms the alarm so the start is retried automatically.
   */
  private async deferEncounterRetry(affected: LivePlayer[]): Promise<void> {
    this.encounterRetryAt = Date.now() + ENCOUNTER_RETRY_MS;
    const toNotify = affected.filter((p) => !p.startFailureNotified);
    if (toNotify.length > 0) {
      for (const p of toNotify) p.startFailureNotified = true;
      this.hub.sendToPlayers(
        toNotify.map((p) => p.id),
        { type: "BATTLE_START_FAILED", reason: "STATS_UNAVAILABLE", retryInMs: ENCOUNTER_RETRY_MS }
      );
    }
    await this.syncNextAlarm().catch((err) => console.error("Failed to arm encounter retry alarm:", err));
  }

  /**
   * Plays the duel in full, stores it as an active `battles` record, marks both participants as in it and
   * sends `BATTLE_STARTED` with the whole result. It is settled by the alarm at `endsAt`.
   */
  private startBattle(p1: Duelist, p2: Duelist, zoneId: string) {
    this.flushDirtyPositions();
    const now = Date.now();
    const played = playDuel(p1, p2, this.rng, now, duelConfigFromEnv(this.env.DUEL_ROUND_MS));
    const battle = {
      id: crypto.randomUUID(),
      zoneId,
      player1Id: p1.id,
      player2Id: p2.id,
      winnerId: played.winnerId,
      startedAt: played.startedAt,
      endsAt: played.endsAt,
      revealJson: JSON.stringify(played.reveal),
      status: "ACTIVE" as const
    };

    this.ctx.storage.transactionSync(() => {
      this.db.insert(battles).values(battle).run();
      for (const id of [p1.id, p2.id]) {
        const p = this.state.get(id);
        if (p) p.battleId = battle.id;
        this.db.update(players).set({ battleId: battle.id }).where(eq(players.id, id)).run();
      }
    });

    this.hub.sendToPlayers([p1.id, p2.id], {
      type: "BATTLE_STARTED",
      serverNow: now,
      battle: toBattleState(battle)
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Settling duels
  // ---------------------------------------------------------------------------------------------

  /**
   * Settles a duel whose last round has been shown, inside the battle queue so it happens exactly once:
   * removes the battle, frees both players with post-battle immunity and enqueues the winner's reward in one
   * transaction, then tells the two players and credits the reward in D1 (retried from the outbox on failure).
   */
  private async settleDuelLocked(battleId: string) {
    const battle = this.db.select().from(battles).where(eq(battles.id, battleId)).get();
    if (!battle || battle.status !== "ACTIVE" || battle.endsAt > Date.now()) return;

    const participantIds: [string, string] = [battle.player1Id, battle.player2Id];
    const present = participantIds
      .map((id) => this.state.get(id))
      .filter((p): p is LivePlayer => p !== undefined);
    const now = Date.now();

    if (present.length < 2) {
      // A participant vanished from the room (this should not happen while a duel is running). The one still
      // here wins by default, with no reward.
      this.ctx.storage.transactionSync(() => {
        this.db.delete(battles).where(eq(battles.id, battle.id)).run();
        resetParticipantsAfterBattle(this.db, present, now + POST_BATTLE_IMMUNITY_MS);
      });
      this.hub.sendToPlayers(participantIds, {
        type: "BATTLE_ENDED",
        winnerId: present[0]?.id ?? battle.winnerId,
        participantIds,
        log: "Opponent was unavailable; battle ended.",
        reward: null
      });
      this.pruneDisconnectedPlayers(participantIds);
      return;
    }

    const reveal = JSON.parse(battle.revealJson) as DuelReveal;
    const winner = reveal.fighters.find((f) => f.id === battle.winnerId);
    const loser = reveal.fighters.find((f) => f.id !== battle.winnerId);
    const reward = {
      id: crypto.randomUUID(),
      userId: battle.winnerId,
      xp: BATTLE_REWARD_XP,
      gold: BATTLE_REWARD_GOLD
    };

    // Atomically remove the battle, free the winner with their immunity, enqueue the reward, and eliminate the
    // loser (which ends the match if one player is left).
    const loserId = battle.player1Id === battle.winnerId ? battle.player2Id : battle.player1Id;
    const outcome: { elimination?: { place: number; results: MatchResults | null } } = {};
    this.ctx.storage.transactionSync(() => {
      this.db.delete(battles).where(eq(battles.id, battle.id)).run();
      resetParticipantsAfterBattle(this.db, present, now + POST_BATTLE_IMMUNITY_MS);
      this.outbox.enqueue(reward, now);
      outcome.elimination = this.eliminateInTx(loserId, now);
    });

    // Tell players the duel is over before touching D1 so a slow D1 call never delays the result.
    try {
      await this.syncNextAlarm();
    } finally {
      this.hub.sendToPlayers(participantIds, {
        type: "BATTLE_ENDED",
        winnerId: battle.winnerId,
        participantIds,
        log: `${winner?.username ?? "The winner"} defeated ${loser?.username ?? "their opponent"} in ${reveal.rounds.length} rounds!`,
        reward: { xp: reward.xp, gold: reward.gold }
      });
      this.announceElimination(loserId, outcome.elimination);
      this.pruneDisconnectedPlayers(participantIds);
    }

    try {
      await this.outbox.apply(reward);
    } catch (err) {
      console.error("Failed to award D1 battle rewards; retained in outbox for retry:", err);
    }
    await this.syncNextAlarm().catch((err) => console.error("Failed to resync alarm:", err));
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
      placements
    };
    this.db.update(matchState).set({ status: "FINISHED", resultsJson: JSON.stringify(results) }).where(eq(matchState.id, match.id)).run();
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
    elimination: { place: number; results: MatchResults | null } | undefined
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
    if (!match || match.status !== "ACTIVE" || now < match.endsAt) return;
    if (this.db.select().from(battles).get()) return;
    let results: MatchResults | undefined;
    this.ctx.storage.transactionSync(() => {
      results = this.finishMatchInTx("time_limit", now);
    });
    if (results) this.announceMatchOver(results);
  }

  /**
   * Once the match is over: credits any reward still queued, records the result in D1 (what a player sees if they
   * come back later) and then wipes this room's storage. Anything that fails is retried, so a D1 outage delays
   * the wipe but never loses a reward or the result.
   */
  private async finalizeMatch(now: number): Promise<void> {
    const match = this.getMatch();
    if (!match || match.status !== "FINISHED") return;
    if (this.finalizeRetryAt !== null && now < this.finalizeRetryAt) return;
    this.finalizeRetryAt = null;
    try {
      await this.outbox.flushDue(Date.now(), true);
      if (this.outbox.nextRetryAt() !== undefined) throw new Error("rewards still waiting for D1");
      await this.env.DB.prepare(
        "UPDATE matches SET status = 'FINISHED', finished_at = ?, results_json = ? WHERE id = ?"
      )
        .bind(now, match.resultsJson, match.id)
        .run();
    } catch (err) {
      console.error(`Match ${match.id} is over but could not be finalized yet; retrying:`, err);
      this.finalizeRetryAt = Date.now() + FINALIZE_RETRY_MS;
      return;
    }
    this.wiped = true;
    this.hub.closeAll(CLOSE_MATCH_OVER, "Match over");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---------------------------------------------------------------------------------------------
  // Alarm
  // ---------------------------------------------------------------------------------------------

  /**
   * Arms (or clears) the alarm for the earliest of: an active duel's end time, a due reward retry, a
   * standing player's post-battle immunity expiry, or a pending encounter retry.
   */
  private async syncNextAlarm() {
    const battleRow = this.db
      .select({ nextEnd: min(battles.endsAt) })
      .from(battles)
      .where(eq(battles.status, "ACTIVE"))
      .get();

    const match = this.getMatch();
    const finished = match?.status === "FINISHED";
    await this.alarms.schedule(
      earliestTime([
        battleRow?.nextEnd,
        // A running match ends at its time limit, but not while a duel is still being played.
        match && !finished && battleRow?.nextEnd == null ? match.endsAt : undefined,
        // A finished match waits only for its rewards and result to reach D1 before it wipes itself.
        finished ? (this.finalizeRetryAt ?? Date.now()) : this.outbox.nextRetryAt(),
        finished ? undefined : earliestCooldownExpiry(this.state.values(), Date.now()),
        this.encounterRetryAt
      ])
    );
  }

  /**
   * Durable Object alarm handler: settles duels whose last round has been shown, retries due rewards,
   * prunes disconnected players, starts any encounter that became possible, and schedules the next alarm.
   */
  async alarm() {
    this.alarms.reset();
    const now = Date.now();
    const finishedBattles = this.db
      .select()
      .from(battles)
      .where(and(eq(battles.status, "ACTIVE"), lte(battles.endsAt, now)))
      .all();

    const participantIds = new Set<string>();
    await Promise.allSettled(
      finishedBattles.map(async (b) => {
        participantIds.add(b.player1Id);
        participantIds.add(b.player2Id);
        await this.battleQueue.run(b.id, () => this.settleDuelLocked(b.id));
      })
    );

    await this.outbox.flushDue(Date.now());
    this.pruneDisconnectedPlayers(Array.from(participantIds));
    this.finishIfTimeUp(Date.now());
    if (this.getMatch()?.status === "FINISHED") {
      await this.finalizeMatch(Date.now());
      if (this.wiped) return;
    } else {
      await this.startDueEncounters(Date.now());
    }
    await this.syncNextAlarm();
  }
}
