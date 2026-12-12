# Load tests

Two load tests run scripted bots against a real local Worker, Durable Object and D1 (`wrangler dev`). They are not part of CI or `bun run test:integration`, and they do nothing unless `LOAD_TEST=1` is set. The `package.json` scripts set it for you. Both take minutes, so run them as background tasks.

Numbers from a local run only compare one change with another. They say little about Cloudflare's real latency.

| Test       | File                                                   | What it plays                                                                         |
| ---------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Full match | `apps/server/integration/load/full-match.load.test.ts` | Whole matches of up to 20 players, played to the end by bots.                         |
| Lobby      | `apps/server/integration/load/lobby.load.test.ts`      | A crowd of players queueing for matches, polling `/api/join` until they are assigned. |

## Scripts

| Command                              | What it runs                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `bun run test:load`                  | Both tests, with their defaults.                                               |
| `bun run test:load:match`            | The full-match test with its defaults: 1 match of 20 players at the fast pace. |
| `bun run test:load:match:quick`      | 5 matches of 20 players at once, 5 in all, at the fast pace. About 2 minutes.  |
| `bun run test:load:match:production` | 120 matches, 20 at a time, at the real pace. About 2 hours.                    |
| `bun run test:load:lobby`            | The lobby test with its defaults: 300 players arriving over 10 seconds.        |
| `bun run test:load:crowd`            | The lobby test with 1,000 players arriving over 5 seconds.                     |

Any setting below can be added in front of a script:

```sh
LOAD_MATCHES=10 LOAD_TOTAL=30 bun run test:load:match
```

## Full-match settings

All settings are environment variables.

| Variable                    | Default                                       | Meaning                                                                                                                                                                                                                                                                                              |
| --------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOAD_PLAYERS`              | 20                                            | Players per match, 2 to 20.                                                                                                                                                                                                                                                                          |
| `LOAD_MATCHES`              | 1                                             | Matches played at the same time, 1 to 100.                                                                                                                                                                                                                                                           |
| `LOAD_TOTAL`                | `LOAD_MATCHES`                                | Matches played in all. When larger, a new match is queued as soon as one ends, so `LOAD_MATCHES` stay running until the last ones finish.                                                                                                                                                            |
| `LOAD_LEAD`                 | 1                                             | Batches allowed to be joining on top of the running games, so a game's replacement has joined by the time it ends.                                                                                                                                                                                   |
| `LOAD_LEAVE`                | `lose`                                        | When players leave: `lose` (as soon as they are out) or `end` (all together after every match has finished).                                                                                                                                                                                         |
| `LOAD_SEED`                 | 1                                             | Seed for the bots' choices. Use the same seed to repeat a run.                                                                                                                                                                                                                                       |
| `LOAD_PACE`                 | fast                                          | `production` plays at the real pace. Anything else is the fast pace.                                                                                                                                                                                                                                 |
| `LOAD_TRACE`                | (four or fewer left)                          | `all` makes the bots report their moves for the whole match, not only once four or fewer players are left. The saved trace still covers the three games that spent longest at 2 players, so the file is about 900 lines per game instead of about 130. Bot-side only: the Worker does no extra work. |
| `LOAD_BUILDINGS_PER_PLAYER` | 4                                             | Buildings on the map for each player, 1 to 8.                                                                                                                                                                                                                                                        |
| `LOAD_TICK_MS`              | the Worker's own default (0)                  | `MATCH_ALARM_TICK_MS` for the run.                                                                                                                                                                                                                                                                   |
| `LOAD_MAX_P95_MS`           | 1000                                          | The 95th-percentile round lateness the test accepts. Raise it when many matches share one core (for example 3000 for 50 matches).                                                                                                                                                                    |
| `LOAD_LOG`                  | `apps/server/load-logs/full-match-<time>.log` | The usage log file, which the saved report follows. `off` turns both off.                                                                                                                                                                                                                            |

### Pace

The fast pace runs every timer at a tenth of its production length, so a match takes minutes at most. Production pace is the real game.

| Timer                          | Production | Fast   |
| ------------------------------ | ---------- | ------ |
| One travel step                | 5 s        | 500 ms |
| Duel round                     | 2.75 s     | 275 ms |
| Grace period for a late action | 250 ms     | 25 ms  |
| Match time limit               | 20 min     | 2 min  |
| No-show limit                  | 30 s       | 3 s    |
| Absent limit                   | 60 s       | 6 s    |

The bots' own timers scale the same way. They also drop their connection and reconnect, and some turn aggressive and hunt other players. The test header has the full list.

### Examples

```sh
# Quick check after a change to match code: 5 matches at once at the fast pace
bun run test:load:match:quick

# 20 matches at once, 60 in all, repeating a run with seed 7
LOAD_MATCHES=20 LOAD_TOTAL=60 LOAD_SEED=7 bun run test:load:match

# 50 matches at once, with a looser lateness limit because one core is shared
LOAD_MATCHES=50 LOAD_MAX_P95_MS=3000 bun run test:load:match

# Smaller matches (10 players) to see the effect of map size
LOAD_PLAYERS=10 LOAD_MATCHES=10 bun run test:load:match

# Compare the Worker's default (no coalescing) with a 100 ms alarm tick
LOAD_MATCHES=20 bun run test:load:match
LOAD_MATCHES=20 LOAD_TICK_MS=100 bun run test:load:match

