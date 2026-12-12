/**
 * Load test: a crowd queueing for matches at once, against a real local Worker.
 *
 * Each bot behaves like the real client while it waits in the lobby: its first `/api/join` carries the stats it chose,
 * and then it polls `/api/join` every second until it is assigned to a match (it never opens a game socket: this test
 * is about the lobby, the account reads and D1). Like the other load test it is off unless `LOAD_TEST=1` is set and it is
 * not part of `bun run test:integration`. Run it with `bun run test:load lobby`. Settings (environment variables):
 *
 *   LOAD_QUEUE     players queueing, 2 to 1000 (default 300)
 *   LOAD_ARRIVAL   seconds over which they arrive, 0 for all at once (default 10)
 *   LOAD_SEED      seed for arrival times (default 1)
 *   LOAD_START_WAIT  seconds the lobby waits before starting a match that is not full (default 3); with fewer than 20
 *                  players queued this is how long they all wait and poll
 *   LOAD_MAX_P95_MS  the 95th-percentile request time the test accepts (default 2000)
 *   LOAD_LOG       the file that gets a line each second with the polls made and the Worker's CPU and memory (default
 *                  load-logs/lobby-<date and time>.log, ignored by git; "off" for none)
 *
 * It checks that nobody is lost or put in two matches, that no request fails or is rate-limited, that D1 agrees with
 * what the players were told and that requests stay fast, then prints a report. Local numbers only compare one change
 * with another: they say little about Cloudflare's real latency.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { seededRandom } from "../../src/duel/random";
import { DEFAULT_STATS, sleep } from "../support/client";
import { startServer, type TestServer } from "../support/server";
import { describeUsage, reportPath, saveReport, startUsageLog } from "../support/usage-log";

const SERVER_DIR = resolve(import.meta.dir, "../..");
const enabled = process.env.LOAD_TEST === "1";
const intEnv = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const QUEUE = intEnv("LOAD_QUEUE", 300, 2, 1000);
const ARRIVAL_S = intEnv("LOAD_ARRIVAL", 10, 0, 600);
const SEED = intEnv("LOAD_SEED", 1, 1, 2 ** 31);

const MAX_PLAYERS = 20;
const START_WAIT_S = intEnv("LOAD_START_WAIT", 3, 1, 600);
/** Every poll may take this long (95th percentile) on a local Worker. */
const MAX_P95_REQUEST_MS = intEnv("LOAD_MAX_P95_MS", 2_000, 1, 600_000);
/** Everyone must be matched by this long after arriving (the wait for a countdown plus a little). */
const MATCH_DEADLINE_MS = (ARRIVAL_S + START_WAIT_S + 20) * 1000;

const users = Array.from({ length: QUEUE }, (_, n) => ({ id: `lq${n}`, username: `Lq${n}` }));
let server: TestServer;

beforeAll(async () => {
  if (!enabled) return;
  server = await startServer(users, {
    vars: {
      MATCH_MAX_PLAYERS: String(MAX_PLAYERS),
      MATCH_TRIP_ANNOUNCE_MS: "1000", // as in production (the integration server default is shorter)
      MATCH_MIN_PLAYERS: "2",
      MATCH_START_WAIT_SECONDS: String(START_WAIT_S),
    },
  });
}, 180_000);
afterAll(async () => {
  await server?.stop();
});

type Outcome = {
  userId: string;
  roomId: string | null;
  /** From the bot's first request until it was told its match (ms). */
  waitedMs: number | null;
  polls: number;
};
type Sample = { ms: number; status: number | "network" };

const percentile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

