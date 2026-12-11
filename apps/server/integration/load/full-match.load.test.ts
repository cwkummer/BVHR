/**
 * Load test: whole matches of up to 20 players played to the end by scripted bots against a real local Worker.
 *
 * It is NOT part of `bun run test:integration` (the runner only picks up integration/*.integration.test.ts) and
 * does nothing unless `LOAD_TEST=1` is set. Run it with `bun run test:load`. Settings (environment variables):
 *
 *   LOAD_PLAYERS   players per match, 2 to 20 (default 20: an 80-building map)
 *   LOAD_MATCHES   matches played at the same time, 1 to 100 (default 1)
 *   LOAD_LEAD      batches allowed to be joining on top of LOAD_MATCHES running games (default 1), so that a game's
 *                  replacement has joined by the time it ends
 *   LOAD_LOG       the file that gets a line each second with the games running, the batches joining and the Worker's CPU and
 *                  memory (default load-logs/full-match-<date and time>.log, ignored by git; "off" for none)
 *   LOAD_LEAVE     when players leave: "lose" (default, as soon as they are out) or "end" (all together after every
 *                  match has finished)
 *   LOAD_TOTAL     matches played in all (default LOAD_MATCHES). When it is larger, a new match is queued as soon as one
 *                  ends, so LOAD_MATCHES stay running until the last ones finish
 *   LOAD_SEED      seed for the bots' choices (default 1), to repeat a run
 *   LOAD_PACE      "production" plays at the real pace (5 s per travel step, 2.75 s rounds, matches run to the 20-minute
 *                  limit, so 120 matches at 20 a time take about two hours); default is fast pacing (100 ms, 400 ms)
 *   LOAD_BUILDINGS_PER_PLAYER  buildings on the map for every player (default 4, as in the game)
 *   LOAD_TICK_MS   MATCH_ALARM_TICK_MS for the run (default: the Worker's own default, 0 = no coalescing)
 *   LOAD_MAX_P95_MS  the 95th-percentile round lateness the test accepts (default 1000; with many matches on one local
 *                  core rounds run later, so raise it, e.g. 50 matches: 3000)
 *
 * The bots travel one step (80%) or two steps (20%) at a time, wait in each building for 1 to 2 s (one time in five) or 3 to 8 s,
 * fight (one choice in ten is Flee), and a few of them drop their connection and come back. Five minutes into a match
 * half of the bots turn aggressive: they wait only 1 to 2 s and head for the nearest player they have heard of, to start
 * a duel (they only know of trips, as the room announces nothing else). At the fast pace the times shrink in proportion
 * to the travel step. The test checks that every match ends with everyone
 * placed once, that nothing closes a socket unexpectedly, that no round resolves far later than its deadline and
 * that the Worker logs no crash, then prints a report. Numbers from a local run only compare one change with
 * another: they say little about Cloudflare's real latency.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  buildingMapOfSize,
  BUILDINGS_PER_PLAYER as GAME_BUILDINGS_PER_PLAYER,
  TRAVEL_STEP_MS,
} from "shared/building-map";
import { DUEL_CONFIG } from "shared/duel-config";
import { CLOSE_ELIMINATED, CLOSE_MATCH_OVER, type MatchResults, type ServerMessage } from "shared/protocol";
import { seededRandom } from "../../src/duel/random";
import { moveToward, pickMove, World } from "../support/bot-moves";
import { GameClient, post, sleep, waitUntil } from "../support/client";
import { startServer, type TestServer } from "../support/server";
import { describeUsage, startUsageLog, type UsageLog } from "../support/usage-log";

const SERVER_DIR = resolve(import.meta.dir, "../..");
const enabled = process.env.LOAD_TEST === "1";
const intEnv = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const PLAYERS = intEnv("LOAD_PLAYERS", 20, 2, 20);
const MATCHES = intEnv("LOAD_MATCHES", 1, 1, 100);
const TOTAL = intEnv("LOAD_TOTAL", MATCHES, MATCHES, 500);
const LEAD = intEnv("LOAD_LEAD", 1, 0, 10);
const LEAVE_WHEN_OUT = (process.env.LOAD_LEAVE ?? "lose") !== "end";
const BUILDINGS_PER_PLAYER = intEnv("LOAD_BUILDINGS_PER_PLAYER", GAME_BUILDINGS_PER_PLAYER, 1, 8);
const SEED = intEnv("LOAD_SEED", 1, 1, 2 ** 31);

/** Fast pacing by default, so a whole match takes minutes at most; LOAD_PACE=production plays at real speed. */
const PRODUCTION_PACE = process.env.LOAD_PACE === "production";
const STEP_MS = PRODUCTION_PACE ? TRAVEL_STEP_MS : 100;
const ROUND_MS = PRODUCTION_PACE ? DUEL_CONFIG.ROUND_MS : 400;
/** Bot times (waits in buildings, when the aggressive ones start hunting) are the real ones scaled by the travel step. */
const SCALE = STEP_MS / TRAVEL_STEP_MS;
const HUNT_AFTER_MS = 5 * 60_000 * SCALE;
/** The longest a bot goes without looking at its state, in case a wake-up is missed. */
const LOOK_MS = 1_000;
/** The match must be over by then (production pace plays to the 20-minute limit). */
const MATCH_TIMEOUT_MS = PRODUCTION_PACE ? 24 * 60_000 : 8 * 60_000;
/** A round may resolve this much later than its deadline plus the grace period (the 95th percentile). */
const MAX_P95_LATE_MS = intEnv("LOAD_MAX_P95_MS", 1_000, 1, 600_000);
/** Bots that drop their connection once and reconnect. */
const DROPPERS = Math.min(3, PLAYERS - 1);

