/**
 * Load test: whole matches of up to 20 players played to the end by scripted bots against a real local Worker.
 *
 * It is NOT part of `bun run test:integration` (the runner only picks up integration/*.integration.test.ts) and
 * does nothing unless `LOAD_TEST=1` is set. Run it with `bun run test:load`. Settings (environment variables):
 *
 *   LOAD_PLAYERS   players per match, 2 to 20 (default 20: an 80-building map)
 *   LOAD_MATCHES   matches played at the same time, 1 to 10 (default 1)
 *   LOAD_SEED      seed for the bots' choices (default 1), to repeat a run
 *
 * The bots travel (mostly between a few busy buildings, so that duels happen), fight (one choice in ten is Flee),
 * and a few of them drop their connection and come back. The test checks that every match ends with everyone
 * placed once, that nothing closes a socket unexpectedly, that no round resolves far later than its deadline and
 * that the Worker logs no crash, then prints a report. Numbers from a local run only compare one change with
 * another: they say little about Cloudflare's real latency.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildingMapOfSize } from "shared/building-map";
import { DUEL_CONFIG } from "shared/duel-config";
import { CLOSE_ELIMINATED, CLOSE_MATCH_OVER, type MatchResults, type ServerMessage } from "shared/protocol";
import { seededRandom } from "../../src/duel/random";
import { GameClient, sleep, waitUntil } from "../support/client";
import { startServer, type TestServer } from "../support/server";

const enabled = process.env.LOAD_TEST === "1";
const intEnv = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const PLAYERS = intEnv("LOAD_PLAYERS", 20, 2, 20);
const MATCHES = intEnv("LOAD_MATCHES", 1, 1, 10);
const SEED = intEnv("LOAD_SEED", 1, 1, 2 ** 31);

/** Fast pacing, so a whole match takes minutes at most. */
const STEP_MS = 100;
const ROUND_MS = 400;
/** The match must be over by then. */
const MATCH_TIMEOUT_MS = 8 * 60_000;
/** A round may resolve this much later than its deadline plus the grace period (the 95th percentile). */
const MAX_P95_LATE_MS = 1_000;
/** Bots that drop their connection once and reconnect. */
const DROPPERS = Math.min(3, PLAYERS - 1);

const users = Array.from({ length: PLAYERS * MATCHES }, (_, n) => ({ id: `load${n}`, username: `Load${n}` }));
let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  if (!enabled) return;
  server = await startServer(users, {
    vars: {
      MATCH_ORDERED_START: "0",
      MATCH_TRAVEL_STEP_MS: String(STEP_MS),
      DUEL_ROUND_MS: String(ROUND_MS),
      // A match starts the moment its whole roster has queued, and the roster is never split.
      MATCH_MIN_PLAYERS: String(PLAYERS),
      MATCH_MAX_PLAYERS: String(PLAYERS),
      MATCH_START_WAIT_SECONDS: "30",
      MATCH_MAX_MINUTES: "20",
    },
  });
}, 180_000);
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

const finished = (c: GameClient) => c.all("ELIMINATED").length > 0 || c.all("GAME_OVER").length > 0;

