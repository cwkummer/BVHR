# Integration tests

These tests drive a **real** Worker, `GameRoom` Durable Object and local D1 over HTTP and WebSockets, the
same way the browser client does. Each test file boots its own `wrangler dev` against a throwaway database, with 300 ms duel rounds
(`DUEL_ROUND_MS`) instead of the production 3 seconds
(`support/server.ts`), so it starts from an empty database, never touches your `.wrangler` dev state, and needs
no network access, secrets or Google account (session tokens are signed with a test secret).

```
bun run test:integration                                   # everything (about 5 minutes)
cd apps/server && bun test ./integration/lobby.integration.test.ts --timeout 120000   # one file
```

These also run in CI (`.github/workflows/ci.yml`) on every push, in parallel with typecheck and the unit tests, and
`bun run deploy:prod` runs them before it migrates or deploys anything.

| File | Covers |
|---|---|
| `connection` | auth failures, the WebSocket upgrade (tickets bound to one match, roster-only access, forged identity header), roster messages, leaving and returning to the same match, second-tab takeover |
| `lobby` | queueing, the start countdown, a full queue starting at once, fixed rosters, players who stop polling (3 players per match, 4 s wait on this server) |
| `match` | elimination and no spectating, the last player standing winning, results, "Back to lobby", the room wiping itself, a dropped player staying in a duel until it is over and on the roster afterwards |
| `match-timeout` | a match nobody finishes ends at its time limit with the survivors sharing first place (takes about a minute) |
| `battle` | zone encounters, the whole duel sent up front and settled when its last round has been shown, fresh D1 stats and gear, exactly-once rewards, dropping out of and resuming a duel, rematch rules |
| `stats` | the one-time stat choice: accepted arrays, once only, joining needs it |
| `stats-failure` | invalid D1 data: no duel, one notice per player, automatic recovery, refused joins |
| `rate-limit` | sign-in, join and leave-match limits: 429 with `Retry-After`, per-client and per-user buckets |
| `reward-outage` | D1 down when a battle ends: players still told, reward retried with backoff, credited exactly once after recovery, survives its players leaving |

`support/client.ts` has a small scripted `GameClient` (queue and join a match, walk into a building, wait for a message) that new tests can reuse.

The D1 outage in `reward-outage` is simulated by renaming the `reward_claims` table in the Worker's local database
(the local D1 cannot be made to fail otherwise). Not covered: a real D1 outage on Cloudflare and real Google sign-in.

Note: Bun's WebSocket client reports a server-initiated close only after about 10 seconds (Chromium: about
2 seconds), so close-code assertions wait longer than a browser would.
