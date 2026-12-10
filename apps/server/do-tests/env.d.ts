// Gives `env` from "cloudflare:workers" the Worker's bindings (`Env` from src/index.ts) plus the test-only ones.
import type { D1Migration } from "cloudflare:test";
import type { Env as WorkerEnv } from "../src/index";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      /** The D1 migrations, read by `vitest.config.mts` and applied by `setup.ts`. */
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
