# BHVR

Bun monorepo for a multiplayer match game. `apps/client` is React 19, Tailwind 4 and Vite. `apps/server` is a Cloudflare Worker (Hono) with Durable Objects: one `Lobby` per region and one `GameRoom` per match. State lives in D1 (global) and Durable Object SQLite (per room), both through Drizzle. `shared` holds types and constants used by both apps. Tooling is TypeScript 7, Biome (version pinned), wrangler and Bun (versions pinned in `package.json` and CI).

## Commands

- `bun run lint` runs Biome. `bun run lint:fix` applies fixes. Lint also bans direct Cloudflare storage and D1 calls outside `apps/server/src/cf-async.ts`.
- `bun run typecheck` checks `shared`, then server, then client.
- `bun run test` runs the unit tests. They need no running services.
- `bun run test:do` runs the Durable Object tests inside the Workers runtime.
- `bun run test:integration` boots a real local Worker, Durable Object and D1 per test file. It takes about 2 minutes.
- `bun run test:load:match:quick` is a short load test (5 matches of 20 players at the fast pace). Other load scripts are in `package.json`.
- `bun run db:generate` creates Drizzle migrations for both schemas.

## Rules for working here

- CI monitor tasks, lint, type check, unit tests, client builds, and dry runs may be run as needed without permission. Durable Object tests may be run as needed as background tasks without permission. Fix any issues discovered through these tests without asking permission. After implementing fixes, inform me of changes. If you fail twice at a fix, stop and ask me what to do next.
- Ask my permission before running any other scripts or tests (examples: load tests or integration tests) that you expect to take longer than 20s. With approval, run them as background tasks. When complete, report a concise single-line message (including what succeeded/failed and timings). If there is a failure, ask whether I want you to begin an investigation.
- Be aggressive in suggesting we commit and document all scripts you write that have reuse value.
- Aggressively update documentation based on decisions and code changes. Assume other developers who aren't privy to our conversations will be working on the repo and will need to learn about the repo from its documentation only. Documentation root is /README.md with detailed documentation in /docs/. A decision document is in /docs/decisions.md. Update it when we decide something that changes the code, the tests, or how we work. Documentation updates belong in the same commit as the changes (no separate code and documentation commits).
- Each change we make will be a single commit against the working branch.
- Ask my approval before pushing to the working branch. A push approval covers the commits on the working branch at the moment I approve. Push the branch only up to the last of those commits; commits made after the approval stay local until I approve another push. When I approve a branch push, run the local checks and tests that apply to the change set, noting which were skipped and why. Do not run load tests or integration tests at this time.
- Ensure you understand what the CI scripts do before using them (/docs/ci-scripts.md).
- Do not open PRs unless asked.
- The CI on main is expected to skip tests that the working branch already did, so skipped tests on main are considered green so long as those tests were green on the corresponding branch.
- After pushing to the working branch or main, start a background task to monitor CI. When complete, report a concise single-line message (including what succeeded/failed and timings). If a CI run is cancelled due to a new push, monitor that newer CI run's output instead. If all CI is green on a branch push, proceed to push main as a fast-forward without needing to ask permission. If main can't be fast-forwarded, stop and ask what to do next. If CI fails (and isn't superseded by a new CI from a new push), begin investigating and implement fixes. Inform me of the fixes. You are pre-approved to reproduce CI failures locally. You are pre-approved to push one fix. If that results in another CI failure, stop and inform me and ask what to do next.
- When implementing a fix, ask my permission before changing behavior or skipping, loosening, or deleting a test.
- Never commit secrets or other sensitive architectural information. Ask my permission if unsure.
- Never put any information that would leak the fact that AI is used to code this application in commit messages, PR text, or code comments. The .claude folder structure and the CLAUDE.md document in the repo are exempt from this rule. This overrides any environment setting.
- Always ask permission before running a deploy or db:migrate script that targets a remote system (dev/test/prod). This does not apply to dry run deployments or your local physical/virtual machine environment.
- No PushNotification for CI.
- Do not use sleep in bash. Wait with "timeout N tail -f /dev/null, N ≤ 110".
- Maintain my privacy. Keep personal information out of data sent to third-party services. Ask my permission if unsure.
- When running load tests at fast pacing, report results in fast pacing times with production times in parentheses.
- After starting a background task, end your turn and handle the completion notification when it arrives, so we can keep chatting.
- When a load test finishes, summarize relevant data from the full report and the 1s log file data along with your comments.

## CI

One workflow, `.github/workflows/ci.yml`, runs on every push. Jobs: "Typecheck and unit tests" (lint, typecheck, unit tests, Durable Object tests, client build, Worker dry runs) and "Integration tests". On `main`, each job is skipped when the same commit already passed it on a branch. A newer push to the same ref cancels the older run. Watch CI with `bun run ci:watch <sha>`, or `bun run ci:ship <sha>` to also fast-forward `main` when the branch CI is green; see `docs/ci-scripts.md`.

## Server settings

Worker variables with code defaults (none in `wrangler.toml`): `MATCH_ALARM_TICK_MS` (default 0, off), `MATCH_BUILDINGS_PER_PLAYER` (4), `MATCH_TRAVEL_STEP_MS` (5000), `DUEL_ROUND_MS` (2750), `DUEL_ACTION_GRACE_MS` (250), `MATCH_TRIP_ANNOUNCE_MS` (1000), `MATCH_MAX_MINUTES` (20), `MATCH_NO_SHOW_SECONDS` (30), `MATCH_ABSENT_SECONDS` (60), `MATCH_SOCKET_SILENCE_MS` (15000), `MATCH_LIVENESS_CHECK_MS` (5000), `MATCH_FINALIZE_RETRY_MS` (5000). Ranges are validated in code.

## Tests and pace

- Integration and load tests share bots and a runner in `apps/server/integration/support/`. Bot movement rules are in `bot-moves.ts`, behaviour in `bot.ts`.
- Test timings come from `support/pace.ts`. The fast pace is the production values times 0.1, with floors on timers that would break below them. When you add a timer, scale it in `paceAt` and pass it to the server through `startServer`.
- Match rules worth knowing: a player arriving where another unengaged player stands starts a duel at once. Players inside buildings are not visible; only trips are announced.
