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
 *   LOAD_LOG       the file that gets a line each second with the games running, joining, ended and not yet started, the
 *                  players left per running game on average, and the Worker's CPU (all threads, and its main thread) and
 *                  memory (default load-logs/full-match-<date and time>.log, ignored by git; "off" for none)
 *   LOAD_LEAVE     when players leave: "lose" (default, as soon as they are out) or "end" (all together after every
 *                  match has finished)
 *   LOAD_TOTAL     matches played in all (default LOAD_MATCHES). When it is larger, a new match is queued as soon as one
 *                  ends, so LOAD_MATCHES stay running until the last ones finish
 *   LOAD_SEED      seed for the bots' choices (default 1), to repeat a run
 *   LOAD_PACE      "production" plays at the real pace (5 s per travel step, 2.75 s rounds, matches run to the 20-minute
 *                  limit, so 120 matches at 20 a time take about two hours); default is fast pacing: every timer at a tenth of its production length (500 ms per step, 275 ms rounds with a 25 ms grace period, 2-minute matches)
 *   LOAD_TRACE     "all" makes the bots report their moves for the whole match, not only once four or fewer players
 *                  are left (default). The saved trace still covers the three games that spent longest at two players
 *   LOAD_BUILDINGS_PER_PLAYER  buildings on the map for every player (default 4, as in the game)
 *   LOAD_TICK_MS   MATCH_ALARM_TICK_MS for the run (default: the Worker's own default, 0 = no coalescing)
 *   LOAD_MAX_P95_MS  the 95th-percentile round lateness the test accepts (default 1000; with many matches on one local
 *                  core rounds run later, so raise it, e.g. 50 matches: 3000)
 *
 * The bots travel one step (80%) or two steps (20%) at a time, wait in each building for 1 to 2 s (one time in five) or 3 to 8 s,
 * fight (one choice in ten is Flee), and three of them drop their connection and come back (30 s into a match and 2 s later, at the fast pace; 5 minutes in and 20 s later, at the production pace). Five minutes into a match
 * each bot still playing has a one in two chance of turning aggressive, and ten minutes in (or once three or fewer players are left) all of them are: they head for the nearest player they have heard of, where that player is or, for one on a trip,
 * where it is heading, to start a duel; a hunter in a building that somebody is heading for waits there until a duel starts, for 11 s (1.1 s at the fast pace) at most from when it heard of them (they only
 * know of trips, as the room announces nothing else). At the fast pace every one of these times is a tenth as long. The test checks that every match ends with everyone
 * placed once, that nothing closes a socket unexpectedly, that no round resolves far later than its deadline and
 * that the Worker logs no crash, then prints a report. Numbers from a local run only compare one change with
 * another: they say little about Cloudflare's real latency.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { BUILDINGS_PER_PLAYER as GAME_BUILDINGS_PER_PLAYER } from "shared/building-map";
import type { ServerMessage } from "shared/protocol";
import { botTimeoutMs } from "../support/bot";
import {
  botServerVars,
  botUsers,
  expectMatchesFinished,
  startBotMatches,
  TRACKED_COUNTS,
  unexpectedCloseCodes,
} from "../support/bot-matches";
import { formatTrace, TRACE_ALIVE } from "../support/bot-trace";
import { type GameClient, post, waitUntil } from "../support/client";
import { FAST_PACE, paceAt } from "../support/pace";
import { startServer, type TestServer } from "../support/server";
import { describeUsage, reportPath, saveReport, saveTrace, startUsageLog, tracePath } from "../support/usage-log";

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
/** The fast pace runs every timer at a tenth of its production length (the integration suite's pace too). */
const PACE = PRODUCTION_PACE ? paceAt(1) : FAST_PACE;
const { graceMs: GRACE_MS } = PACE;
const MATCH_TIMEOUT_MS = botTimeoutMs(PACE);
/** A round may resolve this much later than its deadline plus the grace period (the 95th percentile). */
const MAX_P95_LATE_MS = intEnv("LOAD_MAX_P95_MS", 1_000, 1, 600_000);
/** Bots that drop their connection once and reconnect. */
const DROPPERS = Math.min(3, PLAYERS - 1);
const TRACE_ALL = process.env.LOAD_TRACE === "all";

const users = botUsers(PLAYERS * TOTAL, "load");
let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  if (!enabled) return;
  server = await startServer(users, {
    pace: PACE,
    vars: {
      ...botServerVars({
        pace: PACE,
        players: PLAYERS,
        buildingsPerPlayer: BUILDINGS_PER_PLAYER,
        alarmTickMs: process.env.LOAD_TICK_MS === undefined ? undefined : Number(process.env.LOAD_TICK_MS),
      }),
      MATCH_STATS: "1", // the room and the D1 calls log what they did (see src/match-stats.ts)
    },
    keepAllLogs: true,
  });
}, 180_000);
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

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
      if (due !== undefined) late.push(m.serverNow - (due + GRACE_MS));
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
        // How far behind the test process itself runs: a busy test process makes every number below look worse.
        const lag: number[] = [];
        let tick = performance.now();
        const lagTimer = setInterval(() => {
          const now = performance.now();
          lag.push(Math.max(0, now - tick - 50));
          tick = now;
        }, 50);

        const run = startBotMatches({
          server,
          pace: PACE,
          users,
          players: PLAYERS,
          matches: MATCHES,
          total: TOTAL,
          lead: LEAD,
          leaveWhenOut: LEAVE_WHEN_OUT,
          seed: SEED,
          droppers: DROPPERS,
          traceAlive: TRACE_ALL ? PLAYERS : undefined,
          clients,
        });
        const { rooms, roomStart, roomAtCount, roomEnd, roomTrace } = run;
        const matchStart = run.startedAt;
        let steadyFrom = 0; // when MATCHES games were first running at once
        const sampled: number[] = []; // games running, once a second, while new batches were still being launched
        const series: { seconds: number; ended: number; running: number; avgAlive: number }[] = []; // once a second
        const sampler = setInterval(() => {
          const now = run.snapshot();
          const n = now.running;
          if (steadyFrom === 0 && n >= MATCHES) steadyFrom = Date.now();
          if (steadyFrom > 0 && run.launched() < TOTAL) sampled.push(n);
          series.push({
            seconds: (Date.now() - matchStart) / 1000,
            ended: now.ended,
            running: n,
            avgAlive: now.avgAlive,
          });
        }, 1_000);
        const usageLog = startUsageLog({
          testName: "full-match",
          serverDir: SERVER_DIR,
          serverPid: server.pid,
          columns: ["games", "joining", "ended", "queued", "players_left"],
          extra: () => {
            const now = run.snapshot();
            return [now.running, now.joining, now.ended, now.queued, Number(now.avgAlive.toFixed(1))];
          },
        });
        await run.done;
        run.stop();
        clearInterval(sampler);
        clearInterval(lagTimer);
        const usage = usageLog?.stop() ?? null;
        const playedMs = Date.now() - matchStart;
        expect([...rooms.values()].map((r) => r.length)).toEqual(Array(TOTAL).fill(PLAYERS));

        // Every match produced one set of results, with every player placed once and a single winner. At real pace a
        // match usually runs to its time limit, and then every survivor shares first place.
        const resultsByRoom = expectMatchesFinished(rooms, PLAYERS, ["last_standing", "time_limit"]);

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
        expect(unexpectedCloseCodes(clients)).toEqual([]);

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
        // How long each game lasted from the first time a player heard 4, 3 or 2 or fewer were left (to 0.1 s).
        const timeAt = (n: number) =>
          [...(roomAtCount.get(n) ?? [])]
            .map(([id, at]) => ((roomEnd.get(id) ?? at) - at) / 1000)
            .sort((a, b) => a - b);
        const timeAtLine = (n: number) => {
          const secs = timeAt(n);
          const label = `time at ${n} players:`.padEnd(30);
          if (secs.length === 0) return `  ${label}no game was seen at ${n} players`;
          return `  ${label}per game, p50 ${withProduction(percentile(secs, 0.5))}, p95 ${withProduction(percentile(secs, 0.95))}, max ${withProduction(secs.at(-1) ?? 0)}; ${rooms.size - secs.length} of ${rooms.size} games never seen at ${n}`;
        };
        // The bots' moves in the slowest games once four or fewer players were left (3 games, slowest first).
        const slowest = [...(roomAtCount.get(2) ?? [])]
          .map(([id, at]) => ({ id, at, seconds: ((roomEnd.get(id) ?? at) - at) / 1000 }))
          .sort((a, b) => b.seconds - a.seconds)
          .slice(0, 3);
        const traceText = slowest
          .map((g) =>
            formatTrace(
              `Game ${g.id}: ${g.seconds.toFixed(1)} s (${(g.seconds / PACE.scale / 60).toFixed(1)} min) from two players left to the end; ${TRACE_ALL ? "the whole match is recorded" : `moves are recorded from ${TRACE_ALIVE} players left`}; times count from the moment two were left`,
              roomTrace.get(g.id) ?? [],
              g.at,
              new Map(),
            ),
          )
          .join("\n\n");
        const withProduction = (s: number) => `${s.toFixed(1)} s (${(s / PACE.scale / 60).toFixed(1)} min)`;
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
        // The games ended and the players left per running game after 5, 10, 15 and 20 minutes (as the real pace counts them).
        const aliveSamples = series.filter((x) => x.running > 0);
        const milestones = (value: (x: (typeof series)[number]) => string) =>
          [5, 10, 15, 20]
            .map((minutes) => {
              const at = series.find((x) => x.seconds >= minutes * 60 * PACE.scale);
              return at ? `${value(at)} at ${minutes} min` : null;
            })
            .filter((x) => x !== null)
            .join(", ") || "the run was shorter than 5 minutes";
        const lines = [
          "",
          `Load report: ${TOTAL} match(es), ${MATCHES} at a time, x ${PLAYERS} players, seed ${SEED}`,
          `  games running at once:        ${MATCHES} wanted; reached after ${steadyFrom === 0 ? "never" : `${((steadyFrom - matchStart) / 1000).toFixed(0)} s`}; ${
            sampled.length === 0
              ? "no batch was launched after that, so there is nothing to sample"
              : `then, until the last batch was launched (${sampled.length} samples a second apart), min ${Math.min(...sampled)}, max ${Math.max(...sampled)}, average ${(sampled.reduce((a, n) => a + n, 0) / sampled.length).toFixed(1)}, below ${MATCHES} for ${sampled.filter((n) => n < MATCHES).length} of them`
          }`,
          `  time to play (all matches):   ${(playedMs / 1000).toFixed(1)} s`,
          `  games ended:                  ${milestones((x) => `${x.ended}`)}; first ended after ${(series.find((x) => x.ended > 0)?.seconds ?? 0).toFixed(0)} s`,
          `  players left per running game: ${milestones((x) => x.avgAlive.toFixed(1))}; average over the run ${(aliveSamples.reduce((a, x) => a + x.avgAlive, 0) / Math.max(1, aliveSamples.length)).toFixed(1)}, lowest ${Math.min(...aliveSamples.map((x) => x.avgAlive)).toFixed(1)}`,
          describeUsage(usage),
          `  messages received in total:   ${totalMessages} (${(totalMessages / clients.length).toFixed(0)} per player, ${(totalMessages / (playedMs / 1000)).toFixed(0)} per second)`,
          ...[...perType].sort((a, b) => b[1] - a[1]).map(([t, n]) => `    ${t.padEnd(16)} ${n}`),
          `  rounds resolved (per client): ${late.length}; lateness p50 ${percentile(late, 0.5)} ms, p95 ${percentile(late, 0.95)} ms, max ${late.at(-1)} ms`,
          `  trip arrival reached the player: ${arrivals.length} trips; lateness p50 ${percentile(arrivals, 0.5)} ms, p95 ${percentile(arrivals, 0.95)} ms, max ${arrivals.at(-1)} ms`,
          `  length of a match:            p50 ${percentile(matchSeconds, 0.5).toFixed(0)} s, p95 ${percentile(matchSeconds, 0.95).toFixed(0)} s, max ${matchSeconds.at(-1)?.toFixed(0)} s`,
          ...TRACKED_COUNTS.map(timeAtLine),
          `  test process timer lag:       p50 ${percentile(lags, 0.5).toFixed(0)} ms, p95 ${percentile(lags, 0.95).toFixed(0)} ms, max ${(lags.at(-1) ?? 0).toFixed(0)} ms (the bots' own load)`,
          `  per game, counted by the rooms (${summaries.length} matches, averaged):`,
          `    messages sent to players:     ${avg("wsSent")}   received from players (pings excluded): ${avg("wsReceived")}`,
          `    storage statements:           ${avg("storageStatements")}   rows read: ${avg("storageRowsRead")}   rows written: ${avg("storageRowsWritten")}`,
          `    trips ${avg("trips")}, duels ${avg("duels")}, rounds ${avg("rounds")}, ${avg("seconds")} s from creation to the end`,
          `  per game, D1 statements:      ${(d1Reads / TOTAL).toFixed(1)} reads, ${(d1Writes / TOTAL).toFixed(1)} writes (joins, match start, the result, leaving)`,
          `  results: ${resultsByRoom.map((r) => `${r.placements.length} placed, winner ${r.winnerId}`).join("; ")}`,
          usage ? `  report saved to:             ${reportPath(usage.file)}` : "",
          usage ? `  bot trace of the slowest games: ${tracePath(usage.file)}` : "",
          "",
        ];
        console.log(lines.join("\n"));
        saveReport(usage, lines.join("\n"));
        saveTrace(usage, traceText);

        // Rounds resolve close to their deadline, and the Worker did not crash or run out of resources.
        expect(late.length).toBeGreaterThan(0);
        expect(percentile(late, 0.95)).toBeLessThan(MAX_P95_LATE_MS);
        expect(server.logs()).not.toMatch(/Uncaught|Unhandled|exceeded|out of memory/i);
      },
      Math.ceil(TOTAL / MATCHES) * MATCH_TIMEOUT_MS + 120_000 + TOTAL * 10_000,
    );
  },
);