/** One bot: travels, fights, and drops once if it is a dropper. Runs until the player is out or the match is over. */
async function play(c: GameClient, buildings: number, seed: number, drops: boolean, matchStart: number) {
  const rng = seededRandom(seed);
  const pick = () => {
    const hot = Math.min(6, buildings); // most trips go to a few busy buildings, so players meet
    return rng.nextInt(10) < 7 ? rng.nextInt(hot) : rng.nextInt(buildings);
  };
  const dropAt = matchStart + 3_000 + rng.nextInt(5_000);
  let dropped = !drops;
  let lastRound = "";
  while (!finished(c) && Date.now() - matchStart < MATCH_TIMEOUT_MS) {
    if (!c.isOpen) {
      await sleep(50);
      continue;
    }
    if (!dropped && Date.now() > dropAt) {
      dropped = true;
      await c.close();
      await sleep(1_500);
      await c.reconnect().catch(() => {}); // fails if the player was eliminated meanwhile
      continue;
    }
    const battle = c.battle;
    if (battle) {
      const key = `${battle.id}:${battle.round}`;
      if (key !== lastRound) {
        lastRound = key;
        c.chooseAction(rng.nextInt(10) === 0 ? "FLEE" : "ATTACK");
      }
      await sleep(30);
      continue;
    }
    const here = c.building;
    if (here === null) {
      await sleep(30);
      continue;
    }
    await sleep(rng.nextInt(600)); // wait in the building a little: somebody may arrive and fight
    if (c.battle || c.building !== here) continue;
    let to = pick();
    if (to === here) to = (to + 1) % buildings;
    c.send({ type: "TRAVEL", to });
    await waitUntil(() => c.building !== here || c.battle !== null || finished(c), 3_000, "the trip to start").catch(
      () => {},
    );
  }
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

describe.skipIf(!enabled)(`load: ${MATCHES} match(es) of ${PLAYERS} players, played to the end`, () => {
  test(
    "every match ends with everyone placed once, no unexpected closes and on-time rounds",
    async () => {
      const started = Date.now();
      clients.push(
        ...(await GameClient.joinMatch(
          server,
          users.map((u) => u.id),
        )),
      );
      const joined = Date.now() - started;

      const rooms = new Map<string, GameClient[]>();
      for (const c of clients) rooms.set(c.roomId, [...(rooms.get(c.roomId) ?? []), c]);
      expect([...rooms.values()].map((r) => r.length)).toEqual(Array(MATCHES).fill(PLAYERS));

      const matchStart = Date.now();
      const bots = [...rooms.values()].flatMap((room, r) => {
        const buildings = buildingMapOfSize(room[0].all("SYNC_STATE")[0].match.buildingCount).count;
        return room.map((c, i) => play(c, buildings, SEED * 1000 + r * 100 + i, i < DROPPERS, matchStart));
      });
      await Promise.all(bots);
      const playedMs = Date.now() - matchStart;

      // Every match produced one set of results, with every player placed once and a single winner.
      const resultsByRoom: MatchResults[] = [];
      for (const [room, members] of rooms) {
        const over = members.flatMap((c) => c.all("GAME_OVER"))[0];
        expect(over, `match ${room} to finish`).toBeDefined();
        const { results } = over;
        resultsByRoom.push(results);
        expect(results.endedBy).toBe("last_standing");
        expect(results.placements).toHaveLength(PLAYERS);
        expect(new Set(results.placements.map((p) => p.playerId)).size).toBe(PLAYERS);
        expect(results.placements.filter((p) => p.place === 1)).toHaveLength(1);
        expect(results.winnerId).not.toBeNull();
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
          MATCHES,
        30_000,
        "every match to be recorded as finished",
      );

      // No socket was closed by anything but a duel loss, the end of the match, or the bot's own drop.
      const closes = clients.map((c) => c.closeCode).filter((code) => code !== null);
      const unexpected = closes.filter((code) => ![1000, CLOSE_ELIMINATED, CLOSE_MATCH_OVER].includes(code as number));
      expect(unexpected).toEqual([]);

      // Rounds resolve close to their deadline.
      const late = clients.flatMap(roundLateness).sort((a, b) => a - b);
      expect(late.length).toBeGreaterThan(0);
      expect(percentile(late, 0.95)).toBeLessThan(MAX_P95_LATE_MS);

      // The Worker did not crash or run out of resources.
      expect(server.logs()).not.toMatch(/Uncaught|Unhandled|exceeded|out of memory/i);

      // The report.
      const perType = new Map<string, number>();
      for (const c of clients) for (const m of c.messages) perType.set(m.type, (perType.get(m.type) ?? 0) + 1);
      const totalMessages = [...perType.values()].reduce((a, b) => a + b, 0);
      const lines = [
        "",
        `Load report: ${MATCHES} match(es) x ${PLAYERS} players, seed ${SEED}`,
        `  time to queue and join:       ${joined} ms`,
        `  time to play (all matches):   ${(playedMs / 1000).toFixed(1)} s`,
        `  messages received in total:   ${totalMessages} (${(totalMessages / clients.length).toFixed(0)} per player, ${(totalMessages / (playedMs / 1000)).toFixed(0)} per second)`,
        ...[...perType].sort((a, b) => b[1] - a[1]).map(([t, n]) => `    ${t.padEnd(16)} ${n}`),
        `  rounds resolved (per client): ${late.length}; lateness p50 ${percentile(late, 0.5)} ms, p95 ${percentile(late, 0.95)} ms, max ${late.at(-1)} ms`,
        `  results: ${resultsByRoom.map((r) => `${r.placements.length} placed, winner ${r.winnerId}`).join("; ")}`,
        "",
      ];
      console.log(lines.join("\n"));
    },
    MATCH_TIMEOUT_MS + 120_000,
  );
});
