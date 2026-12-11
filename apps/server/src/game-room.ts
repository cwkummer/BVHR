/**
 * Match Durable Object (`GameRoom`): one instance is one match. The lobby creates it for a fixed roster
 * (`initMatch`); it runs trips between buildings, the duels that start when players meet, and elimination on the
 * Durable Object runtime (sockets, SQLite, alarms); and when the match is over and its result is safely in D1 it
 * wipes its own storage, so the room exists only for one game.
 * The logic that does not need the runtime lives in `./room/*` so it can be unit tested on its own:
 *   duels.ts, rate-limit.ts, snapshots.ts               - pure game rules
 *   pairing.ts, travel.ts                               - who fights whom, where players start and flee to
 *   keyed-queue.ts                                      - per-battle serialization
 *   recovery.ts                                         - SQLite persistence
 *   socket-hub.ts, alarm-schedule.ts                    - runtime wrappers
 *
 * Concurrency & durability guarantees:
 *  - `ctx.blockConcurrencyWhile(...)` runs DO SQLite migrations, repairs dangling duel references and arms the next
 *    alarm.
 *  - Players live inside buildings and travel between them. A trip is two timestamps on the roster row; the alarm
 *    completes it at its arrival time. Nothing ticks while players stand still, so the room writes only when
 *    something happens (a trip starts or ends, a duel round resolves).
 *  - In each building the players who are not in a duel pair up in order of arrival (`room/pairing.ts`), the moment
 *    someone arrives or a duel ends. A player who is not connected can still be fought: their rounds are played
 *    with the default Attack. Hit points carry from duel to duel.
 *  - A duel runs in rounds of `ROUND_MS`. Each player chooses Attack or Flee (`DUEL_ACTION`; no choice means
 *    Attack); the alarm resolves the round at its deadline, stores it in the round log and starts the next one,
 *    until someone is defeated or flees (a survivor who fled then takes a one-step trip to a neighbouring building).
 *    A per-battle queue makes sure each round is resolved exactly once.
 *  - There are no rewards. The only thing written to D1 is the finished match's result, retried until it succeeds.
 */
import { DurableObject } from "cloudflare:workers";
import { count, eq, isNull } from "drizzle-orm";
import { type DrizzleSqliteDODatabase, drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { type BuildingMap, buildingMapFor, FLEE_STEPS, isBuildingId, stepsBetween } from "shared/building-map";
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
  type SelfState,
  type ServerMessage,
  type Trip,
} from "shared/protocol";
import migrations from "../drizzle-do/migrations/migrations";
import { d1Run, storageDeleteAlarm, storageDeleteAll } from "./cf-async";
import { battles, type MatchStateRow, matchState, type RosterRow, roster } from "./db/do-schema";
import { cryptoRandom, type RandomSource } from "./duel/random";
import type { Env } from "./index";
import { matchConfigFromEnv } from "./match-config";
import { logD1, RoomStats, statsEnabled } from "./match-stats";
import { parsePlayerIdHeader } from "./player-identity";
import { AlarmScheduler, earliestTime } from "./room/alarm-schedule";
import {
  createDuelFighters,
  type Duelist,
  duelConfigFromEnv,
  isActionOnTime,
  maxHpHalfFor,
  resolveDuelRound,
  roundResolveAt,
} from "./room/duels";
import { dueForfeits, type ForfeitTimes, nextForfeitDeadline } from "./room/forfeit";
import { KeyedSerialQueue } from "./room/keyed-queue";
import { isSilent } from "./room/liveness";
import { type Occupant, pairWaitingPlayers } from "./room/pairing";
import {
  absentPlayers,
  battleById,
  battleForAction,
  completeArrival,
  connect,
  deleteBattle,
  dueArrivals,
  dueBattleIds,
  eliminate,
  insertBattle,
  insideAnyBuilding,
  insideBuildings,
  leaveDuel,
  markAbsent,
  nextArrival,
  nextRound,
  nextRoundEnd,
  playerRow,
  setAction,
  setBattle,
  startTrip,
  travellers,
} from "./room/queries";
import { MAX_MESSAGE_CHARS, MAX_MSGS_PER_SEC, type TokenBucket, tryConsumeMessageToken } from "./room/rate-limit";
import { recoverRoomState } from "./room/recovery";
import { RosterCache } from "./room/roster-cache";
import { toBattleState, toSelfState, toTrip } from "./room/snapshots";
import { SocketHub } from "./room/socket-hub";
import { fleeDestinations, startingBuildings } from "./room/travel";