# Real pace: 20 matches at a time, 120 in all (about 2 hours)
bun run test:load:match:production
```

## Lobby settings

| Variable          | Default                                  | Meaning                                                                   |
| ----------------- | ---------------------------------------- | ------------------------------------------------------------------------- |
| `LOAD_QUEUE`      | 300                                      | Players queueing, 2 to 1000.                                              |
| `LOAD_ARRIVAL`    | 10                                       | Seconds over which they arrive. 0 means all at once.                      |
| `LOAD_SEED`       | 1                                        | Seed for arrival times.                                                   |
| `LOAD_START_WAIT` | 3                                        | Seconds the lobby waits before starting a match that is not full.         |
| `LOAD_MAX_P95_MS` | 2000                                     | The 95th-percentile request time the test accepts.                        |
| `LOAD_LOG`        | `apps/server/load-logs/lobby-<time>.log` | The usage log file, which the saved report follows. `off` turns both off. |

### Examples

```sh
# Default: 300 players arriving over 10 seconds
bun run test:load:lobby

# 1,000 players arriving over 5 seconds
bun run test:load:crowd

# 500 players all at once
LOAD_QUEUE=500 LOAD_ARRIVAL=0 bun run test:load:lobby
```

## What the tests check

The full-match test checks that every match ends with everyone placed once, that nothing closes a socket unexpectedly, that no round resolves far later than its deadline, and that the Worker logs no crash.

The lobby test checks that nobody is lost or put in two matches, that no request fails or is rate-limited, that D1 agrees with what the players were told, and that requests stay fast.

Both then print a report. This is the end of a real report from `test:load:match:quick`:

```
  players left per running game: 9.2 at 5 min, 3.0 at 10 min; average over the run 8.1, lowest 2.0
  worker CPU and memory:       CPU 20% on average, 73% at most (of one core; main thread 19% on average, 69% at most); memory 351 MB at the start, 522 MB at most
  rounds resolved (per client): 964; lateness p50 1 ms, p95 4 ms, max 159 ms
  trip arrival reached the player: 2306 trips; lateness p50 2 ms, p95 7 ms, max 313 ms
  length of a match:            p50 66 s, p95 72 s, max 72 s
  results: 20 placed, winner load84; 20 placed, winner load2; ...
```

The report also lists message counts per type, storage statements and D1 statements per game.

The `games running at once` line samples the games running once a second, from when `LOAD_MATCHES` games were first running until the last batch was launched. When every match is in the first batch (`LOAD_TOTAL` equal to `LOAD_MATCHES`) there is nothing to sample, and the line says so.

`time at 4 players`, `time at 3 players` and `time at 2 players` give, per game, how long it lasted from the first moment a player heard that 4, 3 or 2 or fewer were left until the game was seen over (p50, p95 and max, to the 100 ms of the runner's watcher). Each value is in seconds of the run and in minutes as the real pace counts them. They are the figures to read for hunters taking long to find each other: the per-second log averages across games and hides one slow game. Games never seen at a count (a duel took the game straight past it, or it ended another way) are counted separately. The counts are `TRACKED_COUNTS` in `support/bot-matches.ts`.

## Per-game statistics

The full-match test also turns on `MATCH_STATS=1` (off by default and usable in any environment). Each room then logs one `[match-stats]` line as it ends, with the messages sent and received, the Durable Object storage rows read and written, and the trips, duels and rounds. Every D1 statement logs a `[d1] read` or `[d1] write` line. The report shows the per-game averages.

In a 50-match run on one machine, a 20-player game averaged about 2,900 messages sent to players, 370 received, 6,000 Durable Object rows read, 1,400 rows written, and 107 D1 reads and 42 D1 writes. The bots play about 7 times faster than real players, so a real game costs less.

With many matches at once, the local Worker runs out of its one core and rounds resolve late (50 matches: about half a second at the median). That says little about production, where each match has its own Durable Object.

## The usage log

Each run writes a line a second to `apps/server/load-logs/<test>-<date and time>.log`, ignored by git. It reads `/proc`, so it only works on Linux. Set `LOAD_LOG=<path>` to choose the file, or `LOAD_LOG=off` for none.

The full report that the test prints at the end is saved next to the log, with the same name and `-report.txt` in place of `.log` (for example `full-match-20261212-025214-report.txt`), and the report's last line gives its path. With `LOAD_LOG=off`, or where `/proc` is missing, no log is written and no report is saved, so redirect the output if you need it then.

The full-match test also saves a bot trace next to the log, as `-trace.txt` instead of `.log` (for example `full-match-20261212-025214-trace.txt`), with the same rules as the report. It covers the three games that spent longest at 2 players. For each, it lists in time order what the bots did once four or fewer players were left: where each arrived and how long it stays, whether it waits for somebody heading its way, and where it leaves for and why, with the building it chases and how many steps away it is. Times count from the moment two players were left, so earlier events are negative. Use it to see where the last players are while a game drags on; the events are described in [bots.md](bots.md).

Each line has the numbers the test supplies first (for the full-match test: games running, joining, ended and queued, and players left per running game on average), then the Worker's CPU and memory. CPU is a percentage of one core, so 100 is one busy core and a Worker using two cores shows 200.

- `worker_cpu_pct` counts every thread of the Worker.
- `worker_main_cpu_pct` counts only its main thread, where workerd's event loop runs. It shows how close the Worker is to its one-thread limit.

## Before you run one

- Ask first. In this repository load tests are run only with the owner's approval, because they take minutes and use the CPU.
- Run them as a background task and read the report at the end.
- Do not edit repository files while a run is going, above all anything under `apps/server/src/` or `shared/`. `wrangler dev` watches the Worker's source and reloads it when a file changes, even a comment. Every room is restarted at once, the bots stop hearing from their matches, and the run fails with `match … to finish` after the bots time out. In the per-second log it shows as Worker memory dropping by about half and Worker CPU falling to 0 with every game still "running".
- Compare runs only with the same settings, and on the same machine.
