# Test bots

The load tests and one integration test (`bots-match`) play whole matches with scripted players called bots. This document explains what a bot does, and why it was built to act that way, so you can change one without breaking the reason it exists.

The code is in `apps/server/integration/support/`:

| File             | What is in it                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bot.ts`         | `playBot`: the loop one bot runs. Also the bots' timers and `Worlds`, which shares what bots have heard.                                             |
| `bot-moves.ts`   | The pure decisions: where to move, when to hunt, and what bots know about other players. Unit tested in `bot-moves.integration.test.ts`.             |
| `bot-matches.ts` | `startBotMatches`: joins batches of bots, keeps matches running, notices when a match ends. Also `expectMatchesFinished` and `unexpectedCloseCodes`. |
| `pace.ts`        | The timers, in production and fast versions. Every bot time is multiplied by the pace.                                                               |
| `client.ts`      | `GameClient`, the scripted client a bot drives.                                                                                                      |

## Why bots exist

A real match needs up to 20 people playing for up to 20 minutes. We want to know three things that no short, hand-written test can show:

1. **Does a whole match finish?** Every player must end up placed once, the results must agree with what players were told, and the room must wipe itself.
2. **How much load does it put on the Worker?** CPU, memory, how late duel rounds and trip arrivals are, how many storage statements a match uses.
3. **Do reconnects, forfeits and fights survive a crowd?** Many things going on at once (trips, duels, drops) is where timing bugs show up.

So the bots have to do what real players do, in the same proportions, and a match with bots has to actually end. Most of the rules below come from one of those two needs: realistic load, and matches that finish.

## What the game rules mean for a bot

A bot is easier to understand with these rules of the game in mind:

- Players stand in buildings on a map. There are four buildings per player by default (80 buildings for 20 players).
- A player in a building travels to another one. A step is the move between neighbouring buildings. A trip of one or two steps takes one or two steps' time (5 s a step in production).
- **Players inside buildings are invisible.** The room only announces _trips_ (`TRIPS_STARTED`, and the trips in `SYNC_STATE`). A bot can never see where a standing player is.
- **A duel starts at once when a player arrives in a building where another player who is not already in a duel stands.** Nothing else starts a duel.
- A duel is a series of rounds in which each player chooses Attack or Flee. The loser is out. The last player standing wins. A match that nobody finishes ends at the time limit (20 minutes in production).

Because nothing but arrival starts a duel, a match only finishes if players keep arriving where other players are. That drives the bots' design.

## What one bot does

`playBot` is one loop per bot. It looks at the client's state and does the first thing that applies:

1. **The match is over or the player is out: stop.**
2. **The connection is down:** wait for it to come back (or for the match to end).
3. **It is time to drop the connection** (droppers only): close the socket, wait, reconnect.
4. **In a duel:** choose an action once per round, then wait for the round to resolve.
5. **On a trip:** wait until it arrives.
6. **In a building:** wait for a while, then travel.

The loop is event-driven. It sleeps until the client hears something (a message changes its state) and wakes up at once, with a short safety look (`max(100 ms, 1 s × scale)`) in case it missed a wake-up. This keeps the bots' own CPU use low, so the numbers measure the Worker and not the bots.

### Moving

From a building a bot goes **one step 80% of the time and two steps 20% of the time** (`stepsToMove`). Among the buildings that far away it picks one at random (`pickMove`). If the map is too small for two steps it takes one.

A **wanderer** (a bot that is not hunting) keeps out of buildings that another player is known to be heading for (`World.headedTo`: the destinations of trips whose announced arrival has not yet passed). It leaves those out of its choice. If every building at the drawn distance is one of them, it draws from the other distance, and only when every building within two steps is one of them does it pick one of them anyway. A hunter, or a hunter falling back to a random move, does not avoid anything.

_Why:_ it is a rough picture of real play. Most trips are short hops, and some skip ahead. The proportions only need to be plausible and repeatable, not exact.

### Waiting in a building

Before it travels, a bot stays in its building for a while, because someone may arrive and start a duel. The time is random:

- **one time in five: 1 to 2 seconds,**
- **four times in five: 3 to 8 seconds.**

All times in this document are production times. At the fast pace every one is a tenth as long.

_Why random, and not a fixed time:_ two bots that both leave at the same moment, swap buildings, and wait the same time again will swap forever and never meet. This showed up when hunters used a fixed dwell: in a simulation about half of the two-hunter cases never met. Random waits break the tie. Do not replace the random wait with a constant.

### Fighting

In a duel a bot chooses once per round: **Attack nine times in ten, Flee one time in ten.**

_Why:_ Flee is a real option with its own server rules (a fled round still takes the hit, nobody is eliminated, a fled player can be fought again). A little of it in every match keeps those paths exercised under load without making matches endless.

### Dropping and coming back

A few bots per match drop their connection once and reconnect. The load test uses three per match, the `bots-match` integration test uses one.

- A dropper closes its socket **5 minutes into the match** (30 seconds at the fast pace).
- It stays away **20 seconds** (2 seconds at the fast pace), then reconnects with a fresh ticket.
- It does this once. If it was eliminated while away, the reconnect fails and the bot stops.

_Why:_ real players lose connections. This exercises the absent timer, the liveness checks, reconnecting during a duel or a trip, and a duel going on with a dropped player (default Attack). The drop time is after the early game but well before the 60-second absent limit would forfeit anyone, so the bot normally returns in time.

## Hunting: why some bots turn aggressive

Without hunting, bots wander at random. Players inside buildings are invisible, so random wandering meets rarely, and with many buildings a match can run all the way to the time limit. A load test that only ever ends at the time limit does not show how long matches really last or how the endgame loads the Worker. Hunting is how the bots make a match finish, the way real players get restless late in a match.

When a bot hunts it heads for another player instead of wandering:

- **From the 5-minute mark** (30 seconds at the fast pace), each bot still playing has a **one in two chance** of starting to hunt. The draw is made once per bot, at the start, from its own seeded random source (`seed ^ 0x5bd1e995`), so it does not depend on when the bot happens to look.
- **From the 10-minute mark** (60 seconds at the fast pace), **every bot hunts.**
- **Once three or fewer players are left in the match, every bot hunts**, at any time (`HUNT_ALL_WHEN_ALIVE`). A bot knows how many are left from the match updates it receives; until it has heard, it uses the times above.

`isHunting` in `bot-moves.ts` holds these rules.

### What a hunter knows

A bot can only know what the room announces, which is trips. `World` (one per match, shared by all that match's bots) records each player's newest announced trip. So a bot believes:

- a player who finished a trip is **in the destination building** until a later trip says otherwise,
- a player who is on a trip **is heading for its destination**,
- a player who has never been heard travelling is somewhere the bot cannot see, so it is not a target,
- a player who was killed is not a target (`PLAYER_KILLED` removes them).

_Why this limit:_ a real client has the same information. Giving bots a view of every player would make them find each other faster than any real player could and would not represent the real game.

### Where a hunter goes

`nearestOpponent` picks the known player **fewest steps away** (ties broken at random) and returns that player's building, or, for a player on a trip, the building it is heading to, because that is where it will be. `moveToward` then travels there:

- a target within two steps is the destination,
- otherwise the bot always takes a two-step move, choosing among the buildings two steps away the ones that end closest to the target (ties at random). A wanderer still moves one step 80% of the time and two steps 20% of the time.

If the bot is already in the target's building, or no one is known, it moves like a wanderer.

### Waiting for an incoming player

A hunter standing in a building that someone is heading for stays and waits for them, instead of leaving and likely missing them.

- It waits **until a duel starts**. The first arrival starts one at once, so waiting for the others adds nothing. It does not leave when the announced arrival time is reached: the room completes the arrival a few milliseconds later, and a hunter that left at that moment would be gone before the duel could start.
- It waits at most **11 seconds** (`pace.incomingWaitMs`; 1.1 seconds at the fast pace) counted from the moment it hears of the incoming player (the first one it hears of; later ones do not extend it). A trip of two steps takes 10 seconds, so 11 seconds covers the longest trip and the arrival.
- **This wait replaces the regular wait. It never adds to it.** A hunter in a building with nobody heading its way uses the regular wait (the one in five, four in five rule). A hunter with someone heading its way uses the incoming wait. The two are never added together.

The state for this (`arrivedAt`, `leaveAt`, `holdUntil`, cleared by `forgetBuilding()`) is deliberately small and is reset whenever the bot leaves the building or enters a duel.

_Why intercept and wait:_ chasing a position a player has already left is the main way hunters failed to meet. In a diagnostic run with all matches ending, the slow tails (about five survivors for 30 seconds) had most survivors in transit at the same moment, each heading for the building another had just left. Heading for where a player is going, and standing still when someone is coming, makes two hunters converge instead of chasing each other.

### Tracing the last players

When a match is slow to end, the `trace` option of `playBot` (`support/bot.ts`, types and formatting in `support/bot-trace.ts`) tells the caller what each bot does once four or fewer players are left: where it arrived and how long it will stay, whether it is waiting for somebody heading its way, and where it leaves for, with the building it is chasing and how many steps away that is. The `traceAlive` option widens that window (the load test's `LOAD_TRACE=all` records the whole match, about 900 events per game). It only reports; it draws nothing from the bot's random source, so it does not change what a bot does. `startBotMatches` collects the events per match (`roomTrace`), and the full-match load test saves the three slowest games' traces next to its report; see [load-tests.md](load-tests.md).

## Reproducibility: seeds

Everything a bot chooses at random comes from a seeded generator (`seededRandom` in `src/duel/random.ts`). A bot's seed is `seed × 1000 + batch × 100 + position`, so every bot in every batch has its own, and the same `LOAD_SEED` repeats the choices. What does not repeat is timing: the server and the operating system schedule differently from run to run, so a seeded run is similar, not identical.

## Pace and bot times

`pace.scale` is 1 for production and 0.1 for the fast pace. Every bot time is its production time multiplied by `scale`:

| Bot time                                | Production | Fast pace    |
| --------------------------------------- | ---------- | ------------ |
| Wait in a building (one time in five)   | 1 to 2 s   | 0.1 to 0.2 s |
| Wait in a building (four times in five) | 3 to 8 s   | 0.3 to 0.8 s |
| Half the bots start hunting             | 5 min      | 30 s         |
| All bots hunt                           | 10 min     | 1 min        |
| Waiting for an incoming player, at most | 11 s       | 1.1 s        |
| A dropper closes its connection         | 5 min      | 30 s         |
| A dropper stays away                    | 20 s       | 2 s          |
| Bot gives up (safety limit)             | 24 min     | 2.4 min      |
| Safety look                             | 1 s        | 100 ms       |

The server's own timers (steps, rounds, forfeits) are scaled in `pace.ts` the same way, so the bots and the server stay in proportion. If you add a bot time, multiply it by `scale`, or it will behave differently at the two paces.

## How matches are run: `startBotMatches`

`bot-matches.ts` is what both tests call:

- **Batches:** a batch is one match's worth of players. All of a batch's bots queue in the lobby at once, and the lobby starts the match when the roster is full (`MATCH_MIN_PLAYERS` = `MATCH_MAX_PLAYERS` = the players per match, with a 30-second start wait that is never reached).
- **Keeping games running:** `matches` games run at once. When one ends, a new batch is launched until `total` have been played. `lead` lets a replacement batch be joining before the game it replaces ends, so the number of running games does not dip.
- **Noticing the end:** every 100 ms a watcher checks whether anyone in a room has seen `GAME_OVER`.
- **Leaving:** when `leaveWhenOut` is on, a bot that is out calls `/api/match/leave` straight away, as a real player does, which also frees the user for the next batch.
- **Starting buildings are spread evenly across the map** (`MATCH_ORDERED_START=0`), as in production: with 20 players, four rows of five, two cells apart, with a random player on each spot. The ordered start used by most integration tests is switched off here.

## What the tests check afterwards

`expectMatchesFinished` checks, for every match, that there is exactly one set of results, every player is placed once, there is a winner for a last-standing end (or a consistent tie for a time-limit end), and every player who heard of their own elimination was told the place the results give them. `unexpectedCloseCodes` fails the test if any socket closed for a reason other than a duel loss, the end of the match or the bot's own drop.

The load test adds checks on lateness and the Worker log, and prints the report described in `docs/load-tests.md`.

## Changing a bot safely

- **Keep randomness seeded.** Draw from `rng` (or a seed derived from it), never `Math.random`.
- **Keep timers scaled.** Multiply by `pace.scale`.
- **Keep the information limit.** If a bot learns something a real client could not know, the results stop meaning anything.
- **Do not add waits together.** The incoming wait replaces the regular wait.
- **Keep the waits random.** A fixed wait brings back the swap problem.
- **Run the pure tests.** `bot-moves.integration.test.ts` needs no server and takes under a second. A change to hunting or waiting should be checked with `bun run test:load:match:quick` (ask first; it takes about 2 minutes) and compared with an earlier run: every match should end with a winner, and the match lengths should not grow.

## Related documents

- `docs/load-tests.md`: running the load tests and reading their reports.
- `docs/integration-tests.md`: the integration suite, including `bots-match`.
