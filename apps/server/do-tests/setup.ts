/** Runs before each test file: gives the test database its tables, as `wrangler d1 migrations apply` would. */
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
