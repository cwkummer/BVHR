# Integration tests

These tests drive a **real** Worker, `GameRoom` Durable Object and local D1 over HTTP and WebSockets, the
same way the browser client does. Each test file boots its own `wrangler dev` against a throwaway database, with every timer at a tenth of
its production length (`support/pace.ts`, set in `support/server.ts`): 275 ms duel rounds (`DUEL_ROUND_MS`) with a 25 ms grace period for late
choices (`DUEL_ACTION_GRACE_MS`), 500 ms trip steps, trips announced after 100 ms, forfeit after 3 s without connecting or 6 s away, and clients that ping every second to a room that checks every second and drops a socket silent for 3 s (`MATCH_LIVENESS_CHECK_MS`, `MATCH_SOCKET_SILENCE_MS`; the ping, the check and the limit are not a tenth of production's 5 s and 15 s, which would leave too little margin). A client polls the lobby every second at that pace, as in production, not every 100 ms: joins are limited to 120 a minute per user, which no pace changes. The load test's fast pace uses the same timers. Each test file starts from an empty database, never touches your `.wrangler` dev state, and needs
no network access, secrets or Google account (session tokens are signed with a test secret).

```
bun run test:integration                                   # everything, files in parallel (about 2 minutes)
INTEGRATION_JOBS=2 bun run test:integration                # fewer files at once, on a small machine
cd apps/server && bun test ./integration/lobby.integration.test.ts --timeout 120000   # one file
```

`bun run test:integration` runs the files in parallel (`scripts/run-integration.sh`, 4 at a time, slowest first), so a full run takes about as long as the slowest file. Each file's output is printed when it finishes.

These also run in CI (`.github/workflows/ci.yml`) on every push, in parallel with typecheck and the unit tests, and
`bun run deploy:prod` runs them before it migrates or deploys anything.

| File               | Covers                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `connection`       | auth failures, the WebSocket upgrade (tickets bound to one match, roster-only access, forged identity header), roster messages, leaving and returning to the same match, second-tab takeover                                                     |
| `lobby`            | queueing, stats chosen on each lobby join (`choose_stats`, invalid stats refused), leaving the queue, the start countdown, a full queue starting at once, fixed rosters, players who stop polling (3 players per match, 4 s wait on this server) |
| `match`            | elimination and no spectating, the last player standing winning, results, "Back to lobby", the room wiping itself, a dropped player fighting on with the default Attack and staying on the map                                                   |
| `travel`           | random distinct starting buildings, trip timing and visibility (travellers only, no leaks to bystanders), diagonal steps, reconnecting during a trip, fighting a dropped player                                                                  |
| `match-timeout`    | a match nobody finishes ends at its time limit with the survivors sharing first place (takes about a minute)                                                                                                                                     |
| `battle-rounds`    | pairing in a building, the stats chosen for the game, live rounds (default Attack when nobody chooses, last choice counts, late choices ignored), the grace period, no rewards                                                                   |
| `battle-fleeing`   | fleeing (no attack that round, still hit, nobody eliminated, both may flee), dropping out of and resuming a duel                                                                                                                                 |
| `battle-rematch`   | rematch rules: the loser is out, the winner fights on, a player who fled can be fought again                                                                                                                                                     |
| `api-and-protocol` | bad input to the HTTP API and the WebSocket (sign-in and join bodies, unknown users, junk frames, floods), what a connected player can send (travel only from a building, not mid-duel or mid-trip), dangling match assignments                  |
| `forfeit`          | a player who never connects, a silent connection, or drops and stays away, is eliminated and the match ends; a player who returns in time is not (limits shortened to 4 s and 6 s)                                                               |
| `rate-limit`       | sign-in, join and leave-match limits: 429 with `Retry-After`, per-client and per-user buckets                                                                                                                                                    |
| `usage-log`        | the load tests' CPU and memory log (`support/usage-log.ts`): reading `/proc`, a process and its children, `LOAD_LOG`, one line a second                                                                                                          |

The three `battle-*` files share their setup in `support/battle-suite.ts`.

`support/client.ts` has a small scripted `GameClient` (queue and join a match, travel to a building, wait for a message) that new tests can reuse.

Not covered: a real D1 outage on Cloudflare and real Google sign-in.

Note: Bun's WebSocket client reports a server-initiated close only after about 10 seconds (Chromium: about
2 seconds), so close-code assertions wait longer than a browser would.
