# BHVR Edge RPG

A multiplayer 2D RPG that runs entirely on Cloudflare's edge. Players sign in with Google, are matched into a
regional overworld shard, walk around a shared map in real time, and fight automatic duels when two of them
meet inside a building.

- **Client:** React 19, PixiJS 8 and Tailwind CSS 4, bundled with Vite
- **Server:** a Cloudflare Worker (Hono) and one `GameRoom` Durable Object per shard
- **Data:** D1 for accounts and rewards, plus each room's own Durable Object SQLite, both through Drizzle
- **Tooling:** Bun workspaces, TypeScript project references, `bun test`, Wrangler and GitHub Actions

---

## Architecture

```
Browser ── React UI + Pixi canvas (Vite bundle, served by the Worker as static assets)
   │
   │  HTTPS  /api/*   (typed Hono RPC client)
   │  WSS    /ws/:roomId
   ▼
Cloudflare Worker  ─ apps/server/src/index.ts (Hono)
   │  Google sign-in, session JWTs, matchmaking, rate limits, WebSocket routing
   │
   ├──►  D1 (global)                 users, reward_claims
   │
   └──►  GameRoom Durable Object     one per shard, e.g. "na-overworld-3"
            in-memory live state  ──  mirrored to the room's SQLite
            (players, battles, pending_rewards)
```

### How a session works

