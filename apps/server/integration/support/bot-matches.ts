/**
 * Everything that is the same whether the bots play one small match in the integration suite or hundreds in the load test:
 * the server settings for a pace, the players, and the loop that joins batches of players, keeps `matches` games running
 * at once until `total` have been played, and notices when each game ends. The two tests differ only in the numbers they
 * pass and in what they check afterwards.
 */
import { expect } from "bun:test";
import { CLOSE_ELIMINATED, CLOSE_MATCH_OVER, type MatchResults } from "shared/protocol";
import { playBot, Worlds } from "./bot";
import type { BotTraceEvent } from "./bot-trace";
import { GameClient, post } from "./client";
import type { Pace } from "./pace";
import type { SeedUser, TestServer } from "./server";

/** `count` players named `<prefix>0`, `<prefix>1`… (their usernames are the same with a capital letter). */
export function botUsers(count: number, prefix: string): SeedUser[] {
  return Array.from({ length: count }, (_, n) => ({
    id: `${prefix}${n}`,
    username: `${prefix[0].toUpperCase()}${prefix.slice(1)}${n}`,
  }));
}

/**
 * The Worker settings for bots playing matches of `players`: a match that starts the moment its whole roster has queued
 * (the roster is never split), random starting buildings and the time limit of the pace. The timers of the pace itself
 * (steps, rounds, forfeits, liveness) are set by `startServer({ pace })`.
 */
export function botServerVars(options: {
  pace: Pace;
  players: number;
  buildingsPerPlayer?: number;
  /** Overrides the match time limit of the pace. */
  matchMinutes?: number;
  alarmTickMs?: number;
}): Record<string, string> {
  const { pace, players } = options;
  return {
    MATCH_ORDERED_START: "0",
    MATCH_MIN_PLAYERS: String(players),
    MATCH_MAX_PLAYERS: String(players),
    MATCH_START_WAIT_SECONDS: "30",
    MATCH_MAX_MINUTES: String(options.matchMinutes ?? pace.matchMinutes),
    ...(options.buildingsPerPlayer === undefined
      ? {}
      : { MATCH_BUILDINGS_PER_PLAYER: String(options.buildingsPerPlayer) }),
    ...(options.alarmTickMs === undefined ? {} : { MATCH_ALARM_TICK_MS: String(options.alarmTickMs) }),
  };
}

export type BotMatchesOptions = {
  server: TestServer;
  pace: Pace;
  /** `players * total` users, in the order they are put into matches. */
  users: SeedUser[];
  /** Players in a match. */
  players: number;
  /** Matches played at the same time. */
  matches: number;
  /** Matches played in all: a new one is queued as soon as one ends, so `matches` stay running until the last ones. */
  total: number;
  /** Batches allowed to be joining on top of `matches` running games, so that a game's replacement has joined by the time it ends. */
  lead: number;
  /** Whether a player who is out goes back to the lobby at once (as a real player does) or stays until `leaveAll`. */
  leaveWhenOut: boolean;
  seed: number;
  /** Bots per match that drop their connection once and come back. */
  droppers: number;
  /** The bots report their moves while this many players or fewer are left in their match (default `TRACE_ALIVE`). */
  traceAlive?: number;
  /** Every client created is added here, so the caller can close them all. */
  clients: GameClient[];
};

/** The player counts whose time to the end of the game is recorded for each match. */
export const TRACKED_COUNTS = [4, 3, 2];

export type BotMatchesSnapshot = {
  /** Games with their whole roster in, not over. */
  running: number;
  /** Launched batches whose game has not started. */
  joining: number;
  ended: number;
  /** Batches not launched yet. */
  queued: number;
  /** Players still in, on average over the running games. */
  avgAlive: number;
};

export type BotMatches = {
  /** The players of each match, by room id. */
  rooms: Map<string, GameClient[]>;
  /** When each match's roster was complete (epoch ms). */
  roomStart: Map<string, number>;
  /** For each count in `TRACKED_COUNTS`: when a player first heard that many or fewer were left in each match (epoch ms, to the watcher's 100 ms). */
  roomAtCount: Map<number, Map<string, number>>;
  /** When each match was first seen over (epoch ms, to the watcher's 100 ms). */
  roomEnd: Map<string, number>;
  /** What each match's bots did once four or fewer players were left (see `bot-trace.ts`). */
  roomTrace: Map<string, BotTraceEvent[]>;
  startedAt: number;
  snapshot(): BotMatchesSnapshot;
  /** Batches launched so far. */
  launched(): number;
  /** Resolves when every bot has finished; rejects if one throws. */
  done: Promise<void>;
  /** Stops watching for ended games (the bots are already done). */
  stop(): void;
};

