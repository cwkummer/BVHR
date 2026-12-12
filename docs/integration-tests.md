# Integration tests

This document explains how the integration tests work, how to run them, how to write one, and how to debug a failure. It is written for a developer who has not seen them before. The test files and helpers live in `apps/server/integration/`.

## What they test and why

Unit tests check functions and classes on their own. The integration tests check the whole server together, the way the browser client uses it:

- a real **Worker** (the Hono HTTP API),
- the real **Durable Objects** (`Lobby` and `GameRoom`) with their SQLite storage,
- a real local **D1** database,
- real **HTTP and WebSocket** connections.

Nothing is mocked. A test signs in as a seeded user, queues in the lobby, is assigned to a match, opens a WebSocket, plays (travels, fights, flees, disconnects) and checks what the server told every player and what it saved in the database. Bugs that only show up when the pieces run together are what they are for: ticket checks, alarms, reconnects, forfeits, race conditions between players, and storage.

They need no network access, no secrets and no Google account. Session tokens are signed with a test secret, and your own `.wrangler` dev state is never touched.

## Running them

All commands run from the repository root.

```sh
# Everything, files in parallel. About 2 minutes.
bun run test:integration

# Fewer files at once, on a small machine (default 4)
INTEGRATION_JOBS=2 bun run test:integration

# Some files only (any number, paths relative to apps/server)
cd apps/server && sh scripts/run-integration.sh integration/lobby.integration.test.ts integration/match.integration.test.ts

# One file with plain bun test (this is the quickest way to iterate)
cd apps/server && bun test ./integration/lobby.integration.test.ts --timeout 120000

# One test in a file, by name
cd apps/server && bun test ./integration/match.integration.test.ts --timeout 120000 -t "last one standing"
```

Notes:

- The `--timeout 120000` matters. Bun's default test timeout is 5 seconds, which is too short for tests that wait for a match to finish.
- Starting a file takes several seconds before the first test runs: it migrates a database and boots `wrangler dev`.
- A full run is tuned for about four CPU cores. On a smaller machine lower `INTEGRATION_JOBS`, or timing-sensitive tests may fail for the wrong reason.
- `bun run test` (the unit tests) does **not** run these. `bun run test:do` (Durable Object tests under vitest) is separate too.

### How the full run works

`scripts/run-integration.sh` starts one `bun test` process per file, `INTEGRATION_JOBS` at a time. The slowest files are started first, so the whole run takes about as long as the slowest file. Each file's output is held until it finishes and then printed in one piece:

```
===== PASS (18 s) integration/api-and-protocol.integration.test.ts
 17 pass
 0 fail
 49 expect() calls
Ran 17 tests across 1 file. [18.52s]
```

A passing file prints a four-line summary. A failing file prints its whole output, then the script ends with `FAILED: <file>` and a non-zero exit status.

Files do not interfere with each other: each starts its own Worker on its own free port with its own database, so parallel runs are safe.

### Where they run besides your machine

- **CI** (`.github/workflows/ci.yml`): the "Integration tests" job runs `bun run test:integration` on every push, at the same time as the "Typecheck and unit tests" job. On `main`, it is skipped for a commit that already passed on a branch. See `docs/ci-scripts.md` for watching CI.
- **Deploys:** `bun run deploy:prod` runs them before it migrates the database or deploys.
- **Typecheck:** `bun run typecheck` also typechecks the integration files (`apps/server/tsconfig.test.json`).

## How a test file starts a server

Every test file boots its own server with `startServer()` in `support/server.ts`, in `beforeAll`, and stops it in `afterAll`. In order, `startServer` does this:

1. Creates a temporary directory for state (`/tmp/bhvr-it-*`).
2. Makes an empty `apps/client/dist` directory if it is missing, because `wrangler` refuses to start without its static-assets folder. Tests never request a static file.
3. Applies the D1 migrations to a fresh local database in that directory.
4. Inserts the users you pass in (the seeded players).
5. Picks a free port and starts `wrangler dev` on it, with test variables: a test `JWT_SECRET`, the pace timers (below), `MATCH_START_WAIT_SECONDS=1`, and `MATCH_ORDERED_START=1` (players start in buildings 0, 1, 2... in roster order instead of random ones, so tests can predict where everyone is).
6. Polls `/api/health` until the Worker answers (up to 90 seconds).
7. Returns a `TestServer` object.

