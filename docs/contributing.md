# Contributing

How changes are made in this repository. Read the [README](../README.md) first for what the system is and how to run it.

## The flow of a change

1. **Work on a branch**, never on `main`.
2. **One change, one commit.** A commit holds the code, its tests and the documentation it affects. There are no separate "docs" commits for a change that has already landed.
3. **Run the checks that apply** (below) before pushing.
4. **Push the branch** and watch its CI: `bun run ci:watch <sha>` ([ci-scripts.md](ci-scripts.md)).
5. **Move `main` only by fast-forward**, once the branch CI is green: `bun run ci:ship <sha>` waits for the branch CI, fast-forwards `main` and watches the `main` run. On `main`, jobs the branch already passed are skipped, and skipped counts as green. If `main` cannot be fast-forwarded, stop and sort out why; never force-push or merge into `main`.

## Which checks to run

Match the checks to what changed, and say in the commit or the review which you skipped and why.

| What changed                                              | Run                                                                                                                             |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Documentation only (`README.md`, `docs/`, the rules file) | `bun run lint`                                                                                                                  |
| Test support or bots (`apps/server/integration/support/`) | `bun run lint`, `bun run typecheck`, and the pure test files you touched (`bot-moves`, `bot-trace`, `usage-log` need no server) |
| Server code (`apps/server/src/`)                          | `bun run lint`, `bun run typecheck`, `bun run test`, `bun run test:do`, both Worker dry runs (below)                            |
| Shared code (`shared/`)                                   | all of the above, plus the client build                                                                                         |
| Client code (`apps/client/`)                              | `bun run lint`, `bun run typecheck`, `bun run test`, `bun --filter client build`                                                |

The Worker dry runs are `cd apps/server && bunx wrangler deploy --dry-run --env=""` and the same with `--env prod`. CI runs everything, including the integration tests, on every push.

The integration tests (about 2 minutes) and load tests (minutes to hours) are slow; run them in the background when a change needs them, and say when you have not. See [integration-tests.md](integration-tests.md) and [load-tests.md](load-tests.md).

## Tests

- **Do not skip, loosen or delete a failing test to get green.** Find out why it fails. If a test really is wrong, change it in the same commit as the reason, and say so.
- **A new server timer needs a test pace.** Add a `MATCH_*` or `DUEL_*` variable for it, scale it in `paceAt` (`apps/server/integration/support/pace.ts`) and pass it through `startServer`. Otherwise the integration and load tests run it at production speed. See [configuration.md](configuration.md).
- **Do not depend on where players start.** Integration tests use `MATCH_ORDERED_START=1` (players in buildings 0, 1, 2…).
- **Each integration test uses its own users**, so a test never finds a player still in someone else's match.

## Documentation

- The [README](../README.md) is the entry point: what the system is, how to run it, the architecture. `docs/` holds the detail; the README's Documentation table lists every document.
- Write for someone who was not in the conversation. Say why, not just what.
- When you decide something that changes the code, the tests or how we work, add an entry to [decisions.md](decisions.md): date, decision, why, what was rejected, and where in the code. When a later decision replaces an earlier one, say so in both.
- A script with reuse value belongs in the repository, with a `package.json` entry and documentation, not in a scratch folder.

## Commits

- The subject says what changed, in plain words. The body says why, when that is not obvious.
- Never commit secrets (`.dev.vars`, `.env.local`, tokens) or details of private infrastructure.

## Remote systems

Deploys (`bun run deploy:dev`, `bun run deploy:prod`) and remote migrations (`bun run db:migrate:dev`, `bun run db:migrate:prod`) change shared systems: agree before running one. Dry runs and local migrations (`bun run db:migrate:local`) are safe at any time.
