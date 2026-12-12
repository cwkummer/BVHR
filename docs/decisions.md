# Decisions

This is the log of decisions that shape the code, the tests and the way we work, with the reason for each. Read it before changing one of these things: the reason is often not visible in the code. A decision stays in force until a later entry replaces it.

## How to add an entry

Add new entries at the end of their section, newest last. Use this shape:

```
### <Short title>

- **Date:** YYYY-MM-DD, and the commit that made the change if there is one.
- **Decision:** what we do.
- **Why:** the reason, with numbers if we measured something.
- **Rejected:** what we considered and did not choose, and why.
- **Where:** the files, settings or docs that carry it.
```

When a decision changes, add a new entry that says it replaces the old one, and mark the old one "Replaced by" instead of deleting it.

## Contents

- [Game server](#game-server)
- [Tests and pace](#tests-and-pace)
- [Bots](#bots)
- [CI and releases](#ci-and-releases)
- [Documentation](#documentation)

## Game server

### Alarm tick coalescing is off by default

- **Date:** 2026-12-11, commit `2132534`.
- **Decision:** `MATCH_ALARM_TICK_MS` defaults to 0, so every due event gets its own alarm and nothing is rounded to a tick.
- **Why:** an A/B run at production pace with 20 matches compared no tick against a 100 ms tick. CPU was 11.2% on average with no tick and 10.3% with the tick, a gain too small to matter. Round lateness at the median was 1 ms with no tick and 100 ms with it, because the tick delays resolution to the next boundary.
- **Rejected:** a 100 ms tick, for the 100 ms of lateness it adds to every round.
- **Where:** `apps/server/src/match-config.ts`; the setting is `MATCH_ALARM_TICK_MS` (0 to 5000). The load test can set it with `LOAD_TICK_MS`.

### Four buildings per player on the map

- **Date:** 2026-12-11, commit `91ebffb`.
- **Decision:** the map has 4 buildings per player by default (80 buildings for 20 players). `MATCH_BUILDINGS_PER_PLAYER` (1 to 8) overrides it.
- **Why:** the load tests had used 2 buildings per player, which made players meet far more often than in the real game and understated match length and load. The load test now defaults to the game's value.
- **Where:** `shared/building-map.ts`, `apps/server/src/match-config.ts`; `LOAD_BUILDINGS_PER_PLAYER` in the load test.

### A late duel choice still counts for a grace period

- **Date:** recorded 2026-12-11 (setting `DUEL_ACTION_GRACE_MS`, commit `2132534`).
- **Decision:** the room accepts a choice for 250 ms after a round's deadline before it resolves the round. The setting is `DUEL_ACTION_GRACE_MS` (0 to 5000).
- **Why:** a choice made just before the client's bar empties needs time to reach the server. The setting is a variable so that tests can scale it with the pace (25 ms at the fast pace).
- **Where:** `shared/duel-config.ts`, the README's duel section.

### Worker CPU is reported two ways

- **Date:** 2026-12-11, commit `2132534`.
- **Decision:** load reports show the Worker's CPU for all threads and for its main thread.
- **Why:** the Worker's event loop runs on one thread, so the main-thread figure shows how close the Worker is to its limit. The all-threads figure also counts helper threads.
- **Where:** `apps/server/integration/support/usage-log.ts` (`worker_cpu_pct`, `worker_main_cpu_pct`).

## Tests and pace

### The integration suite and the load tests share one fast pace

- **Date:** 2026-12-11, commit `2132534`.
- **Decision:** every timer on the test server is a tenth of its production length, defined once in `support/pace.ts`. The integration suite and the load tests both use it, and they share the bots and the match runner.
- **Why:** two sets of timings meant a number measured in one did not match the other, and two bot scripts drifted apart. One pace and one set of bots means a measurement means the same thing everywhere.
- **Where:** `apps/server/integration/support/pace.ts` and `bot-matches.ts`; `docs/integration-tests.md`.

### Some timers are not shrunk all the way

- **Date:** 2026-12-11, commits `b1c6fb1` and `db57dfd`.
- **Decision:** the lobby poll stays at 1 s. The client ping, the socket silence limit and the silence check have floors of 1 s, 3 s and 1 s. All other timers, including the forfeit timers and the liveness checks, are exactly a tenth of production.
- **Why:** joins are limited to 120 a minute per user in `wrangler.jsonc`, which no pace changes, so polling every 100 ms would be refused. A silence limit of 1.5 s would drop healthy sockets when the test process stalls.
- **Rejected:** scaling these timers by exactly a tenth.
- **Where:** `support/pace.ts` (`MIN_LOBBY_POLL_MS`, `MIN_PING_MS`, `MIN_SOCKET_SILENCE_MS`, `MIN_LIVENESS_CHECK_MS`).

### Every new timer is scaled by the pace

- **Date:** 2026-12-11, commits `b1c6fb1` and `db57dfd`.
- **Decision:** when a timer is added to the server, it is also scaled in `paceAt()` and passed to the Worker in `support/server.ts`.
- **Why:** the forfeit and liveness timers were found running at production speed in the fast tests, which hid stalls and made tests slow. They are now settings with server defaults, scaled by the pace.
- **Where:** `support/pace.ts`, `support/server.ts`.

### Each integration test file gets its own server

- **Decision:** every file boots its own `wrangler dev` with a fresh database, on its own port.
- **Why:** files then cannot interfere, so they run in parallel. A full run takes about as long as the slowest file.
- **Where:** `apps/server/scripts/run-integration.sh`, `docs/integration-tests.md`.

### Load tests are not part of CI

- **Decision:** load tests need `LOAD_TEST=1` and are never run by `test:integration` or CI.
- **Why:** they take minutes to hours and use the whole machine, and their numbers only compare one change with another on the same machine.
- **Where:** `package.json`, `docs/load-tests.md`.

## Bots

### Waits in buildings are random

- **Date:** 2026-12-11.
- **Decision:** a bot waits 1 to 2 s one time in five and 3 to 8 s four times in five, for hunters too.
- **Why:** with a fixed wait, two hunters that leave their buildings at the same moment swap places and wait the same time again, so they swap forever. In a simulation with a fixed wait, about half of the two-hunter trials never met. Random waits break the tie. The simulation disagreed with a live run before, so it is a guide, not proof.
- **Rejected:** a fixed hunter wait; and "hold a beat, don't chase players in transit", which was replaced by the intercept-and-wait rule below.
- **Where:** `support/bot.ts` (`dwell`), `docs/bots.md`.

### Bots turn aggressive late in a match

- **Date:** 2026-12-11.
- **Decision:** at the 5-minute mark each surviving bot has a seeded 50% chance of hunting. At 10 minutes all of them hunt. Times scale with the pace.
- **Why:** without hunting, bots wander at random, and since players in buildings are invisible, matches can run to the time limit. A load test that always runs to the limit does not show how long matches really last.
- **Where:** `support/bot-moves.ts` (`isHunting`).

### Hunters go to where a player is heading, and wait for the first arrival

- **Date:** 2026-12-11, commit `9da97a4`.
- **Decision:** a hunter heads for the nearest player it knows of. For a player on a trip, that is the trip's destination. A hunter in a building that somebody is heading for waits for the first arrival only, for at most 10.1 s (1.1 s at the fast pace; changed on 2026-12-12, see below). This wait replaces the regular wait and is never added to it.
- **Why:** a diagnostic run showed slow endings with most survivors on trips at once, each chasing a position another had just left. An arrival starts a duel at once, so waiting for later arrivals adds nothing. A trip of two steps takes 10 s, so 10.1 s covers it.
- **Rejected:** waiting for the last arrival; adding 1.5 s of slack after the arrival; adding the incoming wait to the regular wait.
- **Where:** `support/bot-moves.ts` (`nearestOpponent`, `incomingTo`), `support/bot.ts`, `support/pace.ts` (`incomingWaitMs`).

### A hunter always moves two steps toward a distant player

- **Date:** 2026-12-12.
- **Decision:** when the player a hunter is heading for is more than two steps away, the hunter always takes a two-step move (the one that ends closest to that player). A target within two steps is still reached directly. Wanderers keep one step 80% and two steps 20%.
- **Why:** in load runs the last two players took up to 24 to 41 s at the fast pace (4 to 7 production minutes) to meet while the Worker was nearly idle. With one-step moves most of the time, a distant target takes many hops, each with a dwell in a building, so longer moves should shorten the search. The effect has not been measured yet.
- **Where:** `support/bot-moves.ts` (`moveToward`).

### A hunter waits for the duel, not for the announced arrival time

- **Date:** 2026-12-12.
- **Decision:** a hunter in a building that somebody is heading for stays until a duel starts, for at most 11 s (1.1 s at the fast pace) counted from the moment it hears of the incoming player (it was first counted from the hunter's own arrival, changed the same day). It no longer leaves when the announced arrival time is reached. This supersedes the wait in the entry above ("the first arrival", 10.1 s); the rest of that entry stands.
- **Why:** a bot trace of the slowest games showed 27 waits, and in all but a few the hunter left in the same tenth of a second as the announced arrival. The room completes an arrival a few milliseconds after its announced time (3 to 9 ms at the median, "trip arrival reached the player" in the load report), so a hunter that leaves at that moment is gone before the duel can start, and the two keep missing each other. The longest trip takes 10 s, so 11 s covers it and the arrival.
- **Where:** `support/bot.ts`, `support/pace.ts` (`incomingWaitMs`).

### Wanderers keep out of buildings other players are heading for

- **Date:** 2026-12-12.
- **Decision:** a bot that is not hunting never picks a building that another player is known to be heading for, unless every building within two steps is one of those. A hunter does not avoid anything.
- **Why:** asked for so that wandering bots do not walk into a building where a player is about to arrive, which leaves duels to the hunters and to chance meetings. Its effect on how long matches last has not been measured yet.
- **Where:** `support/bot-moves.ts` (`pickMove`, `World.headedTo`), `support/bot.ts`.

### Players start spread evenly across the map

- **Date:** 2026-12-12.
- **Decision:** the room places the players in distinct buildings spread evenly over the map instead of distinct buildings chosen at random. The players are split into rows as evenly as the grid allows, the rows are spaced evenly down the map, and the players of a row are spaced evenly along it. For 20 players on the 80-building map that is four rows of five, two cells apart. The spots are the same in every match; which player stands on which spot is random. `MATCH_ORDERED_START=1` (buildings 0, 1, 2…, used by tests) is unchanged.
- **Why:** asked for, so that a match starts with the players spread over the map rather than possibly clumped. This is a server rule, so it applies to real matches too. Its effect on how long matches last has not been measured yet.
- **Alternative not taken:** an even spread with a random building inside each region would keep the layout different from match to match. It was not chosen; the spots are the same every match.
- **Where:** `apps/server/src/room/travel.ts` (`startingBuildings`, `spreadBuildings`), `apps/server/src/__tests__/pairing.test.ts`.

### Every bot hunts once three or fewer players are left

- **Date:** 2026-12-12.
- **Decision:** a bot hunts when the match is down to three players or fewer (as that bot knows it), whatever the time and whether or not it drew into the half that hunts from five minutes. The time rules (half of the bots from 5 minutes, all from 10 minutes) are unchanged.
- **Why:** in the load runs the last two players sometimes wandered for 10 to 18 s at the fast pace (about 2 to 3 production minutes) before the 10-minute mark made them hunters, and met within 4 to 6 s once they did. Hunting from three left removes most of that wandering. The effect on match length has not been measured yet.
- **Where:** `support/bot-moves.ts` (`isHunting`, `HUNT_ALL_WHEN_ALIVE`), `support/bot.ts`.

### Bots know only what the room announces

- **Decision:** a bot sees trips (and who was killed), not players standing in buildings.
- **Why:** a real client has the same information, so bots do not find each other faster than a real player could.

### Three bots a match drop their connection

- **Date:** 2026-12-11, commit `2132534`.
- **Decision:** the load test makes three bots per match close their connection 5 minutes in (30 s at the fast pace) and reconnect 20 s later (2 s). The `bots-match` integration test uses one.
- **Why:** it exercises the absent timer, the liveness checks and reconnecting during a duel or a trip, at the proportion real play shows.
- **Where:** `support/bot.ts` (`dropAtMs`, `reconnectDelayMs`).

## CI and releases

### The integration job is skipped on `main` for a commit that already passed

- **Decision:** on a push to `main`, the integration job first checks whether the same commit already passed it on a branch. If so, it skips the rest.
- **Why:** the commit was already tested; repeating a two-minute suite on `main` adds nothing.
- **Where:** `.github/workflows/ci.yml`.

### The typecheck and unit test job is skipped on `main` the same way

- **Date:** 2026-12-12, commit `1862bcd`.
- **Decision:** the same lookup was added to the "Typecheck and unit tests" job. A skipped job still reports success, in a few seconds. If the branch run had not finished or had failed, `main` runs everything.
- **Why:** with only the integration job skipped, `main` still repeated lint, typecheck, unit tests, builds and dry runs for a commit that had passed them. The change took the `main` run from about 30 s to about 3 s.
- **Where:** `.github/workflows/ci.yml`.

### `main` is only moved by fast-forward, after a green branch run

- **Decision:** `main` is updated only as a fast-forward of a commit whose branch CI passed. No force pushes, no merges, no pull requests unless asked.
- **Why:** it keeps `main` linear and means everything on `main` has already been tested as a branch.
- **Where:** `scripts/ship-main.sh` (`bun run ci:ship <sha>`).

### CI is watched by scripts kept in the repo

- **Date:** 2026-12-12, commit `246aae7`.
- **Decision:** `scripts/ci-watch.sh` and `scripts/ship-main.sh` are in the repo, with `bun run ci:watch` and `bun run ci:ship`, and they wait with `timeout N tail -f /dev/null` instead of `sleep`.
- **Why:** the scripts lived only in a temporary scratch folder, so nobody else could use them. `sleep` is not allowed in our shell workflow.
- **Where:** `docs/ci-scripts.md`.

### The dev D1 database id is committed

- **Date:** 2026-12-12.
- **Decision:** `apps/server/wrangler.jsonc` holds the real id of `rpg-global-db-dev` in the default (dev) environment. The prod id stays the placeholder `REPLACE_WITH_PROD_D1_ID` until the prod database is created.
- **Why:** a deploy cannot find the database while the id is a placeholder, and a database id is an identifier, not a secret. Committing it means every checkout deploys to the same dev database. The database is in Cloudflare's WNAM (Western North America) region, created with `wrangler d1 create rpg-global-db-dev --location wnam`. A D1 database cannot be moved afterwards.
- **Rejected:** keeping the id out of the repo with a local edit (every checkout has to repeat it and can drift), and substituting it from an environment variable at deploy time (extra code for an identifier that is not sensitive).
- **Where:** `apps/server/wrangler.jsonc`, `README.md` (Deployment, one-time setup).

## Documentation

### The root README is the entry point; `docs/` holds the detail

- **Decision:** `README.md` at the root describes the system and how to run it, and links to `docs/` for the long guides: contributing, configuration, the client, troubleshooting, integration tests, bots, load tests, CI scripts and this log (the first four added on 2026-12-12). `apps/server/integration/README.md` only points to `docs/`.
- **Why:** there were two overlapping integration READMEs and a load-test paragraph in the root README that repeated the settings. One place per topic means one place to update.
- **Where:** `README.md`, `docs/`.

### Document for people who were not in the conversation

- **Decision:** update the docs with every decision and code change, and write them so a developer who has only the docs can follow them.
- **Why:** reasons that live only in a chat are lost. This log and the docs are where they are kept.

### Checks before a push match what changed

- **Date:** 2026-12-12.
- **Decision:** before pushing, run the checks that apply to the change (a docs-only change needs lint; server code needs lint, typecheck, unit and Durable Object tests and the dry runs; and so on) and say which were skipped and why. CI still runs everything. The table is in `docs/contributing.md`.
- **Why:** running every check for a change that cannot affect them costs time and tells nothing.
- **Where:** `docs/contributing.md`, and the working-rules file at the repo root.

### Working rules are in one file at the repo root

- **Date:** 2026-12-12.
- **Decision:** the rules for how changes are made (which checks run without asking, what needs approval, one commit per change with its docs, pushing the branch, fast-forwarding `main` after a green branch run, one pre-approved CI fix, asking before remote deploys and migrations) are kept in one working-rules file at the repo root.
- **Why:** they were being restated in conversation. One file is the single place to read and change them. Docs are updated in the same commit as the change so the repo never describes behaviour it no longer has.
- **Where:** the working-rules file at the repo root.

### The CI scripts stop when GitHub requests fail

- **Date:** 2026-12-12.
- **Decision:** `ci:watch` and `ci:ship` retry a failed GitHub request twice (three tries, five seconds apart), then print `gh`'s message and exit 1. `ci:ship` also exits 1 if its push to `main` is refused, and waits at most a minute for the `main` run to register.
- **Why:** after the repository was renamed, `origin` still held the old name and every request failed. The scripts took each failure for "not finished yet" and waited indefinitely, with no output.
- **Where:** `scripts/ci-watch.sh`, `scripts/ship-main.sh`, `docs/ci-scripts.md`, `docs/troubleshooting.md`.

### The CI scripts take the repository name from package.json

- **Date:** 2026-12-12.
- **Decision:** `ci:watch` and `ci:ship` read the repository from `repository` in `package.json` (`github:owner/name`), then fall back to the `origin` remote. `REPO=owner/name` still overrides both. Renaming the repository means updating that field.
- **Why:** a recreated checkout brought back the old `origin` URL after the rename, and every request through it failed. The name in `package.json` is committed with the code, so it cannot drift per checkout.
- **Where:** `package.json`, `scripts/ci-watch.sh`, `scripts/ship-main.sh`, `docs/ci-scripts.md`, `docs/troubleshooting.md`.