const users = Array.from({ length: PLAYERS * TOTAL }, (_, n) => ({ id: `load${n}`, username: `Load${n}` }));
let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  if (!enabled) return;
  server = await startServer(users, {
    vars: {
      MATCH_ORDERED_START: "0",
      MATCH_TRAVEL_STEP_MS: String(STEP_MS),
      MATCH_TRIP_ANNOUNCE_MS: "1000", // as in production (the integration server default is shorter)
      DUEL_ROUND_MS: String(ROUND_MS),
      // A match starts the moment its whole roster has queued, and the roster is never split.
      MATCH_MIN_PLAYERS: String(PLAYERS),
      MATCH_MAX_PLAYERS: String(PLAYERS),
      MATCH_START_WAIT_SECONDS: "30",
      MATCH_MAX_MINUTES: "20",
      ...(process.env.LOAD_TICK_MS ? { MATCH_ALARM_TICK_MS: process.env.LOAD_TICK_MS } : {}),
      MATCH_BUILDINGS_PER_PLAYER: String(BUILDINGS_PER_PLAYER),
      MATCH_STATS: "1", // the room and the D1 calls log what they did (see src/match-stats.ts)
    },
    keepAllLogs: true,
  });
}, 180_000);
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

const finished = (c: GameClient) => c.ended;

/** One bot: travels, fights, and drops once if it is a dropper. Runs until the player is out or the match is over. */
async function play(c: GameClient, world: World, seed: number, drops: boolean, hunter: boolean, matchStart: number) {
  const rng = seededRandom(seed);
  const dropAt = matchStart + 3_000 + rng.nextInt(5_000);
  let dropped = !drops;
  let lastRound = "";
  let leaveAt: number | null = null; // when to leave the building the bot is in
  const hunting = () => hunter && Date.now() - matchStart >= HUNT_AFTER_MS;
  /** How long to stay in a building: 1 to 2 s one time in five (and always when hunting), otherwise 3 to 8 s. */
  const dwell = () =>
    SCALE * (hunting() || rng.nextInt(10) < 2 ? 1_000 + rng.nextInt(1_001) : 3_000 + rng.nextInt(5_001));
  const dropDue = () => !dropped && Date.now() > dropAt;
  /** Waits for `done()` (or the match to end, or the bot's drop to be due) for at most `ms`. */
  const wait = (done: () => boolean, ms: number) =>
    c.waitForChange(
      () => finished(c) || !c.isOpen || dropDue() || done(),
      Math.min(ms, LOOK_MS, dropped ? ms : Math.max(1, dropAt - Date.now() + 1)),
    );
  while (!finished(c) && Date.now() - matchStart < MATCH_TIMEOUT_MS) {
    if (!c.isOpen) {
      await c.nextChange(50);
      continue;
    }
    if (dropDue()) {
      dropped = true;
      await c.close();
      await sleep(1_500);
      await c.reconnect().catch(() => {}); // fails if the player was eliminated meanwhile
      continue;
    }
    const battle = c.battle;
    if (battle) {
      leaveAt = null;
      const key = `${battle.id}:${battle.round}`;
      if (key !== lastRound) {
        lastRound = key;
        c.chooseAction(rng.nextInt(10) === 0 ? "FLEE" : "ATTACK");
      }
      await wait(() => c.battle !== battle, LOOK_MS); // a round resolved, or the duel ended
      continue;
    }
    const here = c.building;
    if (here === null) {
      leaveAt = null;
      await wait(() => c.building !== null || c.battle !== null, LOOK_MS);
      continue;
    }
    // In a building: stay a while, as somebody may arrive and fight, then go one or two steps.
    leaveAt ??= Date.now() + dwell();
    const left = leaveAt - Date.now();
    if (left > 0) {
      await wait(() => c.battle !== null || c.building !== here, left);
      continue;
    }
    leaveAt = null;
    const target = hunting() ? world.nearestOpponent(c.selfId, here, rng) : null;
    let to = target === null ? pickMove(world.map, here, rng) : moveToward(world.map, here, target, rng);
    if (to === here) to = pickMove(world.map, here, rng);
    c.send({ type: "TRAVEL", to });
    await c.waitForChange(() => c.building !== here || c.battle !== null || finished(c), 3_000);
  }
}