/** How long to wait before retrying the final D1 write of a finished match. */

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
  // The room's SQL, for the statements written out by hand (see `room/queries.ts`); counted like `db` when the stats are on.
  private readonly sql: SqlStorage;
  private readonly rosterCache = new RosterCache();
  private readonly hub: SocketHub;
  private readonly alarms: AlarmScheduler;
  private readonly battleQueue = new KeyedSerialQueue();
  // Per-player message rate limit (in memory only).
  private readonly buckets = new Map<string, TokenBucket>();
  // The map of this match; its size is fixed by the roster, so it is worked out once.
  private cachedMap: BuildingMap | null = null;
  // Earliest time the final D1 write of a finished match may be retried; null when not backing off.
  private finalizeRetryAt: number | null = null;
  // Set once the room has wiped its storage after the match; it then refuses everything.
  private wiped = false;
  // Trips that have started but are not yet announced, and the timer that announces them.
  private tripBatch: Trip[] = [];
  private tripTimer: ReturnType<typeof setTimeout> | null = null;
  // What this room has done, logged as the match ends when `MATCH_STATS=1` (see `match-stats.ts`).
  private readonly stats = new RoomStats();
  // The roster's size and how many are still alive (see `rosterCounts`); null until counted, and again after an elimination.
  private cachedMatch: MatchStateRow | null = null;
  private cachedTotal: number | null = null;
  private cachedAlive: number | null = null;
  // The buildings where a duel may now start because someone arrived or a duel ended there; and whether to look in every
  // building (once after the room starts, since it may have been stopped between an event and its duels).
  private readonly dirtyBuildings = new Set<number>();
  private checkAllBuildings = true;
  // Whether a player who is alive may be away from the match. The forfeit and alarm code look for them, and when nobody can
  // be away (everyone has connected and stayed) that question is not asked. It is true after a restart, when
  // players are marked away, and while the last look found someone.
  private mayHaveAbsent = true;
  private lastLivenessCheck = 0;
  // Where duel dice, initiative, starting buildings and flee destinations come from. Real randomness; only a test would replace it.
  private readonly rng: RandomSource = cryptoRandom;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = statsEnabled(env) ? this.stats.wrap(ctx.storage) : ctx.storage;
    this.db = drizzle(storage, { logger: false });
    this.sql = storage.sql;
    this.hub = new SocketHub(ctx);
    this.alarms = new AlarmScheduler(ctx.storage, matchConfigFromEnv(env).alarmTickMs);
    // Respond automatically to lightweight "ping" frames without waking or running full message handlers.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      const now = Date.now();
      this.alarms.reset();
      recoverRoomState(this.db, ctx.storage);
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
   * Called by the lobby (over RPC) to turn this room into a match with a fixed roster. Every player starts in a
   * building of their own, picked at random. Repeating the call for a match that already exists changes nothing,
   * so the lobby can safely retry.
   */
  async initMatch(spec: MatchSpec): Promise<void> {
    if (this.getMatch()) return;
    const now = Date.now();
    const map = buildingMapFor(spec.players.length, matchConfigFromEnv(this.env).buildingsPerPlayer);
    this.cachedMap = map;
    const starts = startingBuildings(map, spec.players.length, this.rng, matchConfigFromEnv(this.env).orderedStart);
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
      spec.players.forEach((p, i) => {
        const stats = {
          attack: p.attack,
          defense: p.defense,
          stamina: p.stamina,
          weaponBonus: p.weaponBonus,
          armorBonus: p.armorBonus,
        };
        this.db
          .insert(roster)
          .values({
            playerId: p.id,
            username: p.username,
            ...stats,
            buildingId: starts[i],
            arrivedAt: now,
            hpHalf: maxHpHalfFor(stats),
            // Nobody has connected yet: the forfeit clock for a no-show starts with the match.
            absentSince: now,
          })
          .run();
      });
    });
    this.mayHaveAbsent = true; // every player starts away, until they connect
    this.rosterCache.clear();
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
    const entry = this.rosterRow(playerId);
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
    const entry = this.rosterRow(playerId);
    if (!entry) return Response.json({ error: "You are not in this match" }, { status: 403 });
    const gone = this.refusalFor(playerId);
    if (gone) return gone;

    const [client, server] = Object.values(new WebSocketPair());
    this.hub.accept(server, playerId);
    this.hub.closeSuperseded(playerId, server);
    connect(this.sql, this.rosterCache, playerId);
    this.buckets.delete(playerId);

    this.sendInitialSync(server, entry);
    // Start the periodic check for silent sockets now that someone is connected.
    await this.syncNextAlarm();

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------------------------------------
  // The match
  // ---------------------------------------------------------------------------------------------

  /**
   * The match's row, kept in memory once it exists: it changes only when the match finishes (see
   * `finishMatchInTx`), and it is read for nearly every message and alarm.
   */
  private getMatch(): MatchStateRow | undefined {
    if (this.cachedMatch) return this.cachedMatch;
    const row = this.db.select().from(matchState).get();
    if (row) this.cachedMatch = row;
    return row;
  }

  private rosterRow(playerId: string): RosterRow | undefined {
    return playerRow(this.sql, this.rosterCache, playerId);
  }

  private rosterCounts(): { alive: number; total: number } {
    // The roster is fixed and only an elimination changes who is alive, so both numbers are kept until one does.
    this.cachedTotal ??= this.db.select({ n: count() }).from(roster).get()?.n ?? 0;
    this.cachedAlive ??= this.db.select({ n: count() }).from(roster).where(isNull(roster.place)).get()?.n ?? 0;
    return { alive: this.cachedAlive, total: this.cachedTotal };
  }

  /** The match's map: four buildings per rostered player. */
  private map(): BuildingMap {
    this.cachedMap ??= buildingMapFor(this.rosterCounts().total, matchConfigFromEnv(this.env).buildingsPerPlayer);
    return this.cachedMap;
  }

  private matchInfo(match: MatchStateRow): MatchInfo {
    const { alive, total } = this.rosterCounts();
    return { playersAlive: alive, playersTotal: total, endsAt: match.endsAt, buildingCount: this.map().count };
  }

  /** What a player is told about themselves. */
  private selfState(entry: RosterRow): SelfState {
    return toSelfState(entry, maxHpHalfFor(entry));
  }

  /** Tells a player about themselves, from `row` when the caller has just written it, else from the database. */
  private sendSelf(playerId: string, row?: RosterRow): void {
    const entry = row ?? this.rosterRow(playerId);
    if (entry && entry.place === null)
      this.hub.sendToPlayers([playerId], { type: "SELF_UPDATE", self: this.selfState(entry) });
  }

  /**
   * For a player who may not play any more (the match is over, or they were eliminated) returns a WebSocket
   * that delivers that news and closes at once, so the client can show the right screen; null for a player
   * who is still in the game.
   */
  private refusalFor(playerId: string): Response | null {
    const match = this.getMatch();
    if (!match) return null;
    const entry = this.rosterRow(playerId);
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

  /** Everyone who is travelling right now: the only thing about other players that is public. */
  private currentTrips(): Trip[] {
    const rows = travellers(this.sql);
    return rows.map(toTrip).filter((t): t is Trip => t !== null);
  }

  /**
   * Sends the initial `SYNC_STATE` to the newly connected socket: the player's own building and hit points, the
   * trips in progress (public), and the active duel with its full round log if they reconnect mid-duel, so their
   * client can pick it up at the right round. Players standing in buildings are not listed.
   */
  private sendInitialSync(server: WebSocket, entry: RosterRow): void {
    const rawBattle = entry.battleId ? (battleById(this.sql, entry.battleId) ?? null) : null;

    const syncMsg: ServerMessage = {
      type: "SYNC_STATE",
      serverNow: Date.now(),
      selfId: entry.playerId,
      self: this.selfState(entry),
      trips: this.currentTrips(),
      battle: rawBattle ? toBattleState(rawBattle, entry.playerId) : null,
      match: this.matchInfo(this.getMatch()!),
    };
    server.send(JSON.stringify(syncMsg));
  }

  /** Starts the forfeit clock for a player with no connection (keeps the earlier time if it is already running). */
  private markAbsent(playerId: string, now: number): void {
    this.mayHaveAbsent = true;
    markAbsent(this.sql, this.rosterCache, playerId, now);
  }

  /** Alive players who are away from the match; no question is asked while none can be. */
  private absentPlayers(): RosterRow[] {
    if (!this.mayHaveAbsent) return [];
    const rows = absentPlayers(this.sql);
    this.mayHaveAbsent = rows.length > 0;
    return rows;
  }

  private forfeitTimes(): ForfeitTimes {
    const config = matchConfigFromEnv(this.env);
    return { noShowMs: config.noShowSeconds * 1000, absentMs: config.absentSeconds * 1000 };
  }

  /** The ids of players in a duel right now. */
  private duelistIds(rows: RosterRow[]): Set<string> {
    return new Set(rows.filter((r) => r.battleId !== null).map((r) => r.playerId));
  }

  /**
   * Eliminates players who have been away too long (see `room/forfeit.ts`), longest-away first, exactly as if
   * they had lost a duel: they place last among those alive, and the match ends when one player is left.
   */
  private forfeitAbsentPlayers(now: number): void {
    const times = this.forfeitTimes();
    const rows = this.absentPlayers();
    const inDuel = this.duelistIds(rows);
    const due = dueForfeits(rows, (id) => inDuel.has(id), now, times);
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
   * frame) and starts that player's forfeit clock, exactly as if the socket had closed. The player stays on the
   * map: they can still be fought.
   */
  private dropSilentSockets(now: number): void {
    for (const { ws, playerId, heardAt } of this.hub.openSockets()) {
      if (!isSilent(heardAt, now, matchConfigFromEnv(this.env).socketSilenceMs)) continue;
      try {
        ws.close(1001, "No ping");
      } catch {
        // Already closing.
      }
      if (!this.hub.hasOpenSocket(playerId, ws)) this.markAbsent(playerId, now);
    }
  }

  /**
   * Handles WebSocket close frames: closes the socket with a valid code and, if the player has no other open
   * socket, starts their forfeit clock. They stay on the map.
   */
  async webSocketClose(ws: WebSocket, code: number) {
    this.hub.invalidate(); // this socket is gone: the next broadcast looks the sockets up again
    const playerId = SocketHub.playerIdOf(ws);
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    try {
      ws.close(safeCode, "Closed");
    } catch {
      // Ignore already-closed sockets.
    }

    // After the match is over the room has wiped its tables (the close frames of the sockets it closed arrive
    // later): there is nobody left to mark absent and nothing to schedule.
    if (this.wiped) return;
    if (playerId && !this.hub.hasOpenSocket(playerId, ws)) {
      this.markAbsent(playerId, Date.now());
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

  /** The player's message-rate bucket (a full one the first time). */
  private bucketFor(playerId: string, now: number): TokenBucket {
    let bucket = this.buckets.get(playerId);
    if (!bucket) {
      bucket = { msgTokens: MAX_MSGS_PER_SEC, lastTokenRefill: now };
      this.buckets.set(playerId, bucket);
    }
    return bucket;
  }

  /**
   * Processes incoming client WebSocket frames (`TRAVEL` requests and `DUEL_ACTION` round choices), enforcing
   * per-player token-bucket rate limiting.
   */
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    const playerId = SocketHub.playerIdOf(ws);
    if (!playerId) return;
    if (raw.length > MAX_MESSAGE_CHARS) return;
    this.stats.wsReceived++;
    const entry = this.rosterRow(playerId);
    if (!entry || entry.place !== null) return;

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }
    // Valid JSON can still be `null`, a number or a string: only an object is a message.
    if (typeof msg !== "object" || msg === null) return;

    const now = Date.now();
    if (!tryConsumeMessageToken(this.bucketFor(playerId, now), now)) return;

    if (msg.type === "DUEL_ACTION") {
      this.recordDuelAction(entry, msg);
    } else if (msg.type === "TRAVEL") {
      await this.requestTravel(entry, msg.to, now);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Trips
  // ---------------------------------------------------------------------------------------------

  /**
   * A player asks to go to building `to`. It is allowed only from a building (not during a duel or another trip),
   * to a different building that exists, while the match is running. Everyone is told that a trip started.
   */
  private async requestTravel(entry: RosterRow, to: unknown, now: number): Promise<void> {
    if (this.getMatch()?.status !== "ACTIVE") return;
    if (entry.battleId !== null || entry.travelTo !== null) return;
    const map = this.map();
    if (!isBuildingId(map, to) || to === entry.buildingId) return;
    const stepMs = matchConfigFromEnv(this.env).travelStepMs;
    const trip = this.startTripInTx(entry, to, stepsBetween(map, entry.buildingId, to) * stepMs, now);
    this.announceTrip(trip);
    this.sendSelf(entry.playerId, {
      ...entry,
      travelTo: trip.to,
      departedAt: trip.departedAt,
      arrivesAt: trip.arrivesAt,
    });
    // A new trip adds one deadline, its arrival. While an alarm is already set for a time still to come, the alarm
    // only needs to be no later than that; the full recomputation happens when the alarm goes off.
    if (this.alarms.hasFutureAlarm()) await this.alarms.schedule(trip.arrivesAt);
    else await this.syncNextAlarm();
  }

  /**
   * Tells everyone about a trip that has started. The trips of one second go out together, in one message to each
   * player, because sending to every socket is the room's biggest cost and a busy room starts many trips a second.
   * The batch lives in memory: if the room restarts within that second, its trips are not announced (the players'
   * own `SELF_UPDATE`s are not delayed, and a reconnecting player gets the trips in progress from `SYNC_STATE`).
   */
  private announceTrip(trip: Trip): void {
    const delayMs = matchConfigFromEnv(this.env).tripAnnounceMs;
    if (delayMs === 0) {
      this.hub.broadcast({ type: "TRIPS_STARTED", trips: [trip] });
      return;
    }
    this.tripBatch.push(trip);
    this.tripTimer ??= setTimeout(() => this.flushTrips(), delayMs);
  }

  /** Sends the trips announced since the last time, as one message. */
  private flushTrips(): void {
    this.tripTimer = null;
    const trips = this.tripBatch;
    this.tripBatch = [];
    if (this.wiped || trips.length === 0) return;
    this.hub.broadcast({ type: "TRIPS_STARTED", trips });
  }

  /** Writes the start of a trip (call inside `transactionSync` when it must commit with other writes). */
  private startTripInTx(entry: RosterRow, to: number, durationMs: number, now: number): Trip {
    this.stats.trips++;
    const arrivesAt = now + durationMs;
    startTrip(this.sql, this.rosterCache, entry.playerId, to, now, arrivesAt);
    return {
      playerId: entry.playerId,
      username: entry.username,
      from: entry.buildingId,
      to,
      departedAt: now,
      arrivesAt,
    };
  }

  /**
   * Completes every trip that has reached its destination, in order of arrival: the traveller is now inside the
   * building (and queued there by arrival time), and any duel that arrival makes possible starts at once.
   */
  private completeArrivals(now: number): void {
    const due = dueArrivals(this.sql, now);
    for (const p of due) {
      completeArrival(this.sql, this.rosterCache, p.playerId, p.travelTo!, p.arrivesAt);
      this.sendSelf(p.playerId, { ...p, buildingId: p.travelTo!, travelTo: null, arrivedAt: p.arrivesAt });
      this.dirtyBuildings.add(p.travelTo!);
      this.startDueDuels(now);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Duels
  // ---------------------------------------------------------------------------------------------

  /**
   * Starts every duel that is now possible: in each building the players who are not in a duel pair up in order of
   * arrival (see `room/pairing.ts`). A player who is not connected can be fought too.
   */
  private startDueDuels(now: number): void {
    if (!this.checkAllBuildings && this.dirtyBuildings.size === 0) return;
    // No new duel once the time limit has passed: each one would hold the match open past its limit (it only ends
    // when no duel is running), and could knock players out after time is up.
    const match = this.getMatch();
    if (match?.status !== "ACTIVE" || now >= match.endsAt) return;
    // Only buildings where something has happened since the last look can hold a new duel.
    let inside: RosterRow[];
    if (this.checkAllBuildings) {
      this.checkAllBuildings = false;
      this.dirtyBuildings.clear();
      inside = insideAnyBuilding(this.sql, this.rosterCache);
    } else if (this.dirtyBuildings.size > 0) {
      const buildingIds = [...this.dirtyBuildings];
      this.dirtyBuildings.clear();
      inside = insideBuildings(this.sql, this.rosterCache, buildingIds);
    } else {
      return;
    }
    const occupants: Occupant[] = inside.map((r) => ({
      id: r.playerId,
      buildingId: r.buildingId,
      arrivedAt: r.arrivedAt,
      departedAt: r.departedAt,
      inDuel: r.battleId !== null,
    }));
    for (const { buildingId, first, second } of pairWaitingPlayers(occupants)) {
      const a = this.duelist(first.id);
      const b = this.duelist(second.id);
      if (a && b) this.startBattle(a, b, buildingId, now);
    }
  }

  /** A player as a duelist: their username, the stats they chose for this game and the hit points they have left. */
  private duelist(playerId: string): Duelist | null {
    const entry = this.rosterRow(playerId);
    return entry ? { id: entry.playerId, username: entry.username, stats: entry, hpHalf: entry.hpHalf } : null;
  }

  /** The duel settings: the defaults, or what `DUEL_ROUND_MS` and `DUEL_ACTION_GRACE_MS` say. */
  private duelConfig() {
    return duelConfigFromEnv(this.env.DUEL_ROUND_MS, this.env.DUEL_ACTION_GRACE_MS);
  }

  /**
   * Stores a new duel (round 1 starts now) and marks both participants as in it, then sends each of them
   * `BATTLE_STARTED`. The alarm resolves each round at its deadline.
   */
  private startBattle(p1: Duelist, p2: Duelist, buildingId: number, now: number) {
    this.stats.duels++;
    const config = this.duelConfig();
    const fighters = createDuelFighters(p1, p2, config);
    const battle = {
      id: crypto.randomUUID(),
      buildingId,
      player1Id: p1.id,
      player2Id: p2.id,
      fightersJson: JSON.stringify(fighters),
      roundsJson: "[]",
      round: 1,
      roundStartedAt: now,
      roundEndsAt: now + config.ROUND_MS,
      hp1Half: p1.hpHalf,
      hp2Half: p2.hpHalf,
      action1: null,
      action2: null,
      status: "ACTIVE" as const,
    };

    this.ctx.storage.transactionSync(() => {
      insertBattle(this.sql, battle);
      for (const id of [p1.id, p2.id]) setBattle(this.sql, this.rosterCache, id, battle.id);
    });

    for (const id of [p1.id, p2.id]) {
      this.hub.sendToPlayers([id], { type: "BATTLE_STARTED", serverNow: now, battle: toBattleState(battle, id) });
    }
  }

  /**
   * Records a player's choice for the current round of their duel. Choices for another duel or a round that has
   * already ended are ignored; within a round the last choice counts.
   */
  private recordDuelAction(p: RosterRow, msg: Extract<ClientMessage, { type: "DUEL_ACTION" }>): void {
    if (!p.battleId || msg.battleId !== p.battleId) return;
    if (msg.action !== "ATTACK" && msg.action !== "FLEE") return;
    const battle = battleForAction(this.sql, p.battleId);
    if (battle?.status !== "ACTIVE") return;
    // A choice made just before the timer ran out may arrive a moment after it: it still counts (see `ACTION_GRACE_MS`).
    const config = this.duelConfig();
    if (msg.round !== battle.round || !isActionOnTime(Date.now(), battle.roundEndsAt, config)) return;
    setAction(this.sql, battle.id, battle.player1Id === p.playerId, msg.action);
  }

  /**
   * Resolves the current round of a duel whose deadline has passed, inside the battle queue so it happens exactly
   * once. A player who chose nothing attacks (including one who is not connected). If someone is defeated or
   * flees the duel ends; otherwise the next round starts at once.
   */
  private async advanceDuelLocked(battleId: string) {
    const battle = battleById(this.sql, battleId);
    const now = Date.now();
    const config = this.duelConfig();
    const resolveAt = battle ? roundResolveAt(battle.roundEndsAt, config) : 0;
    if (battle?.status !== "ACTIVE" || resolveAt > now) return;

    const participantIds: [string, string] = [battle.player1Id, battle.player2Id];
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
    this.stats.rounds++;
    const hpHalf = { [fighters[0].id]: resolved.hpHalf[0], [fighters[1].id]: resolved.hpHalf[1] };

    if (!resolved.over) {
      // The next round starts as this one is resolved, or now if the alarm was late, and gets its full length.
      const startedAt = Math.max(resolveAt, now);
      const next = { round: battle.round + 1, startedAt, endsAt: startedAt + config.ROUND_MS };
      nextRound(this.sql, battle.id, {
        roundsJson: JSON.stringify(rounds),
        round: next.round,
        startedAt: next.startedAt,
        endsAt: next.endsAt,
        hp1Half: resolved.hpHalf[0],
        hp2Half: resolved.hpHalf[1],
      });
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

    // The duel is over: remove it, write each fighter's remaining hit points, send a fighter who fled to a
    // neighbouring building and, if someone was defeated, eliminate them (which ends the match if one player is
    // left), all in one transaction.
    const outcomeKind: BattleOutcome = resolved.defeatedId ? "defeat" : "fled";
    this.dirtyBuildings.add(battle.buildingId); // whoever is still waiting there may fight now
    const outcome: { elimination?: { place: number; results: MatchResults | null }; trips: Trip[] } = { trips: [] };
    this.ctx.storage.transactionSync(() => {
      deleteBattle(this.sql, battle.id);
      participantIds.forEach((id, i) => {
        leaveDuel(this.sql, this.rosterCache, id, resolved.hpHalf[i]);
      });
      if (resolved.defeatedId) outcome.elimination = this.eliminateInTx(resolved.defeatedId, now);
      const map = this.map();
      const destinations = fleeDestinations(map, battle.buildingId, resolved.fledIds.length, this.rng);
      const stepMs = matchConfigFromEnv(this.env).travelStepMs;
      resolved.fledIds.forEach((id, i) => {
        const entry = this.rosterRow(id);
        if (entry?.place === null) {
          outcome.trips.push(this.startTripInTx(entry, destinations[i], FLEE_STEPS * stepMs, now));
        }
      });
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
    for (const trip of outcome.trips) this.announceTrip(trip);
    for (const id of participantIds) this.sendSelf(id);
    if (resolved.defeatedId) {
      this.hub.broadcast({ type: "PLAYER_KILLED", winnerName: winnerName!, loserName: name(resolved.defeatedId) });
      this.announceElimination(resolved.defeatedId, outcome.elimination);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Elimination and the end of the match
  // ---------------------------------------------------------------------------------------------

  /**
   * Eliminates `loserId` (call inside `transactionSync`): they place as many players as were alive, and if only one
   * player is left the match finishes with that player as the winner. Returns the place and the results when the
   * match finished, or undefined if the player was already out.
   */
  private eliminateInTx(loserId: string, now: number): { place: number; results: MatchResults | null } | undefined {
    const entry = this.rosterRow(loserId);
    if (!entry || entry.place !== null) return undefined;
    const { alive } = this.rosterCounts();
    eliminate(this.sql, this.rosterCache, loserId, alive, now);
    this.cachedAlive = null;
    const results = alive - 1 <= 1 ? this.finishMatchInTx("last_standing", now) : null;
    return { place: alive, results };
  }

  /**
   * Ends the match (call inside `transactionSync`): survivors take first place (all of them, if time ran out) and
   * the results are stored. Returns the results.
   */
  private finishMatchInTx(endedBy: MatchResults["endedBy"], now: number): MatchResults {
    const match = this.getMatch()!;
    this.db.update(roster).set({ place: 1, eliminatedAt: now, travelTo: null }).where(isNull(roster.place)).run();
    this.rosterCache.clear();
    this.cachedAlive = null;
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
    this.cachedMatch = null;
    return results;
  }

  /**
   * Tells everyone what an elimination did (after the transaction committed): the loser is told their place and
   * disconnected, everyone sees the new count, and if the match is over everyone gets the results.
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
      const finishSql = "UPDATE matches SET status = 'FINISHED', finished_at = ?, results_json = ? WHERE id = ?";
      logD1(this.env, finishSql);
      await d1Run(this.env.DB, { sql: finishSql, params: [now, match.resultsJson, match.id] });
    } catch (err) {
      console.error(`Match ${match.id} is over but could not be finalized yet; retrying:`, err);
      this.finalizeRetryAt = Date.now() + matchConfigFromEnv(this.env).finalizeRetryMs;
      return;
    }
    if (statsEnabled(this.env)) {
      const summary = this.stats.summary(match.id, this.rosterCounts().total, this.hub.sent, Date.now());
      console.log(`[match-stats] ${JSON.stringify(summary)}`);
    }
    this.wiped = true;
    if (this.tripTimer) clearTimeout(this.tripTimer);
    this.tripTimer = null;
    this.tripBatch = [];
    this.rosterCache.clear();
    this.cachedMatch = null;
    this.hub.closeAll(CLOSE_MATCH_OVER, "Match over");
    await storageDeleteAlarm(this.ctx.storage);
    await storageDeleteAll(this.ctx.storage);
  }

  // ---------------------------------------------------------------------------------------------
  // Alarm
  // ---------------------------------------------------------------------------------------------

  /**
   * Arms (or clears) the alarm for the earliest of: the end of an active duel's current round, the next trip's
   * arrival, the match's time limit (once no duel is running), a finished match's final D1 write, the next forfeit,
   * or the next check for silent sockets while anyone is connected.
   */
  private async syncNextAlarm() {
    const nextRound = nextRoundEnd(this.sql);
    const nextTrip = nextArrival(this.sql);

    const match = this.getMatch();
    const finished = match?.status === "FINISHED";
    const rows = finished ? [] : this.absentPlayers();
    const inDuel = this.duelistIds(rows);
    await this.alarms.schedule(
      earliestTime([
        // A duel's round is resolved once its grace for late choices has passed.
        nextRound === null ? undefined : roundResolveAt(nextRound, this.duelConfig()),
        // The next traveller to arrive.
        finished ? undefined : (nextTrip ?? undefined),
        // A running match ends at its time limit, but not while a duel is still being played.
        match && !finished && nextRound === null ? match.endsAt : undefined,
        // A finished match waits only for its result to reach D1 before it wipes itself.
        finished ? (this.finalizeRetryAt ?? Date.now()) : undefined,
        // The next player due to forfeit for being away too long.
        finished ? undefined : nextForfeitDeadline(rows, (id) => inDuel.has(id), this.forfeitTimes()),
        // While anyone is connected, look for sockets that have gone silent.
        finished || this.hub.openCount() === 0 ? undefined : Date.now() + matchConfigFromEnv(this.env).livenessCheckMs,
      ]),
    );
  }

  /**
   * Durable Object alarm handler: drops sockets that stopped pinging, resolves the rounds of duels whose deadline
   * has passed, forfeits players who stayed away too long, completes the trips that have arrived, ends the match at
   * its time limit, starts any duel that became possible, writes a finished match's result, and schedules the next
   * alarm.
   */
  async alarm() {
    this.alarms.reset();
    const now = Date.now();
    // Silent sockets only need looking for every `livenessCheckMs`, not at each of the many alarms a match has.
    if (now - this.lastLivenessCheck >= matchConfigFromEnv(this.env).livenessCheckMs) {
      this.lastLivenessCheck = now;
      this.dropSilentSockets(now);
    }
    const dueBattles = dueBattleIds(this.sql, now - this.duelConfig().ACTION_GRACE_MS);

    await Promise.allSettled(dueBattles.map((id) => this.battleQueue.run(id, () => this.advanceDuelLocked(id))));

    this.forfeitAbsentPlayers(Date.now());
    if (this.getMatch()?.status === "ACTIVE") this.completeArrivals(Date.now());
    this.finishIfTimeUp(Date.now());
    if (this.getMatch()?.status === "FINISHED") {
      await this.finalizeMatch(Date.now());
      if (this.wiped) return;
    } else {
      this.startDueDuels(Date.now());
    }
    await this.syncNextAlarm();
  }
}