describe.skipIf(!enabled)(`load: ${QUEUE} players queueing over ${ARRIVAL_S} s`, () => {
  test(
    "everyone is matched once, nothing fails and polls stay fast",
    async () => {
      const rng = seededRandom(SEED);
      const samples: Sample[] = [];
      const tokens = new Map<string, string>();
      for (const u of users) tokens.set(u.id, await server.token(u.id));

      const request = async (userId: string, body?: unknown) => {
        const started = performance.now();
        try {
          const res = await fetch(`${server.baseUrl}/api/join`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tokens.get(userId)}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = (await res.json().catch(() => null)) as { status?: string; roomId?: string } | null;
          samples.push({ ms: performance.now() - started, status: res.status });
          return { status: res.status, json };
        } catch {
          samples.push({ ms: performance.now() - started, status: "network" });
          return { status: 0, json: null };
        }
      };

      const usageLog = startUsageLog({
        testName: "lobby",
        serverDir: SERVER_DIR,
        serverPid: server.pid,
        columns: ["requests", "failed"],
        extra: () => [samples.length, samples.filter((s) => s.status !== 200).length],
      });
      const t0 = Date.now();
      let done = false;
      const bot = async (userId: string, arrivesAfterMs: number): Promise<Outcome> => {
        await sleep(arrivesAfterMs);
        const began = Date.now();
        let polls = 0;
        let body: unknown = DEFAULT_STATS; // the first call chooses the stats; the polls after it carry no body
        while (!done && Date.now() - began < MATCH_DEADLINE_MS) {
          const res = await request(userId, body);
          polls++;
          if (res.status === 200) body = undefined;
          if (res.json?.status === "match") {
            return { userId, roomId: res.json.roomId ?? null, waitedMs: Date.now() - began, polls };
          }
          await sleep(1_000);
        }
        return { userId, roomId: null, waitedMs: null, polls };
      };

      const outcomes = await Promise.all(
        users.map((u) => bot(u.id, ARRIVAL_S === 0 ? 0 : Math.floor(rng.nextInt(ARRIVAL_S * 1000)))),
      );
      done = true;
      const usage = usageLog.stop();
      const totalMs = Date.now() - t0;

      // A single player left over (the remainder is 1) can never start a match: that is the only acceptable loss.
      const matched = outcomes.filter((o) => o.roomId !== null);
      const unmatched = outcomes.filter((o) => o.roomId === null);
      expect(unmatched.length).toBeLessThanOrEqual(1);
      expect(matched.length).toBeGreaterThanOrEqual(QUEUE - 1);

      // Nobody is in two matches and no match is larger than the maximum or smaller than the minimum.
      const rooms = new Map<string, string[]>();
      for (const o of matched) rooms.set(o.roomId!, [...(rooms.get(o.roomId!) ?? []), o.userId]);
      for (const [room, members] of rooms) {
        expect(members.length, `size of match ${room}`).toBeGreaterThanOrEqual(2);
        expect(members.length, `size of match ${room}`).toBeLessThanOrEqual(MAX_PLAYERS);
      }
      expect(new Set(matched.map((o) => o.userId)).size).toBe(matched.length);

      // D1 holds exactly what the players were told.
      const assigned = server.db.query("SELECT COUNT(*) AS n FROM users WHERE match_id IS NOT NULL").get() as {
        n: number;
      };
      expect(assigned.n).toBe(matched.length);
      const recorded = server.db.query("SELECT COUNT(*) AS n FROM matches").get() as { n: number };
      expect(recorded.n).toBe(rooms.size);

      const bad = samples.filter((s) => s.status !== 200);
      const times = samples.map((s) => s.ms).sort((a, b) => a - b);
      const waits = matched.map((o) => o.waitedMs!).sort((a, b) => a - b);
      const sizes = [...rooms.values()].map((m) => m.length);
      const bySize = new Map<number, number>();
      for (const s of sizes) bySize.set(s, (bySize.get(s) ?? 0) + 1);
      const report = [
        "",
        `Lobby load report: ${QUEUE} players over ${ARRIVAL_S} s, seed ${SEED}`,
        `  total time:                  ${(totalMs / 1000).toFixed(1)} s`,
        describeUsage(usage),
        `  requests:                    ${samples.length} (${(samples.length / (totalMs / 1000)).toFixed(0)} per second), ${bad.length} failed`,
        `  request time:                p50 ${percentile(times, 0.5).toFixed(0)} ms, p95 ${percentile(times, 0.95).toFixed(0)} ms, p99 ${percentile(times, 0.99).toFixed(0)} ms, max ${(times.at(-1) ?? 0).toFixed(0)} ms`,
        `  time to be matched:          p50 ${percentile(waits, 0.5)} ms, p95 ${percentile(waits, 0.95)} ms, max ${waits.at(-1)} ms`,
        `  matches made:                ${rooms.size} (sizes: ${[...bySize]
          .sort((a, b) => b[0] - a[0])
          .map(([s, n]) => `${n} x ${s}`)
          .join(", ")})`,
        `  players never matched:       ${unmatched.length}`,
        usage ? `  report saved to:             ${reportPath(usage.file)}` : "",
        "",
      ].join("\n");
      console.log(report);
      saveReport(usage, report);

      // Nothing failed or was rate-limited, and polls were quick.
      expect(bad.map((s) => s.status)).toEqual([]);
      expect(percentile(times, 0.95)).toBeLessThan(MAX_P95_REQUEST_MS);
      expect(server.logs()).not.toMatch(/Uncaught|Unhandled|exceeded|out of memory/i);
    },
    MATCH_DEADLINE_MS + 180_000,
  );
});
