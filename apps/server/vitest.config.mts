/**
 * Config for the Durable Object tests in `do-tests/`, which run inside the real Workers runtime (Miniflare) with the
 * bindings from `wrangler.jsonc`. Run them with `bun run test:do`. `.mts` because the server package is not ESM.
 */
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The D1 migrations are read here (in Node) and applied to the test database by `do-tests/setup.ts`.
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./drizzle-d1/migrations"),
          // A small match, so a full queue is three players.
          MATCH_MAX_PLAYERS: "3",
          // Players who never connect (the room tests have no sockets) forfeit after an hour, not 30 seconds.
          MATCH_NO_SHOW_SECONDS: "3600",
          // The alarm goes off at exactly the time wanted, so the tests can check it; one describe turns the tick on.
          MATCH_ALARM_TICK_MS: "0",
        },
      },
    })),
  ],
  test: { include: ["do-tests/**/*.test.ts"], setupFiles: ["./do-tests/setup.ts"] },
});