1. **Sign in.** The client gets a Google ID token from Google Identity Services and posts it to
   `/api/auth/google`. The Worker verifies it (RS256, Google's JWKS), creates the user on first sign-in and
   returns a **24-hour session JWT** (HS256).
2. **Join.** `/api/join` picks a shard on the player's continent (`na`, `eu`, `as`, `oc`, `sa`, `af`),
   filling the fullest shard below the soft cap (40) first. A shard accepts reconnects up to the hard cap (50),
   with at most 16 shards per region.
3. **Ticket.** `/api/ws-ticket` exchanges the session JWT for a **20-second ticket bound to that room**.
4. **Connect.** `/ws/:roomId?ticket=…` is verified by the Worker. Only the verified user id is forwarded to the
   room (as `X-Player-Id`). The room loads the username and combat stats from D1 in one query.
5. **Play.** The socket carries only game messages. Identity comes from the socket itself, so the JWT is never
   sent per message.

When the session expires, the client first tries a **silent Google re-auth**. It shows the sign-in screen only if
that fails, and it keeps the last room (`rpg_last_room`) so the player rejoins the same shard and battle.

### The `GameRoom` Durable Object

The room is the authoritative game server for one shard.

- **Real time.** It uses hibernatable WebSockets. Movement runs a 50 ms loop only while someone is moving. Walls
  and map geometry live in `shared/map-zones.ts`, so the client predicts movement with the same code the server
  uses.
- **Stats.** A new player must first pick a build once (5/4/3 assigned to Attack, Defense and Stamina in any
  order, or 4/4/4) on a one-time screen (`POST /api/stats`). Until then `/api/join` and `/api/ws-ticket` return
  403 `STATS_NOT_CHOSEN`. The choice cannot be changed.
- **Battles.** Two unengaged players inside the same building start a duel (rules in `apps/server/src/duel/`,
  numbers in `shared/duel-config.ts`). The server decides the whole duel when it starts and sends both players
  the full result; the client plays it back one round every `ROUND_MS` (3 s; `DUEL_ROUND_MS` overrides it), and
  the room settles it at the end. Rounds are automatic: there is nothing to click, nobody forfeits, and a
  reconnecting player rejoins the playback at the right round. The winner earns 50 XP and 25 gold, and both
  players get 3 seconds of immunity afterwards.
- **Durability.** Live state is mirrored to the room's SQLite and rebuilt after a restart or hibernation
  (`room/recovery.ts`).
- **Rewards never get lost.** A battle result and its reward are written in one SQLite transaction (a
  transactional outbox), then credited to D1 idempotently through `reward_claims`. If D1 is down, delivery is
  retried with capped exponential backoff (`room/reward-outbox.ts`).
- **Abuse limits.** Each socket is limited to 30 messages per second.

### Data

| Store | Tables | Holds |
|---|---|---|
| D1 (global) | `users` | Identity (Google id, email: never sent to the client), unique username, XP, gold, Attack/Defense/Stamina, weapon and armor bonuses |
| D1 (global) | `reward_claims` | One row per credited reward, for exactly-once delivery |
| Room SQLite (per shard) | `players`, `battles`, `pending_rewards` | Transient room state and the reward outbox |

New accounts are named after their Google name, or `Hero-<8 hex>` when Google gives none. A unique index on
`lower(username)` enforces uniqueness, and a taken name retries with a fresh random suffix.

### HTTP API

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/health` | none | Liveness check |
| `POST /api/auth/google` | Google ID token | Sign in. Rate limited per IP (10 a minute). |
| `GET /api/me` | session JWT | The player's public profile |
| `POST /api/stats` | session JWT | One-time stat choice (409 if already chosen) |
| `POST /api/join` | session JWT | Choose a shard. Rate limited per user. |
| `POST /api/ws-ticket` | session JWT | Short-lived ticket for one room. Rate limited per user. |
| `GET /ws/:roomId` | ticket | WebSocket upgrade, forwarded to the room |

The server exports its Hono `AppType`, and the client calls these routes through Hono's typed RPC client, so a
breaking API change fails `bun run typecheck`. The WebSocket protocol is typed in `shared/protocol.ts`.

---

## Repository layout

```
apps/
  client/                    React + Pixi frontend (Vite)
    src/App.tsx              sign-in, silent re-auth, matchmaking, screens
    src/api/client.ts        typed Hono RPC client
    src/hooks/useGameRoom.ts WebSocket connection, reconnect, message handling
    src/components/          GameCanvas + GameSceneController (Pixi), battle modals, error boundaries
  server/                    Cloudflare Worker + Durable Object
    src/index.ts             Hono routes, auth, matchmaking, WebSocket routing
    src/game-room.ts         GameRoom Durable Object (orchestrator)
    src/room/                room logic: movement, duels, recovery, reward outbox, sockets, alarms
    src/auth.ts              Google ID token verification, session JWTs, WS tickets
    src/user-provisioning.ts first-sign-in user creation and username allocation
    src/db/                  Drizzle schemas: d1-schema.ts (global), do-schema.ts (per room)
    src/duel/                new duel rules engine (not yet used by the game): config, rules, random sources
    src/__tests__/           unit tests
    integration/             integration tests against a real local Worker (see its README)
    scripts/                 duel balance checks (simulation and exact probabilities)
    drizzle-d1/, drizzle-do/ generated migrations
    wrangler.jsonc           Worker, D1, Durable Object, rate-limit and asset config
shared/
  protocol.ts                WebSocket message types
  map-zones.ts               map, buildings, walls, movement physics
  shard-config.ts            shard names, regions and capacity limits
.github/workflows/ci.yml     typecheck, unit tests and integration tests on every push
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
To see two players, use a second browser profile with another Google account.

---

## Testing

| Command | What it runs | Time |
|---|---|---|
| `bun run typecheck` | `shared`, then the server (including test files), then the client | seconds |
| `bun run test` | Unit tests in `apps/server/src/__tests__` | seconds |
| `bun run test:integration` | Integration tests: each file boots a real `wrangler dev` with a throwaway database | about 3 minutes |

Integration tests need no network, secrets or Google account. They cover matchmaking, battles, stat choice,
capacity limits, rate limits, invalid stats and a simulated D1 outage during reward delivery. See
[`apps/server/integration/README.md`](apps/server/integration/README.md) for details and for running a single
file.

CI (`.github/workflows/ci.yml`) runs the typecheck, unit tests and integration tests on every push.

---

### Duel balance

The new duel rules in `apps/server/src/duel/` (see below) have two balance checks. They compare every
pairing of the seven builds (5/4/3 in any order, or 4/4/4) at full gear (+7 weapon, +5 armor) with the
targets in `apps/server/scripts/duel-targets.ts`:

| Command | What it does | Time |
|---|---|---|
| `bun run balance:duel:exact` | Exact probabilities, no sampling noise, plus the spec's gear-gap and weapon − armor tables. Use this while tuning. | under a second |
| `bun run balance:duel` | Simulates 10,000 duels per pairing with the real engine (`--duels`, `--seed`, `--verbose`) | under 10 seconds |

Both exit with code 1 if a metric misses its target. Each has its own bands in `duel-targets.ts`: the exact
check is strict (close to the combat spec's figures, which it reproduces), and the simulation's bands are
wider so sampling noise does not fail a correct engine.

---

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

1. **Create the D1 databases** and put their ids in `wrangler.jsonc` in place of `REPLACE_WITH_DEV_D1_ID` and
   `REPLACE_WITH_PROD_D1_ID`:
   ```sh
   cd apps/server
   bunx wrangler d1 create rpg-global-db-dev
   bunx wrangler d1 create rpg-global-db-prod
   ```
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
- **Gameplay:** XP and gold accumulate, but stats and gear don't change yet (gear bonuses are stored, all 0). Any two players in a building
  battle automatically, without a consent step. Positions are not saved, so players respawn at (120, 120) on
  every join.
- **Client tests:** the client has no automated tests yet.
- **Shard counts:** matchmaking uses a short per-isolate cache of shard counts. A per-region allocator would be
  more accurate under heavy load.