/** Starts the bots playing; returns at once. Await `done`, then `stop()`. */
export function startBotMatches(o: BotMatchesOptions): BotMatches {
  const rooms = new Map<string, GameClient[]>();
  const roomStart = new Map<string, number>();
  const roomAtCount = new Map<number, Map<string, number>>(TRACKED_COUNTS.map((n) => [n, new Map()]));
  const roomEnd = new Map<string, number>();
  const roomTrace = new Map<string, BotTraceEvent[]>();
  const roomOver = new Set<string>();
  const worlds = new Worlds(); // what each match's bots have heard of everybody's trips
  const startedAt = Date.now();
  const botsInAll = o.total * o.players;
  let launched = 0; // batches that have started joining
  let inFlight = 0; // launched batches whose game has not ended
  let finishedBots = 0;
  let allBotsDone!: () => void;
  let botFailed!: (e: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    allBotsDone = resolve;
    botFailed = reject;
  });

  const playFrom = async (id: string, batch: number, i: number) => {
    const c = await GameClient.join(o.server, id);
    o.clients.push(c);
    const members = rooms.get(c.roomId) ?? [];
    rooms.set(c.roomId, members);
    members.push(c);
    if (members.length === o.players) roomStart.set(c.roomId, Date.now());
    await playBot(c, worlds.join(c), {
      pace: o.pace,
      seed: o.seed * 1000 + batch * 100 + i,
      drops: i < o.droppers,
      matchStart: Date.now(),
      traceAlive: o.traceAlive,
      trace: (event) => {
        const events = roomTrace.get(c.roomId) ?? [];
        events.push(event);
        roomTrace.set(c.roomId, events);
      },
    });
    // A player who is out goes back to the lobby at once, as a real player does (the room lets them go).
    if (o.leaveWhenOut) await post(o.server, "/api/match/leave", c.userId);
  };
  // A new batch of players joins as soon as a game ends, and batches join in parallel. The lobby starts a match as soon
  // as its roster is queued, so a room may hold players of two batches; rooms are told apart by their id.
  const launch = () => {
    while (launched < o.total && inFlight < o.matches + o.lead) {
      const batch = launched++;
      inFlight++;
      o.users.slice(batch * o.players, (batch + 1) * o.players).forEach((u, i) => {
        playFrom(u.id, batch, i).then(() => {
          if (++finishedBots === botsInAll) allBotsDone();
        }, botFailed);
      });
    }
  };
  const running = () => [...rooms].filter(([id, m]) => m.length === o.players && !roomOver.has(id)).length;
  const snapshot = (): BotMatchesSnapshot => {
    const n = running();
    let alive = 0;
    for (const [id, members] of rooms) {
      if (roomOver.has(id) || members.length < o.players) continue;
      // Players only drop out, and a player who is out hears no more, so the lowest count anyone has is the latest.
      alive += Math.min(...members.map((c) => c.playersAlive ?? o.players));
    }
    return {
      running: n,
      joining: inFlight - n,
      ended: roomOver.size,
      queued: o.total - launched,
      avgAlive: n === 0 ? 0 : alive / n,
    };
  };
  const watcher = setInterval(() => {
    for (const [id, members] of rooms) {
      if (roomOver.has(id) || members.length < o.players) continue;
      const left = Math.min(...members.map((c) => c.playersAlive ?? o.players));
      for (const [n, at] of roomAtCount) if (left <= n && !at.has(id)) at.set(id, Date.now());
      if (members.some((c) => c.gameOver)) {
        roomEnd.set(id, Date.now());
        roomOver.add(id);
        inFlight--;
      }
    }
    launch();
  }, 100);
  launch();
  return {
    rooms,
    roomStart,
    roomAtCount,
    roomEnd,
    roomTrace,
    startedAt,
    snapshot,
    launched: () => launched,
    done,
    stop: () => clearInterval(watcher),
  };
}

/**
 * Checks that every match produced one set of results with every player placed once and a consistent winner, and that
 * the places players heard of match the results. `endings` lists how a match may end. Returns each match's results.
 */
export function expectMatchesFinished(
  rooms: Map<string, GameClient[]>,
  players: number,
  endings: MatchResults["endedBy"][],
): MatchResults[] {
  const resultsByRoom: MatchResults[] = [];
  for (const [room, members] of rooms) {
    const over = members.flatMap((c) => c.all("GAME_OVER"))[0];
    expect(over, `match ${room} to finish`).toBeDefined();
    const { results } = over;
    resultsByRoom.push(results);
    expect(endings).toContain(results.endedBy);
    expect(results.placements).toHaveLength(players);
    expect(new Set(results.placements.map((p) => p.playerId)).size).toBe(players);
    const firsts = results.placements.filter((p) => p.place === 1);
    if (results.endedBy === "last_standing") {
      expect(firsts).toHaveLength(1);
      expect(results.winnerId).not.toBeNull();
    } else {
      expect(firsts.length).toBeGreaterThanOrEqual(1);
      expect(results.winnerId).toBe(firsts.length === 1 ? firsts[0].playerId : null);
    }
    // Everybody who heard of their own elimination was told the place the results give them.
    for (const c of members) {
      for (const e of c.all("ELIMINATED")) {
        expect(results.placements.find((p) => p.playerId === c.userId)?.place).toBe(e.place);
      }
    }
  }
  return resultsByRoom;
}

/** Close codes nothing should have used: a socket closes for a duel loss, the end of the match, or the bot's own drop. */
export function unexpectedCloseCodes(clients: GameClient[]): number[] {
  return clients
    .map((c) => c.closeCode)
    .filter((code): code is number => code !== null && ![1000, CLOSE_ELIMINATED, CLOSE_MATCH_OVER].includes(code));
}
