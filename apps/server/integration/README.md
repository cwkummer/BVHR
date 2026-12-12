# Integration tests

These tests drive a real Worker, `GameRoom` Durable Object and local D1 over HTTP and WebSockets, the same way the browser client does. Each test file boots its own `wrangler dev` against a throwaway database.

```
bun run test:integration                                   # everything, files in parallel (about 2 minutes)
cd apps/server && bun test ./integration/lobby.integration.test.ts --timeout 120000   # one file
```

The full guide is in the `docs` folder at the repository root:

- [`docs/integration-tests.md`](../../../docs/integration-tests.md): how the suite works, how to run and write tests, the list of test files with what each covers, and debugging.
- [`docs/bots.md`](../../../docs/bots.md): the scripted bots and why they act the way they do.
- [`docs/load-tests.md`](../../../docs/load-tests.md): the load tests, their settings and reports.
- [`docs/ci-scripts.md`](../../../docs/ci-scripts.md): watching CI after a push.
- [`docs/configuration.md`](../../../docs/configuration.md): the `MATCH_*` and `DUEL_*` variables the tests set.
- [`docs/troubleshooting.md`](../../../docs/troubleshooting.md): common local problems.
