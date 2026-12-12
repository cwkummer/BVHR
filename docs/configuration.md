# Configuration

Everything the Worker and the client read from their environment, with defaults and allowed values. None of the optional variables is set in `apps/server/wrangler.jsonc`: the defaults live in code, so a deployment runs the real game unless someone overrides a value on purpose. Tests and load tests set them through `startServer` (see [integration-tests.md](integration-tests.md)).

## Secrets

| Name               | Where                                                                | What                                                                                                                                |
| ------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`       | `apps/server/.dev.vars` locally, `wrangler secret put` when deployed | Signs session JWTs and WebSocket tickets. At least 32 characters; the Worker refuses to issue tokens with a shorter or missing one. |
| `GOOGLE_CLIENT_ID` | the same                                                             | The Google OAuth client id that ID tokens must be issued for.                                                                       |

Never commit either. `.dev.vars` is git-ignored.

## Client build

| Name                    | Where                                                     | What                                                                                                                      |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `VITE_GOOGLE_CLIENT_ID` | `apps/client/.env.local`, or the environment of the build | The same Google client id, compiled into the bundle. Without it the sign-in screen shows "Missing VITE_GOOGLE_CLIENT_ID". |

## Match settings (`MATCH_*`)

Read by `matchConfigFromEnv` in `apps/server/src/match-config.ts`. Each must be a whole number in its range; anything missing, empty or out of range falls back to the default, so a typo never breaks a deployment, it is just ignored.

| Variable                     | Default | Range           | What                                                                                                                                     |
| ---------------------------- | ------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `MATCH_MAX_PLAYERS`          | 20      | 2 to 20         | Most players in a match. A full queue starts a match at once.                                                                            |
| `MATCH_MIN_PLAYERS`          | 2       | 2 to 20         | Fewest players that may start a match. Never above the maximum.                                                                          |
| `MATCH_START_WAIT_SECONDS`   | 15      | 0 to 3600       | The lobby countdown once the minimum is queued.                                                                                          |
| `MATCH_MAX_MINUTES`          | 20      | 1 to 1440       | The match time limit; when it runs out the survivors share first place.                                                                  |
| `MATCH_NO_SHOW_SECONDS`      | 30      | 1 to 3600       | A roster player who never connects forfeits this long after the start.                                                                   |
| `MATCH_ABSENT_SECONDS`       | 60      | 1 to 3600       | A player who drops forfeits after being away this long.                                                                                  |
| `MATCH_SOCKET_SILENCE_MS`    | 15000   | 200 to 300000   | A socket silent this long (no ping) is closed and its player counted as away.                                                            |
| `MATCH_LIVENESS_CHECK_MS`    | 5000    | 50 to 60000     | How often the room looks for silent sockets while any are open.                                                                          |
| `MATCH_FINALIZE_RETRY_MS`    | 5000    | 50 to 60000     | How long a finished match waits before trying again to record its result in D1.                                                          |
| `MATCH_TRAVEL_STEP_MS`       | 5000    | 10 to 60000     | One step of a trip.                                                                                                                      |
| `MATCH_TRIP_ANNOUNCE_MS`     | 1000    | 0 to 60000      | Trips are announced in batches this often; 0 announces each at once.                                                                     |
| `MATCH_ALARM_TICK_MS`        | 0 (off) | 0 to 5000       | Rounds the room's alarm up to the next multiple, so events in one tick share an alarm. Off by default; see [decisions.md](decisions.md). |
| `MATCH_BUILDINGS_PER_PLAYER` | 4       | 1 to 8          | Buildings on the map for each player. A test setting; the game uses 4.                                                                   |
| `MATCH_ORDERED_START`        | off     | `1` turns it on | Test knob: players start in buildings 0, 1, 2… in roster order instead of spread evenly across the map.                                  |

## Duel timing (`DUEL_*`)

Read by `duelConfigFromEnv` in `apps/server/src/room/duels.ts`. Each is checked on its own; anything invalid keeps the default.

| Variable               | Default | Range       | What                                                                                      |
| ---------------------- | ------- | ----------- | ----------------------------------------------------------------------------------------- |
| `DUEL_ROUND_MS`        | 2750    | 50 to 60000 | The length of a duel round.                                                               |
| `DUEL_ACTION_GRACE_MS` | 250     | 0 to 5000   | How long after the round's end a late choice still counts. 0 means late choices never do. |

The other duel numbers (stat arrays, damage, hit points) are in `shared/duel-config.ts` and are not configurable per deployment.

## Diagnostics

| Variable      | Default | What                                                                                                                                                                                                                                                |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MATCH_STATS` | off     | `1` makes each room log one `[match-stats]` line when its match ends (messages, storage rows, trips, duels, rounds) and every D1 statement log `[d1] read` or `[d1] write`. The full-match load test turns it on. It changes nothing the game does. |

## Bindings in `wrangler.jsonc`

| Binding          | What                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`             | The global D1 database (`rpg-global-db-dev`, or `rpg-global-db-prod` with `--env prod`).                                                            |
| `GAME_ROOM`      | The `GameRoom` Durable Object namespace: one object per match.                                                                                      |
| `LOBBY`          | The `Lobby` Durable Object namespace: one object per region.                                                                                        |
| `AUTH_LIMITER`   | Sign-in rate limit per client IP: 10 a minute.                                                                                                      |
| `TICKET_LIMITER` | Rate limit per user and route, 120 a minute each, for joining (the lobby is polled once a second), renaming, leaving the queue and leaving a match. |

Rate-limit bindings are not inherited by environments, so the `prod` section repeats them with its own `namespace_id`s. Both limiters fail open: if the limiter itself errors, the request is allowed.

## Where the test settings come from

The integration and load tests start the Worker with shortened timers, from `apps/server/integration/support/pace.ts`. The fast pace is a tenth of production with floors on timers that would break below them. When you add a timer to the server, give it a variable here, scale it in `paceAt` and pass it through `startServer`, or the tests will run it at production speed. The load-test settings (`LOAD_*`) are in [load-tests.md](load-tests.md).