`stop()` closes the database, kills `wrangler`, and deletes the temporary directory.

The `TestServer` gives you:

| Member                     | Use                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `baseUrl`, `wsUrl`         | Where the Worker listens.                                                                        |
| `token(userId)`            | A valid session token for a seeded user.                                                         |
| `wsTicket(userId, roomId)` | A valid WebSocket ticket, minted directly (the API only hands out a player's own).               |
| `db`                       | A read and write connection to the Worker's local D1 file, for assertions and for changing data. |
| `pid`                      | The `wrangler dev` process id.                                                                   |
| `logs()`                   | Recent Worker output (the last 400 chunks, or all with `keepAllLogs`).                           |
| `stop()`                   | Shuts everything down.                                                                           |

Options: `vars` overrides any Worker variable for that file, `pace` changes the timers, `keepAllLogs` keeps the full Worker log.

## Pace: why the tests are fast

The real game is slow: a trip step takes 5 seconds, a duel round 2.75 seconds, and a match can last 20 minutes. The tests run every timer at a tenth of its production length (`support/pace.ts`, `FAST_PACE`). The load tests use the same timers, so a number measured in one means the same in the other.

| Timer                                                        | Production | Tests                                                                       |
| ------------------------------------------------------------ | ---------- | --------------------------------------------------------------------------- |
| Trip step (`MATCH_TRAVEL_STEP_MS`)                           | 5 s        | 500 ms                                                                      |
| Duel round (`DUEL_ROUND_MS`)                                 | 2.75 s     | 275 ms                                                                      |
| Grace for a late choice (`DUEL_ACTION_GRACE_MS`)             | 250 ms     | 25 ms                                                                       |
| Trip announcement (`MATCH_TRIP_ANNOUNCE_MS`)                 | 1 s        | 100 ms                                                                      |
| Match limit (`MATCH_MAX_MINUTES`)                            | 20 min     | 20 min by default; `match-timeout` sets 1 min and the bot matches use 2 min |
| No-show forfeit (`MATCH_NO_SHOW_SECONDS`)                    | 30 s       | 3 s                                                                         |
| Absent forfeit (`MATCH_ABSENT_SECONDS`)                      | 60 s       | 6 s                                                                         |
| Client ping                                                  | 5 s        | 1 s                                                                         |
| Socket silence limit (`MATCH_SOCKET_SILENCE_MS`)             | 15 s       | 3 s                                                                         |
| Silence check (`MATCH_LIVENESS_CHECK_MS`)                    | 5 s        | 1 s                                                                         |
| Finalize retry (`MATCH_FINALIZE_RETRY_MS`)                   | 5 s        | 500 ms                                                                      |
| Lobby poll (client)                                          | 1 s        | 1 s                                                                         |
| Start wait for a not-full lobby (`MATCH_START_WAIT_SECONDS`) | 15 s       | 1 s                                                                         |

Some timers are not shrunk all the way, because a busy test process would otherwise get healthy sockets dropped or hit the rate limit:

- Ping, silence limit and silence check have floors of 1 s, 3 s and 1 s.
- The lobby poll stays at 1 s, because joins are limited to 120 a minute per user and no pace changes that.

When you add a timer to the server, scale it in `paceAt()` in `support/pace.ts` and pass it to the Worker in the variable list in `support/server.ts`. Otherwise the test server runs it at production speed.

## Seeded players and test isolation

You choose the users when you call `startServer`:

```ts
server = await startServer(ids.map((id) => ({ id, username: id[0].toUpperCase() + id.slice(1) })));
```

Rules that keep tests independent:

- **A player stays in their match until it ends.** A user who is in a match cannot join another. So each test uses its own users (`alice1`, `bob1`, `cara1` for the first test, `alice2`... for the second). A file therefore creates a list of users big enough for all its tests.
- **Each file has its own database.** Files never share users, rooms or state.
- **Close clients after every test.** The usual `afterEach` closes every client the test opened and waits 200 ms.
- **Gear** can be seeded (`weaponBonus`, `armorBonus`) or changed through `server.db`.

## Writing a test

Copy the shape of `match.integration.test.ts`. A minimal file:

```ts
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GameClient, sleep } from "./support/client";
import { startServer, type TestServer } from "./support/server";

let server: TestServer;
let clients: GameClient[] = [];
const track = <T extends GameClient>(c: T): T => (clients.push(c), c);

const ids = ["alice1", "bob1"];

beforeAll(async () => {
  server = await startServer(ids.map((id) => ({ id, username: id })));
}, 120_000); // booting wrangler can take a while

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await sleep(200);
});

afterAll(async () => {
  await server?.stop();
});

describe("a two player match", () => {
  test("a player who travels to another one starts a duel", async () => {
    const [a, b] = (await GameClient.joinMatch(server, ["alice1", "bob1"])).map(track);
    await b.travelTo(a.building!);
    await a.waitFor("BATTLE_STARTED");
  });
});
```

### The `GameClient` helper

`support/client.ts` has a scripted client that behaves like the browser. The most useful parts:

| Member                                                                         | What it does                                                                                                                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GameClient.joinMatch(server, userIds, statsById?)`                            | Queues all the players at once (they become one match) and returns their connected clients, in order. A match needs another player, so queue them together. |
| `GameClient.join(server, userId)`                                              | One player: polls `/api/join` like the real client until assigned, then connects.                                                                           |
| `connect(roomId, ticket, ...)`, `reconnect()`                                  | Open or reopen the socket.                                                                                                                                  |
| `travelTo(building)`                                                           | Sends a travel request and waits until the player has arrived.                                                                                              |
| `chooseAction(action)`                                                         | Chooses Attack, Defend or Flee in a duel.                                                                                                                   |
| `send(msg)`, `sendRaw(data)`                                                   | Send a protocol message, or raw junk to test bad input.                                                                                                     |
| `waitFor(type, pred?, timeoutMs?)`                                             | Waits for a server message of a type.                                                                                                                       |
| `all(type)`, `mark()`                                                          | Messages received so far, and a position to look at only what comes later.                                                                                  |
| `waitForChange`, `nextChange`                                                  | Wait until the client has taken in a new message.                                                                                                           |
| `waitForTrip(pred?)`, `tripAnnouncements()`                                    | Look at announced trips.                                                                                                                                    |
| `stopPinging()`                                                                | Goes silent to test the liveness checks.                                                                                                                    |
| `close(code)`                                                                  | Closes the socket.                                                                                                                                          |
| `self`, `battle`, `building`, `playersAlive`, `ended`, `gameOver`, `closeCode` | What the room last told this player.                                                                                                                        |

Other helpers in the same file: `post(server, path, userId, body?)` for HTTP calls as a user, `upgradeStatus(...)` for WebSocket upgrade results, `waitForMatch(...)`, `waitUntil(cond, timeoutMs, label)`, and `sleep(ms)`.

`support/battle-suite.ts` shares the setup of the three `battle-*` files: `useBattleServer()` registers the hooks, and its `joinTogether` and `meet` helpers put players in a match or walk one into the other's building.

### Guidelines

- **Wait for events, do not sleep for a guessed time.** Use `waitFor`, `waitUntil` and `waitForChange`. A fixed `sleep` is either too short (flaky) or too long (slow).
- **Always give a timeout and a label** to `waitUntil`, so a failure says what never happened.
- **Assert on both sides:** what the players were told, and what the database holds (`server.db.query(...)`).
- **Use a fresh set of users for each test**, as above.
- **Do not depend on where players start in production** (spread evenly, a random player on each spot). Tests start with `MATCH_ORDERED_START=1`, so player 1 is in building 0, player 2 in building 1, and so on.
- **Override a timer for one file** with `startServer(users, { vars: { DUEL_ROUND_MS: "800" } })` when a scripted client needs more time in a round (the battle files do this).
- **Mind the slow close detection in Bun.** Bun's WebSocket client reports a server-initiated close after about 10 seconds (Chromium: about 2 seconds), so tests that wait for a close code allow for that.
- **Keep files reasonably short.** A file's time is the sum of its tests, and the whole run is about as long as the slowest file.

### Adding a new file

1. Create `apps/server/integration/<name>.integration.test.ts`. The `.integration.test.ts` ending is what the runner looks for.
2. Run it alone with `bun test` until it passes.
3. Optionally add it to `SLOWEST_FIRST` in `scripts/run-integration.sh` if it is one of the slowest, so it starts first.
4. Add a row to the table of test files in this document.
5. Run lint, typecheck and the full suite.

## The test files

Times are from a full run on a four-core machine (they vary by a few seconds).

| File                 | Time      | Covers                                                                                                |
| -------------------- | --------- | ----------------------------------------------------------------------------------------------------- |
| `match-timeout`      | 65 s      | A match nobody finishes ends at its time limit, survivors share first place.                          |
| `bots-match`         | 45 s      | Two matches of four scripted bots played to the end.                                                  |
| `forfeit`            | 43 s      | A player who never connects, goes silent or stays away is eliminated; one who returns in time is not. |
| `battle-rounds`      | 33 s      | Pairing in a building, chosen stats, live rounds, default Attack, late choices, the grace period.     |
| `battle-fleeing`     | 32 s      | Fleeing, dropping out of and resuming a duel.                                                         |
| `lobby`              | 28 s      | Queueing, stats on join, leaving the queue, start countdown, fixed rosters, players who stop polling. |
| `travel`             | 26 s      | Starting buildings, trip timing and visibility, reconnecting during a trip.                           |
| `battle-rematch`     | 23 s      | The loser is out, the winner fights on, a player who fled can be fought again.                        |
| `api-and-protocol`   | 18 s      | Bad input to the HTTP API and the WebSocket, what a connected player may send.                        |
| `match`              | 18 s      | Elimination, no spectating, the last player winning, results, the room wiping itself.                 |
| `connection`         | 15 s      | Auth failures, the WebSocket upgrade, roster messages, second-tab takeover.                           |
| `trip-announcements` | 11 s      | Batched trip announcements and what bystanders can know.                                              |
| `rate-limit`         | 6 s       | 429 with `Retry-After`, per-client and per-user buckets.                                              |
| `usage-log`          | 2 s       | The CPU and memory log used by the load tests.                                                        |
| `bot-moves`          | under 1 s | Pure bot movement and hunting rules. It needs no server.                                              |
| `bot-trace`          | under 1 s | How the load test's bot trace is written. It needs no server.                                         |

Not covered: a real D1 outage on Cloudflare and real Google sign-in.

## Debugging a failure

1. **Read the failing file's whole output.** `run-integration.sh` prints it in full for a failed file. The first error is usually the cause, and later ones follow from it.
2. **Run that file alone.** `cd apps/server && bun test ./integration/<file> --timeout 120000`. If it passes alone but fails in the full run, suspect load: lower `INTEGRATION_JOBS`.
3. **Run one test** with `-t "part of the name"`.
4. **Look at the Worker's own log.** `server.logs()` returns recent output. Print it from a failing test (`console.log(server.logs())`), or pass `keepAllLogs: true` to `startServer` to keep everything.
5. **Look at the database.** `server.db.query("SELECT ...").all()` shows `users`, `matches` and the stored results at the moment of failure.
6. **Check the usual causes:**
   - A timer added to the server but not scaled in `support/pace.ts` (it runs at production speed in tests).
   - Two tests sharing a user, so the second finds the player still in a match.
   - A fixed `sleep` that is too short on a slow machine.
   - A client that was not closed, so the next test sees its messages.
7. **Everything stopped at once mid-test?** A file under `apps/server/src/` or `shared/` was probably saved during the run. `wrangler dev` reloads the Worker on any source change, which restarts every room. Do not edit those files while tests run.
8. **A boot failure** (`wrangler dev did not become healthy in time` or `exited early`) includes the Worker's output. Common causes are a stale `wrangler` process using resources, a port clash, or running out of memory with too many files at once.

## Related documents

- `apps/server/integration/README.md`: a short pointer to these documents.
- `docs/ci-scripts.md`: watching CI after a push.
- `docs/load-tests.md`: the load tests, which reuse the same server, bots and pace.
