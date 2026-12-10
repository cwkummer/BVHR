/**
 * Lobby tests that run inside the Workers runtime (see `vitest.config.mts`). They call the Durable Object directly,
 * so they can reach states a real request cannot, such as an alarm firing on a lobby that was never used.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { d1Run, storageList } from "../src/cf-async";

describe("the test setup", () => {
  test("the D1 migrations were applied", async () => {
    const result = await d1Run(env.DB, {
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'matches') ORDER BY name",
      params: [],
    });
    expect(result.results.map((r) => (r as { name: string }).name)).toEqual(["matches", "users"]);
  });
});

describe("Lobby.alarm", () => {
  test("on a lobby that was never used does nothing and stores nothing", async () => {
    const stub = env.LOBBY.get(env.LOBBY.idFromName("unused"));
    const keys = await runInDurableObject(stub, async (lobby, state) => {
      await lobby.alarm();
      return [...(await storageList(state.storage)).keys()];
    });
    expect(keys).toEqual([]);
  });
});
