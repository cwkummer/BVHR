/**
 * Spike for #13: Durable Object tests that run inside the Workers runtime (`bun run` does not pick these up; they are
 * run with vitest, see `vitest.config.mts`). Not yet wired into scripts, CI or a tsconfig.
 */
// biome-ignore-all lint/plugin: spike only; Step 2 of #13 replaces the direct storage call with a cf-async helper
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";

test("alarm() on a lobby that was never used does nothing and stores nothing", async () => {
  const stub = env.LOBBY.get(env.LOBBY.idFromName("spike-unused"));
  const keys = await runInDurableObject(stub, async (lobby, state) => {
    await lobby.alarm();
    return [...(await state.storage.list()).keys()];
  });
  expect(keys).toEqual([]);
});