/** How long after its arrival time each trip's arrival reached the player (the test and the Worker share a clock). */
function arrivalLateness(c: GameClient): number[] {
  const late: number[] = [];
  const trips = new Map<string, number>();
  c.messages.forEach((m, i) => {
    // A reconnect starts afresh: an arrival missed while offline must not be matched with a later message.
    if (m.type === "SYNC_STATE") trips.clear();
    if (m.type === "SELF_UPDATE" && m.self.trip) trips.set(`${m.self.trip.to}`, m.self.trip.arrivesAt);
    if (m.type === "SELF_UPDATE" && m.self.buildingId !== null) {
      const due = trips.get(`${m.self.buildingId}`);
      if (due !== undefined) {
        late.push(c.receivedAt[i] - due);
        trips.delete(`${m.self.buildingId}`);
      }
    }
  });
  return late;
}

/** How late each round resolved after its deadline plus the grace period, as seen by one client. */
function roundLateness(c: GameClient): number[] {
  const deadline = new Map<string, number>();
  const late: number[] = [];
  for (const m of c.messages as ServerMessage[]) {
    if (m.type === "BATTLE_STARTED") deadline.set(m.battle.id, m.battle.roundEndsAt);
    if (m.type === "SYNC_STATE" && m.battle) deadline.set(m.battle.id, m.battle.roundEndsAt);
    if (m.type === "ROUND_RESOLVED") {
      const due = deadline.get(m.battleId);
      if (due !== undefined) late.push(m.serverNow - (due + DUEL_CONFIG.ACTION_GRACE_MS));
      if (m.next) deadline.set(m.battleId, m.next.endsAt);
    }
  }
  return late;
}

const percentile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

