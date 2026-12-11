/**
 * The scripted bots play small matches to their end against a real Worker, with the same server settings and the same
 * runner (`support/bot-matches.ts`) as the load test, at the suite's pace: every player is placed once, nothing closes
 * a socket that should not be closed, and the bots, including the ones that drop their connection and come back, keep
 * playing until their match is over. Two matches run at once. The matches have the shortest time limit (one minute),
 * so it is slow; it has its own server.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  botServerVars,
  botUsers,
  expectMatchesFinished,
  startBotMatches,
  unexpectedCloseCodes,
} from "./support/bot-matches";
import type { GameClient } from "./support/client";
import { FAST_PACE } from "./support/pace";
import { startServer, type TestServer } from "./support/server";

const PLAYERS = 4;
const MATCHES = 2;
const users = botUsers(PLAYERS * MATCHES, "bot");
let server: TestServer;
const clients: GameClient[] = [];

beforeAll(async () => {
  server = await startServer(users, {
    pace: FAST_PACE,
    vars: botServerVars({ pace: FAST_PACE, players: PLAYERS, matchMinutes: 1 }),
  });
}, 120_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await server?.stop();
});

describe("scripted bots", () => {
  test("matches played by bots end with everyone placed once, and every socket closed for a good reason", async () => {
    const run = startBotMatches({
      server,
      pace: FAST_PACE,
      users,
      players: PLAYERS,
      matches: MATCHES,
      total: MATCHES,
      lead: 0,
      leaveWhenOut: true,
      seed: 100,
      droppers: 1,
      clients,
    });
    await run.done; // every bot noticed that its match was over and stopped
    run.stop();

    expect([...run.rooms.values()].map((members) => members.length)).toEqual([PLAYERS, PLAYERS]);
    expectMatchesFinished(run.rooms, PLAYERS, ["last_standing", "time_limit"]);
    expect(clients.flatMap((c) => c.tripAnnouncements()).length).toBeGreaterThan(0); // the bots did travel
    expect(unexpectedCloseCodes(clients)).toEqual([]);
  }, 120_000);
});
