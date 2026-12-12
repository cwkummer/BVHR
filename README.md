# BHVR Edge RPG

A multiplayer 2D RPG that runs entirely on Cloudflare's edge. Players sign in with Google and wait in a
regional lobby until enough players have queued. They are then put into a match with a fixed roster, travel
between the buildings of a shared map and fight automatic duels when two of them are inside the same building. Whoever loses a duel is
out (there is no spectating), and the last player standing wins.

- **Client:** React 19 and Tailwind CSS 4, bundled with Vite
- **Server:** a Cloudflare Worker (Hono) and one `Lobby` Durable Object per region and one `GameRoom` Durable Object per match
- **Data:** D1 for accounts and match results, plus each room's own Durable Object SQLite, both through Drizzle
- **Tooling:** Bun workspaces, TypeScript project references, `bun test`, Biome (lint and format), Wrangler and GitHub Actions

---

## Documentation

This README describes the system and how to run it. The detail lives in `docs/`:

| Document                                                 | What it covers                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`docs/contributing.md`](docs/contributing.md)           | How a change is made: branches, one commit per change with its docs, which checks to run, CI and `main`.                             |
| [`docs/configuration.md`](docs/configuration.md)         | Every secret, environment variable and binding the Worker and client read, with defaults and allowed values.                         |
| [`docs/client.md`](docs/client.md)                       | The React client: its files, which screen is shown when, sessions, the match connection and its tests.                               |
| [`docs/troubleshooting.md`](docs/troubleshooting.md)     | Common problems setting up, running and testing locally, and their fixes.                                                            |
| [`docs/integration-tests.md`](docs/integration-tests.md) | The integration suite: how it works, how to run a file, how to write a test, the list of test files, and debugging.                  |
| [`docs/bots.md`](docs/bots.md)                           | The scripted bots used by the load tests and one integration test, and why they act the way they do.                                 |
| [`docs/load-tests.md`](docs/load-tests.md)               | The load tests: scripts, settings, examples, the report and the usage log.                                                           |
| [`docs/ci-scripts.md`](docs/ci-scripts.md)               | Watching CI from the command line and fast-forwarding `main` once the branch CI is green.                                            |
| [`docs/decisions.md`](docs/decisions.md)                 | The log of decisions that shape the code, the tests and the workflow, with the reason for each. Add to it when you decide something. |

---

## Architecture

```
Browser ── React UI (building map) (Vite bundle, served by the Worker as static assets)
   │
   │  HTTPS  /api/*   (typed Hono RPC client)
   │  WSS    /ws/:matchId
   ▼
Cloudflare Worker  ─ apps/server/src/index.ts (Hono)
   │  Google sign-in, session JWTs, join/lobby, rate limits, WebSocket routing
   │
   ├──►  D1 (global)                 users, matches
   │
   ├──►  Lobby Durable Object        one per region ("na", "eu", ...): the queue and the start countdown
   │          │  creates the room, records the match and each player's assignment in D1
   │          ▼
   └──►  GameRoom Durable Object     one per match, e.g. "na-3f9a0c41b2de", created for a fixed roster
            in-memory live state  ──  mirrored to the room's SQLite
            (match_state, roster, battles)
            wipes itself when the match is over and its result is in D1
```

### How a session works