describe.skipIf(!enabled)(
  `load: ${TOTAL} match(es) (${MATCHES} at a time) of ${PLAYERS} players, played to the end`,
  () => {
    test(
      "every match ends with everyone placed once, no unexpected closes and on-time rounds",
      async () => {
        const rooms = new Map<string, GameClient[]>();
        const roomStart = new Map<string, number>();
        const worlds = new Map<string, World>(); // what each match's bots have heard of everybody's trips

        // How far behind the test process itself runs: a busy test process makes every number below look worse.
        const lag: number[] = [];
        let tick = performance.now();
        const lagTimer = setInterval(() => {
          const now = performance.now();
          lag.push(Math.max(0, now - tick - 50));
          tick = now;
        }, 50);

        // Keeps MATCHES games running: a new batch of players joins as soon as a game ends, and
        // batches join in parallel. The lobby starts a match as soon as 20 players are queued, so a room may hold
        // players of two batches; rooms are told apart by their id.
        const botsInAll = TOTAL * PLAYERS;
        let launched = 0; // batches that have started joining
        let inFlight = 0; // launched batches whose game has not ended
        let finishedBots = 0;
        let usageLog: UsageLog | null = null;
        let steadyFrom = 0; // when MATCHES games were first running at once
        const roomOver = new Set<string>();
        const sampled: number[] = []; // games running, once a second, while new batches were still being launched
        let allBotsDone!: () => void;
        let botFailed!: (e: unknown) => void;
        const everyBotDone = new Promise<void>((resolve, reject) => {
          allBotsDone = resolve;
          botFailed = reject;
        });
        const matchStart = Date.now();

        const playFrom = async (id: string, batch: number, i: number) => {
          const c = await GameClient.join(server, id);
          clients.push(c);
          const members = rooms.get(c.roomId) ?? [];
          rooms.set(c.roomId, members);
          members.push(c);
          if (members.length === PLAYERS) roomStart.set(c.roomId, Date.now());
          let world = worlds.get(c.roomId);
          if (!world) {
            world = new World(buildingMapOfSize(c.all("SYNC_STATE")[0].match.buildingCount));
            worlds.set(c.roomId, world);
          }
          const heard = world;
          c.messages.forEach((m) => heard.observe(m));
          c.tap = (m) => heard.observe(m);
          // Half of the bots (every second one) turn aggressive after five minutes.
          await play(c, world, SEED * 1000 + batch * 100 + i, i < DROPPERS, i % 2 === 0, Date.now());
          // A player who is out goes back to the lobby at once, as a real player does (the room lets them go).
          if (LEAVE_WHEN_OUT) await post(server, "/api/match/leave", c.userId);
        };
        const launch = () => {
          while (launched < TOTAL && inFlight < MATCHES + LEAD) {
            const batch = launched++;
            inFlight++;
            users.slice(batch * PLAYERS, (batch + 1) * PLAYERS).forEach((u, i) => {
              playFrom(u.id, batch, i).then(() => {
                if (++finishedBots === botsInAll) allBotsDone();
              }, botFailed);
            });
          }
        };
        const running = () => [...rooms].filter(([id, m]) => m.length === PLAYERS && !roomOver.has(id)).length;
        const watcher = setInterval(() => {
          for (const [id, members] of rooms) {
            if (roomOver.has(id) || members.length < PLAYERS) continue;
            if (members.some((c) => c.gameOver)) {
              roomOver.add(id);
              inFlight--;
            }
          }
          launch();
        }, 100);
        const sampler = setInterval(() => {
          const n = running();
          if (steadyFrom === 0 && n >= MATCHES) steadyFrom = Date.now();
          if (steadyFrom > 0 && launched < TOTAL) sampled.push(n);
        }, 1_000);
        usageLog = startUsageLog({
          testName: "full-match",
          serverDir: SERVER_DIR,
          serverPid: server.pid,
          columns: ["games", "joining"],
          extra: () => {
            const n = running();
            return [n, inFlight - n];
          },
        });
        launch();
        await everyBotDone;
        clearInterval(watcher);
        clearInterval(sampler);
        clearInterval(lagTimer);
        const usage = usageLog?.stop() ?? null;
        const playedMs = Date.now() - matchStart;
        expect([...rooms.values()].map((r) => r.length)).toEqual(Array(TOTAL).fill(PLAYERS));

        // Every match produced one set of results, with every player placed once and a single winner.
        const resultsByRoom: MatchResults[] = [];
        for (const [room, members] of rooms) {
          const over = members.flatMap((c) => c.all("GAME_OVER"))[0];
          expect(over, `match ${room} to finish`).toBeDefined();
          const { results } = over;
          resultsByRoom.push(results);
          // At real pace a match usually runs to its time limit, and then every survivor shares first place.
          expect(PRODUCTION_PACE ? ["last_standing", "time_limit"] : ["last_standing"]).toContain(results.endedBy);
          expect(results.placements).toHaveLength(PLAYERS);
          expect(new Set(results.placements.map((p) => p.playerId)).size).toBe(PLAYERS);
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

        // The room records each result in D1 and wipes itself.
        await waitUntil(
          () =>
            server.db.query("SELECT COUNT(*) AS n FROM matches WHERE status = 'FINISHED'").get()?.["n" as never] ===
            TOTAL,
          30_000,
          "every match to be recorded as finished",
        );

        // Unless players leave as they lose, they all go back to the lobby now, as after a match.
        if (!LEAVE_WHEN_OUT) await Promise.all(clients.map((c) => post(server, "/api/match/leave", c.userId)));

        // No socket was closed by anything but a duel loss, the end of the match, or the bot's own drop.
        const closes = clients.map((c) => c.closeCode).filter((code) => code !== null);
        const unexpected = closes.filter(
          (code) => ![1000, CLOSE_ELIMINATED, CLOSE_MATCH_OVER].includes(code as number),
        );
        expect(unexpected).toEqual([]);

        // The report.
        const late = clients.flatMap(roundLateness).sort((a, b) => a - b);
        const arrivals = clients.flatMap(arrivalLateness).sort((a, b) => a - b);
        const lags = lag.sort((a, b) => a - b);
        const matchSeconds = [...rooms.values()]
          .map((members) => {
            const times = members.flatMap((c) =>
              c.all("GAME_OVER").map((_m, k) => c.receivedAt[c.messages.indexOf(c.all("GAME_OVER")[k])]),
            );
            return (Math.min(...times) - (roomStart.get(members[0].roomId) ?? matchStart)) / 1000;
          })
          .sort((a, b) => a - b);
        // What the rooms and D1 counted themselves (MATCH_STATS=1), averaged over the matches.
        const all = server.logs();
        type RoomSummary = Record<
          | "wsSent"
          | "wsReceived"
          | "storageStatements"
          | "storageRowsRead"
          | "storageRowsWritten"
          | "trips"
          | "duels"
          | "rounds"
          | "seconds",
          number
        >;
        const summaries = [...all.matchAll(/\[match-stats\] (\{.*\})/g)].map((m) => JSON.parse(m[1]) as RoomSummary);
        const avg = (key: keyof RoomSummary) =>
          summaries.length === 0 ? 0 : Math.round(summaries.reduce((a, s) => a + s[key], 0) / summaries.length);
        const d1Reads = (all.match(/\[d1\] read/g) ?? []).length;
        const d1Writes = (all.match(/\[d1\] write/g) ?? []).length;
        expect(summaries).toHaveLength(TOTAL);
        const perType = new Map<string, number>();
        for (const c of clients) for (const m of c.messages) perType.set(m.type, (perType.get(m.type) ?? 0) + 1);
        const totalMessages = [...perType.values()].reduce((a, b) => a + b, 0);
        const lines = [
          "",
          `Load report: ${TOTAL} match(es), ${MATCHES} at a time, x ${PLAYERS} players, seed ${SEED}`,
          `  games running at once:        ${MATCHES} wanted; reached after ${steadyFrom === 0 ? "never" : `${((steadyFrom - matchStart) / 1000).toFixed(0)} s`}; then, until the last batch was launched (${sampled.length} samples a second apart), min ${Math.min(...sampled)}, max ${Math.max(...sampled)}, average ${(sampled.reduce((a, n) => a + n, 0) / Math.max(1, sampled.length)).toFixed(1)}, below ${MATCHES} for ${sampled.filter((n) => n < MATCHES).length} of them`,
          `  time to play (all matches):   ${(playedMs / 1000).toFixed(1)} s`,
          describeUsage(usage),
          `  messages received in total:   ${totalMessages} (${(totalMessages / clients.length).toFixed(0)} per player, ${(totalMessages / (playedMs / 1000)).toFixed(0)} per second)`,
          ...[...perType].sort((a, b) => b[1] - a[1]).map(([t, n]) => `    ${t.padEnd(16)} ${n}`),
          `  rounds resolved (per client): ${late.length}; lateness p50 ${percentile(late, 0.5)} ms, p95 ${percentile(late, 0.95)} ms, max ${late.at(-1)} ms`,
          `  trip arrival reached the player: ${arrivals.length} trips; lateness p50 ${percentile(arrivals, 0.5)} ms, p95 ${percentile(arrivals, 0.95)} ms, max ${arrivals.at(-1)} ms`,
          `  length of a match:            p50 ${percentile(matchSeconds, 0.5).toFixed(0)} s, p95 ${percentile(matchSeconds, 0.95).toFixed(0)} s, max ${matchSeconds.at(-1)?.toFixed(0)} s`,
          `  test process timer lag:       p50 ${percentile(lags, 0.5).toFixed(0)} ms, p95 ${percentile(lags, 0.95).toFixed(0)} ms, max ${(lags.at(-1) ?? 0).toFixed(0)} ms (the bots' own load)`,
          `  per game, counted by the rooms (${summaries.length} matches, averaged):`,
          `    messages sent to players:     ${avg("wsSent")}   received from players (pings excluded): ${avg("wsReceived")}`,
          `    storage statements:           ${avg("storageStatements")}   rows read: ${avg("storageRowsRead")}   rows written: ${avg("storageRowsWritten")}`,
          `    trips ${avg("trips")}, duels ${avg("duels")}, rounds ${avg("rounds")}, ${avg("seconds")} s from creation to the end`,
          `  per game, D1 statements:      ${(d1Reads / TOTAL).toFixed(1)} reads, ${(d1Writes / TOTAL).toFixed(1)} writes (joins, match start, the result, leaving)`,
          `  results: ${resultsByRoom.map((r) => `${r.placements.length} placed, winner ${r.winnerId}`).join("; ")}`,
          "",
        ];
        console.log(lines.join("\n"));

        // Rounds resolve close to their deadline, and the Worker did not crash or run out of resources.
        expect(late.length).toBeGreaterThan(0);
        expect(percentile(late, 0.95)).toBeLessThan(MAX_P95_LATE_MS);
        expect(server.logs()).not.toMatch(/Uncaught|Unhandled|exceeded|out of memory/i);
      },
      Math.ceil(TOTAL / MATCHES) * MATCH_TIMEOUT_MS + 120_000 + TOTAL * 10_000,
    );
  },
);
