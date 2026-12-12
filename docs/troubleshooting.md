# Troubleshooting

Problems you may meet while setting up or running the project locally, and what to do. For a failing integration test see [integration-tests.md](integration-tests.md#debugging-a-failure); for CI see [ci-scripts.md](ci-scripts.md).

## Setting up

**The sign-in screen says "Missing VITE_GOOGLE_CLIENT_ID".** The client was built without the Google client id. Put `VITE_GOOGLE_CLIENT_ID=<id>.apps.googleusercontent.com` in `apps/client/.env.local` and restart `bun run dev`.

**Google's button appears but sign-in fails.** The Google OAuth client must list `http://localhost:5173` as an authorized JavaScript origin, and `GOOGLE_CLIENT_ID` in `apps/server/.dev.vars` must be the same id as the client's.

**Sign-in returns a server error.** `JWT_SECRET` in `apps/server/.dev.vars` is missing or shorter than 32 characters; the Worker refuses to issue tokens without a proper one, and its log in the `wrangler dev` terminal says so. Generate one with `openssl rand -base64 48`.

**Requests fail with "no such table".** The local D1 database has not been migrated: run `bun run db:migrate:local`. A room's own SQLite migrates itself; only D1 needs this.

## Running

**`wrangler dev` refuses to start because of the compatibility date.** `compatibility_date` in `apps/server/wrangler.jsonc` is newer than the installed workerd supports. Update Wrangler first, then the date (see "Updating dependencies" in the [README](../README.md#updating-dependencies)).

**A player keeps getting dropped from the lobby queue.** The client polls every second and the server forgets a player after 3 seconds of silence. Browsers slow timers in hidden tabs, so a background tab can miss its polls. Keep the lobby tab visible; the build screen explains it when it happens.

**Two browser windows act as the same player.** They share the session in `localStorage`, and a second tab takes over the match connection (the first is told so). Use a second browser profile, signed in with another Google account, to play two players.

## Tests

**Component tests fail on typing into a text field.** Run `bun run test` from the repository root: `bunfig.toml` there preloads the fake DOM the component tests need.

**`bun run test:do` fails to start.** The Durable Object tests need Node 22.19 or newer, and `@cloudflare/vitest-plugin` must bundle a workerd at least as new as `compatibility_date`. After raising the date or updating Wrangler, update the plugin too.

**Every match in a test freezes at once.** The per-second log shows Worker memory dropping by about half and Worker CPU falling to 0, and the test fails with `match … to finish`. A file under `apps/server/src/` or `shared/` was changed during the run: `wrangler dev` reloads the Worker on any source change, even a comment, which restarts every room. Do not edit those files while an integration or load test runs, and run the test again.

**An integration file passes alone but fails in the full run.** Usually load: run fewer at once with `INTEGRATION_JOBS=2 bun run test:integration`. A boot failure ("did not become healthy in time") is often a stale `wrangler` process, a port clash or too little memory.

**A load test fails on round lateness.** Many matches on one local core make rounds late. Raise `LOAD_MAX_P95_MS` for big runs (for example 3000 for 50 matches); local numbers say little about Cloudflare. See [load-tests.md](load-tests.md).

**`bun run lint` fails on a storage or D1 call.** Direct Cloudflare storage and D1 calls are banned outside `apps/server/src/cf-async.ts`, so a forgotten `await` is caught. Use its helpers, and wrap Drizzle D1 queries in `d1Query` (see "Async Cloudflare calls" in the [README](../README.md#async-cloudflare-calls)).

## CI scripts

**`ci:watch` or `ci:ship` prints "GitHub request for <repo> failed" and exits 1.** The script could not get an answer from the GitHub API three times in a row; the line after it is `gh`'s own message. If the message says the repository was renamed or transferred, update `repository` in `package.json` to the new name, or set `REPO=owner/name` for one run. Pushing and fetching may still need `git remote set-url origin https://github.com/<owner>/<new-name>`. Otherwise check `gh auth status`. A checkout that is restored or recreated can bring back the old `origin` URL, so look at `git remote -v` when this appears after a rename.