1. **Sign in.** The client gets a Google ID token from Google Identity Services and posts it to
   `/api/auth/google`. The Worker verifies it (RS256, Google's JWKS), creates the user on first sign-in and
   returns a **2-hour session JWT** (HS256). Sessions cannot be revoked, so they are short; the client renews an
   expired one silently with Google. The session is kept in `localStorage`, so every tab shares it.
2. **Join.** `/api/join` says where the player belongs, and the client polls it every second while waiting:
   - **a match** (with a **20-second WebSocket ticket bound to that match**) if the player is assigned to one;
   - **the results** of a match that has ended, until the player chooses "Back to lobby" (`/api/match/leave`);
   - **`choose_stats`** if the player is in neither: they pick their stats for the game (below) and join the lobby
     by sending them with `/api/join`, which queues them in their continent's lobby (`na`, `eu`, `as`, `oc`, `sa`, `af`). While
     queued they can pick a different build (send new stats with `/api/join`) or leave the queue (`/api/lobby/leave`);
   - **the lobby** while they are queued (polls carry no stats).
3. **Lobby.** Once `minPlayers` (2) are queued, a countdown of `startWaitSeconds` (15) starts; when it ends, or
   `maxPlayers` (20) are queued, the first `maxPlayers` queued players become a match. The lobby creates the match's
   room with that **fixed roster**, records the match in D1 and sets each player's `users.match_id`. A player
   who stops polling for 3 seconds leaves the queue (the client polls every second, and at once when a hidden tab becomes
   visible again). All of these numbers are configurable (`apps/server/src/match-config.ts`, `MATCH_*` variables).
   The queue is saved only when its members, stats, countdown or pending start change; when each player last polled
   is kept in memory, so polling costs no storage writes. A poll from a player the lobby already holds is answered by the
   lobby alone, with no D1 read; the lobby takes each player's current name from D1 when it makes the match. The call that starts a match is answered with the match
   itself (the lobby marks that player's reply `matched`), so that player is not shown an empty queue until their next poll. After a restart a saved player counts as just seen.
4. **Sticky assignment.** A player stays assigned to their match until they leave its results or elimination
   screen, so every reload, reconnect or new tab leads back to the same match. A new ticket is just another
   `/api/join`.
5. **Connect.** `/ws/:matchId?ticket=…` is verified by the Worker. Only the verified user id is forwarded to the
   room (as `X-Player-Id`), and the room accepts only roster members. The room already holds each player's
   username and the stats they chose for this game, so connecting reads nothing from D1.
6. **Play.** The socket carries only game messages. Identity comes from the socket itself, so the JWT is never
   sent per message.

When the session expires, the client first tries a **silent Google re-auth**. It shows the sign-in screen only if
that fails; because the server remembers the match, signing back in leads straight back to it.

### The `GameRoom` Durable Object

The room is the authoritative game server for one match. It is created by the lobby for a fixed roster and exists only for that game.

- **Real time.** It uses hibernatable WebSockets. There is no game loop: everything is driven by the room alarm
  (trip arrivals, duel rounds, forfeits).
- **The map.** There are 4 buildings per player in the match, on a square-ish grid (`shared/building-map.ts`);
  labels are a row letter and a column number (A1, B3, …). Each player starts in a different building, spread evenly across the map (a random player on each spot). A
  player in a building (not in a duel or on a trip) sends `TRAVEL {to}` to go to any other building. A trip takes
  5 seconds per step, where a step is one cell in any of the 8 directions (`MATCH_TRAVEL_STEP_MS` shortens it and
  `MATCH_ORDERED_START=1` puts players in buildings 0, 1, 2… instead of the even spread; both are for tests). There is no fighting in transit and no changing course. Everyone sees the travellers (name, route,
  departure and arrival time); players inside buildings are invisible, and each client only knows its own building,
  trip and HP. A reconnecting client gets only the trips in progress. The room announces trips (`TRIPS_STARTED`)
  in batches, once per second (`MATCH_TRIP_ANNOUNCE_MS`, 0 to announce at once), so that a busy room sends each
  player one message instead of one per trip; the traveller's own `SELF_UPDATE` is not delayed.
- **Stats.** Every time a player joins a lobby they pick a build (5/4/3 assigned to Attack, Defense and
  Stamina in any order, or 4/4/4). The choice is sent with `/api/join`, kept in the lobby queue and then on the
  match roster, and applies to **that game only**; the next lobby asks again. Weapon and armor bonuses are gear on the
  account (all 0 for now).
- **Duels.** Players waiting in a building (not in a duel) are ordered by arrival (ties: departure time, then id)
  and paired two by two at once; when a duel ends, the winner immediately fights the next waiting player. A waiting
  player who is not paired can leave at any time. Two unengaged players inside the same building start a duel (rules in `apps/server/src/duel/`,
  numbers in `shared/duel-config.ts`). A duel runs in **rounds of 2.75 seconds** (`ROUND_MS`; `DUEL_ROUND_MS`
  overrides it). In each round both players choose **Attack** or **Flee**; the client shows a bar that empties over
  the round. A choice made just before the bar empties needs time to reach the server, so the room accepts choices for
  a further 0.25 seconds (`ACTION_GRACE_MS`; `DUEL_ACTION_GRACE_MS` overrides it) before it resolves the round: a round takes 3 seconds from one start to
  the next. The client measures the connection (the ping round trip) and ends the bar early, and locks the buttons,
  only for a connection slower than the grace covers (over 250 ms each way). A player who has not chosen when the
  time is up **attacks**. The room resolves the round at its deadline:
  - an attacker strikes (the first attacker is a coin flip); a player who **flees makes no attack that round** and
    still takes the opponent's attack, if it comes before they flee;
  - a defeated player loses the duel and is eliminated; if nobody is defeated and someone chose Flee, **the duel
    ends at the end of the round** and the fleer leaves alive (both can flee); otherwise the next round starts.
    A duel decides no reward: there are no XP, gold or other prizes, and there is no immunity after a duel.
    **HP carries over** between duels and never regenerates; it is shown in the player's own HUD and in the duel
    screen. When a fleer survives the round, the duel ends and the fleer takes a 1-step trip to a random adjacent
    building (if both flee they go to different ones); the stayer then fights the next waiting player.
- **Elimination.** The loser of a duel is eliminated: they place as many players as were still alive, leave the
  world and see an elimination screen (there is no spectating). When one player is left they win, everyone
  receives the final standings (`GAME_OVER`) and the match ends. A match also ends after `maxMinutes` (20); then
  the survivors share first place. A player who flees is not eliminated. Everyone is told "X killed Y"
  (`PLAYER_KILLED`, names only).
- **Disconnects.** A player who drops during a duel stays in it until it is over; the room plays their rounds with
  the default Attack. A player who disconnects is **not removed from the map**: they stay in their building (or
  finish their trip), can be fought (default Attack), and can reconnect to the same match at any time. The forfeit
  clock below still applies.
- **The end of a match.** The room writes the result to D1 (`matches`) and then wipes its own storage. A D1
  outage delays this but never loses a result.
- **Durability.** Live state is mirrored to the room's SQLite and rebuilt after a restart or hibernation
  (`room/recovery.ts`). A duel's rounds, deadline and choices are stored, so it survives too.
- **Forfeit.** A roster player who never connects forfeits 30 seconds after the match starts, and one who drops
  forfeits after 60 seconds away (`MATCH_NO_SHOW_SECONDS`, `MATCH_ABSENT_SECONDS`). A forfeit is an elimination: the
  player places last among those alive, and the match ends when one is left. A player in a duel is not forfeited
  until the duel is over. Coming back before the limit cancels it.
- **Connection checks.** The client pings every 5 seconds and reconnects if no `pong` comes back within 5 seconds.
  The room answers pings by itself and closes a socket that has been silent for 15 seconds; that only marks the player absent (they stay on the map).
- **Abuse limits.** Each socket is limited to 30 messages per second.

### Data

| Store                      | Tables                                  | Holds                                                                                                                       |
| -------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| D1 (global)                | `users`                                 | Identity (Google id, email: never sent to the client), unique username, weapon and armor bonuses, current `match_id`        |
| D1 (global)                | `matches`                               | One row per match: region, status (`ACTIVE`/`FINISHED`) and, once finished, the results                                     |
| Lobby storage (per region) | queue, countdown, a match being started | The players waiting in the lobby                                                                                            |
| Room SQLite (per match)    | `match_state`, `roster`, `battles`      | The match, its fixed roster (with each player's stats for this game) and places, transient room state and the running duels |

**Writes are kept to what changes.**

- **D1** is written once for a new account, once per rename, once per match start (one batch: the match row and every
  player's assignment), once when a match ends, and once per player when they leave a finished match. Signing in again
  and polling the lobby write nothing there.
- **The lobby** saves its queue only when the members, their stats, the countdown or a pending start change. When each
  player last polled is kept in memory, and the alarm is set again only if the one already set is not early enough.
- **A room** writes a player's row (building, trip, HP, duel) only when it changes: when a trip starts or ends and
  when a duel round is resolved. Nothing is written for a player standing still. An alarm that is already set early enough is kept: one that goes off
  early only finds nothing due and sets the next.

### Player names

A name is what every opponent sees, so it is kept to plain visible characters.

- **Starting name.** A new account starts with its Google display name, cleaned up: characters a name may not contain
  (emoji, symbols, invisible or text-reversing characters) are dropped and the name is cut to 20 characters. If nothing
  usable is left, or Google gives no name, the account gets `Hero-<8 hex>`. The e-mail address is never used for a name.
  If the name is taken, a random suffix is added (`<name>-<8 hex>`).
- **Changing it.** Before each game, on the build-choice screen, the player sees "Playing as ..." and can change the
  name (`POST /api/username`). It cannot be changed during a match, because a match shows the names it started with and
  the results record them.
- **Rules** (`shared/username.ts`, used by the server to enforce and by the client to give feedback): 3 to 20
  characters after tidying (Unicode-normalised, outer spaces removed, runs of spaces made into one); letters of any
  language, digits, combining marks, spaces and `_ - . '`; starting and ending with a letter or number.
- **Unique ignoring case.** A unique index on `lower(username)` enforces it, so two players asking for the same name at
  once cannot both get it. A name someone else has is refused (409 `USERNAME_TAKEN`) and the player keeps their own.
- **Not checked.** Names are not filtered for offensive words, and similar-looking letters from different alphabets are
  allowed, so a name can imitate another. Both would need a policy decision.

### Async Cloudflare calls

Server code never calls the asynchronous Cloudflare APIs directly. A forgotten `await` on them would silently drop a
write, and Biome cannot see Cloudflare's or Drizzle's D1 types as promises. Instead everything goes through the helpers
in `apps/server/src/cf-async.ts`, which return real `Promise`s so Biome's `noFloatingPromises` flags a missing `await`:

- Durable Object storage: `storageGet`, `storagePut`, `storageSetAlarm`, `storageDeleteAlarm`, `storageDeleteAll`
- raw D1: `d1Run` and `d1Batch`
- Drizzle D1 queries: wrap the builder, as in `await d1Query(db.select().from(users).where(...))`

`bun run lint` fails on a direct `ctx.storage.*` or `env.DB.*` call, and on an awaited or bare Drizzle D1 builder
(rules in `biome/`). Synchronous calls (`transactionSync`, `ctx.storage.sql`, Drizzle on a Durable Object) need no wrapper.

### HTTP API

| Route                   | Auth            | Purpose                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`       | none            | Liveness check                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/auth/google` | Google ID token | Sign in. Rate limited per IP (10 a minute).                                                                                                                                                                                                                                                                                                                   |
| `POST /api/join`        | session JWT     | Where the player belongs: their match (with a ticket), the results of a finished one, the lobby, or `choose_stats` (with the player's current `username`). A body `{attack, defense, stamina}` joins the lobby with those stats (400 `INVALID_STATS` if they are not a valid build). Rate limited per user (120 a minute; the lobby is polled once a second). |
| `POST /api/username`    | session JWT     | Change the player's name: `{username}`. 400 `INVALID_USERNAME` with the reason if it breaks the rules, 409 `USERNAME_TAKEN` if someone else has it, 409 if the player is in a match. Rate limited per user.                                                                                                                                                   |
| `POST /api/lobby/leave` | session JWT     | "Leave queue": take the player out of the lobby queue (the countdown is cancelled if too few are left). 409 if a match has already been made for them. Rate limited per user.                                                                                                                                                                                 |
| `POST /api/match/leave` | session JWT     | "Back to lobby": release the player from a match they are out of or that has ended (409 while still playing)                                                                                                                                                                                                                                                  |
| `GET /ws/:matchId`      | ticket          | WebSocket upgrade, forwarded to the match's room (roster members only)                                                                                                                                                                                                                                                                                        |

**Request size.** Every `/api` request body is capped before a route reads it: 16 KB for sign-in (a Google ID token is
at most 8192 characters) and 1 KB for everything else. A larger body gets a 413 without being buffered or parsed.

**Security headers.** API responses carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. The static
client gets its headers from `apps/client/public/_headers`: a Content-Security-Policy (scripts only from this site and
Google sign-in, no inline scripts or `eval`, no framing), `nosniff`, a referrer policy, a permissions policy and
`Cross-Origin-Opener-Policy: same-origin-allow-popups` (Google's sign-in needs popups). The client has no canvas or
`eval`, so the policy needs no exceptions. If you add a new external script, image host or connection, add it to the policy or the browser will block it.

The server exports its Hono `AppType`, and the client calls these routes through Hono's typed RPC client, so a
breaking API change fails `bun run typecheck`. The WebSocket protocol is typed in `shared/protocol.ts`.

---

## Repository layout

```
apps/
  client/                    React frontend (Vite)
    src/App.tsx              sign-in, silent re-auth, join and lobby polling, screens (see docs/client.md)
    src/api/client.ts        typed Hono RPC client
    src/hooks/useGameRoom.ts WebSocket connection, reconnect, message handling
    src/hooks/useLobbyPoll.ts the lobby poll loop
    src/screen-text.ts       wording shared by the screens
    src/session-token.ts     the saved session
    src/components/          building map, duel (round timer, Attack/Flee), lobby, stat-choice and results screens, error boundaries
    public/_headers          security headers and Content-Security-Policy for the static files
  server/                    Cloudflare Worker + Durable Object
    src/index.ts             Hono routes, auth, join, WebSocket routing
    src/lobby.ts             Lobby Durable Object (queue, countdown, starting matches)
    src/match-config.ts      match size, start rule and time limit (with env overrides)
    src/game-room.ts         GameRoom Durable Object (one match; orchestrator)
    src/room/                room logic: pairing, travel, duel rounds, recovery, sockets, alarms
    src/auth.ts              Google ID token verification, session JWTs, WS tickets
    src/user-provisioning.ts first-sign-in user creation, username allocation and renaming
    src/db/                  Drizzle schemas: d1-schema.ts (global), do-schema.ts (per room)
    src/duel/                the duel rules engine: rules and random sources (numbers are in shared/duel-config.ts)
    src/__tests__/           unit tests
    do-tests/                Durable Object tests that run inside the Workers runtime (vitest; see Testing)
    vitest.config.mts        config for those tests (bindings from wrangler.jsonc, D1 migrations applied)
    integration/             integration tests against a real local Worker (see docs/integration-tests.md)
    integration/support/     the test server, clients, bots, pace and usage log shared by integration and load tests
    integration/load/        load tests (see docs/load-tests.md)
    load-logs/               load-test logs, reports and bot traces (git-ignored)
    scripts/                 duel balance checks and the parallel integration runner
    drizzle-d1/, drizzle-do/ generated migrations
    wrangler.jsonc           Worker, D1, Durable Object, rate-limit and asset config
shared/
  protocol.ts                WebSocket message types
  building-map.ts            the building grid, labels, trip timing and positions
  shard-config.ts            regions and match ids
  duel-config.ts             duel rule numbers and stat arrays (used by server and client)
  duel-playback.ts           pure helpers for showing a duel: HP after rounds, the round timer
  username.ts                the naming rules (server enforces, client gives feedback)
biome/                       lint rules that ban direct Cloudflare storage and D1 calls
scripts/                     ci-watch.sh and ship-main.sh (watch CI, fast-forward main; see docs/ci-scripts.md)
docs/                        the detailed documentation (see the table at the top)
.github/workflows/ci.yml     lint, typecheck, unit and Durable Object tests, build, Worker dry runs, integration tests
```

---

## Getting started

### Prerequisites

- [Bun](https://bun.sh) 1.4.4 (the version CI uses)
- A Google OAuth 2.0 **Web** client id, with `http://localhost:5173` as an authorized JavaScript origin
- For deployment only: a Cloudflare account

### 1. Install

```sh
bun install
```

### 2. Configure

Server secrets for local development go in `apps/server/.dev.vars` (git-ignored):

```sh
JWT_SECRET=<at least 32 characters, e.g. from: openssl rand -base64 48>
GOOGLE_CLIENT_ID=<your-client-id>.apps.googleusercontent.com
```

The client needs the same Google client id at build time, in `apps/client/.env.local`:

```sh
VITE_GOOGLE_CLIENT_ID=<your-client-id>.apps.googleusercontent.com
```

A Google client id is public, since it is compiled into the client bundle, but `JWT_SECRET` must stay secret.
The Worker refuses to issue tokens if `JWT_SECRET` is missing or shorter than 32 characters.

### 3. Create the local database

```sh
bun run db:migrate:local
```

The room's own SQLite migrates itself when a room starts.

### 4. Run

```sh
bun run dev
```

This starts Wrangler (Worker, Durable Object and local D1 on `http://localhost:8787`) and the Vite dev server
(`http://localhost:5173`), which proxies `/api` and `/ws` to Wrangler. Open http://localhost:5173 and sign in.
To see two players, use a second browser profile with another Google account. If something does not work, see
[`docs/troubleshooting.md`](docs/troubleshooting.md). Every setting the Worker reads is listed in
[`docs/configuration.md`](docs/configuration.md).

---

## Testing

| Command                    | What it runs                                                                                                                                                                                                                      | Time                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `bun run lint`             | Biome lint and format check (`bun run lint:fix` applies fixes). Direct Cloudflare storage and D1 calls, and bare Drizzle D1 queries, are banned outside `apps/server/src/cf-async.ts` (use its helpers and `d1Query`)             | under a second                          |
| `bun run typecheck`        | `shared`, then the server (including both kinds of test files), then the client, with the TypeScript 7 compiler (`tsc`)                                                                                                           | about 2 seconds                         |
| `bun run test`             | Unit tests: the server's in `apps/server/src/__tests__` and the client's in `apps/client/src/__tests__`                                                                                                                           | seconds                                 |
| `bun run test:do`          | Durable Object tests (`apps/server/do-tests`): the `Lobby` and `GameRoom` classes run inside the real Workers runtime under vitest, with a controlled clock and no sockets                                                        | a few seconds                           |
| `bun run test:integration` | Integration tests: each file boots a real `wrangler dev` with a throwaway database                                                                                                                                                | about 2 minutes (files run in parallel) |
| `bun run test:load`        | Load tests, **not run in CI or by `test:integration`**: `test:load:match` plays whole matches of up to 20 players with bots, `test:load:lobby` has a crowd queue for matches; each prints a report (settings in the file headers) | a few minutes                           |

The load tests (`apps/server/integration/load/`) are off unless `LOAD_TEST=1` is set, which the `test:load` scripts do.
`test:load:match` plays matches to the end with bots that travel, fight, flee and drop and reconnect, and checks that every
match ends with each player placed once, that no socket closes unexpectedly, that rounds resolve close to their deadline
and that the Worker logs no crash. `test:load:lobby` has a crowd queue and poll like the real client and checks that
everyone is matched exactly once, that D1 agrees with what the players were told, that no request fails and that polls stay
fast. Both write a usage log with one line a second, and both print a report. Local numbers only compare one change with
another; they say little about Cloudflare's real latency. The settings, scripts, examples, report format and the
per-game statistics are in [`docs/load-tests.md`](docs/load-tests.md), and why the bots act as they do is in
[`docs/bots.md`](docs/bots.md).

Integration tests need no network, secrets or Google account. They cover connections and rosters, travel between buildings (trip timing, who can see whom), live duel rounds (default attack, flee),
per-lobby stat choice, lobby and match flow and rate limits. See
[`docs/integration-tests.md`](docs/integration-tests.md) for how they work, how to run a single file, how to write a test
and how to debug a failure.

Run the unit tests from the repository root: `bunfig.toml` there preloads a fake DOM before React loads, which the
component tests need so that typing into a text field works. (The integration tests run from `apps/server`.)

The Durable Object tests call the classes directly, so they reach states a client cannot: an alarm firing on a lobby
that was never used, a match start that fails halfway and is retried, a room recovering after the runtime evicts it, a
match ending by forfeit or by its time limit, and a result that waits in the room until D1 accepts it. They use
`@cloudflare/vitest-plugin` (the renamed `vitest-pool-workers`), which needs Node 22.19 or newer. The fake clock in
`do-tests/clock.ts` starts at the real time, because an alarm set for a time that has already passed would run at
once. Duel rounds and socket traffic are covered by the integration tests instead.

CI (`.github/workflows/ci.yml`) runs the lint, typecheck, unit tests, Durable Object tests, a client build, a Worker dry run
for dev and for prod (`wrangler deploy --dry-run`), and the integration tests on every push. On `main`, a job that this commit
already passed on a branch is skipped. `bun run ci:watch <sha>` and `bun run ci:ship <sha>` watch CI from the
command line and fast-forward `main` when the branch CI is green; see [`docs/ci-scripts.md`](docs/ci-scripts.md).

---

### Duel balance

The duel rules in `apps/server/src/duel/` (see "Duels" under the `GameRoom` above) have two balance checks. They compare every
pairing of the seven builds (5/4/3 in any order, or 4/4/4) at full gear (+7 weapon, +5 armor) with the
targets in `apps/server/scripts/duel-targets.ts`:

| Command                      | What it does                                                                                                       | Time             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `bun run balance:duel:exact` | Exact probabilities, no sampling noise, plus the spec's gear-gap and weapon − armor tables. Use this while tuning. | under a second   |
| `bun run balance:duel`       | Simulates 10,000 duels per pairing with the real engine (`--duels`, `--seed`, `--verbose`)                         | under 10 seconds |

Both exit with code 1 if a metric misses its target. Each has its own bands in `duel-targets.ts`: the exact
check is strict (close to the combat spec's figures, which it reproduces), and the simulation's bands are
wider so sampling noise does not fail a correct engine.

---

## Updating dependencies

Dependencies are updated by hand for now (automated updates are recommended but deferred; see the note at the top of
`.github/workflows/ci.yml`). Bump the versions in the `package.json` files, run `bun install`, then run `bun run lint`,
`bun run typecheck`, `bun run test`, `bun run test:do`, `bun run test:integration` and `bun --filter client build`.

- **Wrangler before the compatibility date.** `compatibility_date` in `apps/server/wrangler.jsonc` is changed by hand,
  never by a dependency update. It must not be newer than the installed workerd supports: `wrangler dev` refuses to
  start otherwise. To move it, update Wrangler (which bundles workerd) first, then change the date and run the
  integration tests.
- **Biome is pinned to an exact version.** The promise rules the project relies on (`noFloatingPromises` and
  `noMisusedPromises`) are still Biome "nursery" rules and can change between releases. After a Biome upgrade, run
  `bun run lint` and the `lint-rules` unit test, which checks that the rules still catch a forgotten `await`.
- **The Durable Object tests run on the Workers plugin's own runtime.** `@cloudflare/vitest-plugin` bundles Miniflare
  (and so workerd), separately from Wrangler. When you raise `compatibility_date` or update Wrangler, update the plugin
  to a release whose Miniflare is at least as new, or the tests will fail to start. Check that its `vitest` range
  covers the installed vitest.
- **TypeScript 7 (`tsc`) does all typechecking.** The linter is Biome rather than typescript-eslint, which does not yet
  support the TypeScript 7 compiler.

## Database migrations

Schemas are defined with Drizzle in `apps/server/src/db/`. After changing one:

```sh
bun run db:generate          # writes new migrations to drizzle-d1/ and drizzle-do/
bun run db:migrate:local     # applies D1 migrations locally
```

D1 migrations are applied to remote databases by the deploy scripts. Durable Object migrations are bundled into
the Worker and run when each room starts.

---

## Deployment

There are two environments in `apps/server/wrangler.jsonc`: the default (dev, Worker `bhvr-rpg-game`) and `prod`
(Worker `bhvr-rpg-game-prod`). Each has its own D1 database and rate-limit namespaces.

### One-time setup

1. **Create the D1 databases** and put their ids in `wrangler.jsonc`. The dev database
   (`rpg-global-db-dev`) already exists and its id is committed. The prod id is still the placeholder
   `REPLACE_WITH_PROD_D1_ID`:

   ```sh
   cd apps/server
   bunx wrangler d1 create rpg-global-db-prod --location wnam
   ```

   The dev database was created with `--location wnam` (Western North America). A database cannot be moved to
   another region later, so choose the region when you create it. A database id is not a secret, so it is
   committed. If you deploy to a different Cloudflare account, create `rpg-global-db-dev` there too and replace
   the dev id.
2. **Set the Worker secrets** for each environment:

   ```sh
   bunx wrangler secret put JWT_SECRET
   bunx wrangler secret put GOOGLE_CLIENT_ID
   bunx wrangler secret put JWT_SECRET --env prod
   bunx wrangler secret put GOOGLE_CLIENT_ID --env prod
   ```
3. **Set `VITE_GOOGLE_CLIENT_ID`** in the environment where the client is built, and add each deployed origin to
   the Google OAuth client's authorized JavaScript origins.
4. **Check the rate-limit `namespace_id`s** (1001 and 1002 for dev, 2001 and 2002 for prod) don't clash with
   other Workers in your Cloudflare account.

### Deploy

```sh
bun run deploy:dev    # typecheck, unit tests, migrate dev D1, build client, deploy
bun run deploy:prod   # same, plus integration tests, against prod
bun run preview:prod  # build and run locally with the prod config
```

The client is built into `apps/client/dist` and served by the same Worker, so one deploy ships both.

---

## Status and known limitations

- **Not yet tested:** a real Cloudflare deployment (continent routing and Durable Object location hints have only
  run locally), real Google sign-in, and a real D1 outage. These are covered by mocks and local simulations only.
- **Gameplay:** there are no rewards, and gear doesn't change yet (gear bonuses are stored, all 0). Any two players in a building
  battle automatically, without a consent step. Players start in buildings spread evenly across the map. While a player is away (up to the
  forfeit limit) their character stays on the map and can be fought.
- **Client tests:** unit and render tests cover the screens, the duel screen, the room hook, the API client and the building map. The `App` shell itself (sign-in, session handling, and the wiring of the screens) has no automated
  test, though its decisions live in tested pieces (`screen-text.ts`, `useLobbyPoll`, `JoinErrorScreen`, `SignOutConfirm`); it is
  covered only by manual and Playwright smoke runs.
- **Lobby polling:** players in the lobby poll `/api/join` every second (the server forgets a player after 3
  seconds of silence). A push channel would make starts snappier, but polling needs no extra connection.
- **Background tabs:** browsers slow timers in hidden tabs, so a player who leaves the lobby tab in the background
  may be dropped from the queue. The lobby screen warns about this, and the build screen explains it when it happens.
  A longer timeout for hidden tabs was rejected on purpose: matches have fixed rosters, so a slot held by someone who
  has walked away costs the other players a no-show.
- **Stalled matches:** a player who stays in a building nobody else visits cannot be forced into a duel. Everyone
  starts in a different building, so if nobody travels there is no fight at all and the match runs to its time limit
  (20 minutes), with the survivors sharing first place.
- **Passive play pays:** hit points never regenerate and a duel gives no reward, so a player who stays in a building
  and lets others fight each other has an advantage over the winners. Nothing in the rules discourages it yet.
- **One lobby per region:** a single lobby Durable Object serializes all queueing for a continent; that is plenty
  for hundreds of players, but a very large region would need several lobbies.
