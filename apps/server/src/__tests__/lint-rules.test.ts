/**
 * Proves the lint rules that protect against a forgotten `await` on Cloudflare storage and D1 still fire. Biome's
 * promise rules cannot see Cloudflare's or Drizzle's types, so the safety comes from the helpers in `cf-async.ts`, a
 * Biome type-aware rule (`noFloatingPromises`) and two Grit plugins in `biome/`. If a Biome upgrade or an edit to a
 * rule quietly stopped any of them working, nothing else would notice, so this test runs Biome on small sample files
 * and checks exactly which lines are reported.
 *
 * The samples are written to a temporary directory inside `src` (Biome needs them to sit in the project, next to the
 * real `cf-async.ts`) and removed again afterwards.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../..");
const fixtureDir = join(root, "apps/server/src/zz-lint-fixture");

const BAD = `import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { d1Query } from "../cf-async";
import { users } from "../db/d1-schema";

export function directStorage(ctx: DurableObjectState) {
  return ctx.storage.get("k");
}
export function directD1(env: { DB: D1Database }) {
  return env.DB.prepare("SELECT 1").run();
}
export async function awaitedBareBuilder(d1: DrizzleD1Database) {
  await d1.select().from(users).where(eq(users.id, "a"));
}
export function bareStatement(d1: DrizzleD1Database) {
  d1.delete(users).where(eq(users.id, "a"));
}
export async function forgottenAwait(d1: DrizzleD1Database) {
  d1Query(d1.delete(users).where(eq(users.id, "a")));
}
`;

const GOOD = `import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { d1Query, storageGet } from "../cf-async";
import { users } from "../db/d1-schema";

export async function wrapped(d1: DrizzleD1Database, storage: DurableObjectStorage) {
  const [row] = await d1Query(d1.select().from(users).where(eq(users.id, "a")));
  await d1Query(d1.delete(users).where(eq(users.id, "a")));
  return [row, await storageGet<string>(storage, "k")];
}
export function synchronous(ctx: DurableObjectState) {
  return ctx.storage.transactionSync(() => 1);
}
`;

type Diagnostic = { category: string; location: { path: string | { file: string }; start?: { line: number } } };

function lint(): { category: string; file: string; line: number }[] {
  const run = Bun.spawnSync([join(root, "node_modules/.bin/biome"), "lint", "--reporter=json", fixtureDir], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const report = JSON.parse(run.stdout.toString()) as { diagnostics: Diagnostic[] };
  return report.diagnostics.map((d) => ({
    category: d.category,
    file: (typeof d.location.path === "string" ? d.location.path : d.location.path.file).split("/").pop() ?? "",
    line: d.location.start?.line ?? 0,
  }));
}

describe("the async Cloudflare lint rules", () => {
  let found: ReturnType<typeof lint> = [];

  beforeAll(() => {
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, "bad.ts"), BAD);
    writeFileSync(join(fixtureDir, "good.ts"), GOOD);
    found = lint();
  });
  afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

  test("direct storage and D1 calls are banned", () => {
    expect(found).toContainEqual({ category: "plugin", file: "bad.ts", line: 7 });
    expect(found).toContainEqual({ category: "plugin", file: "bad.ts", line: 10 });
  });

  test("a Drizzle D1 builder is banned when awaited bare or left as a statement", () => {
    expect(found).toContainEqual({ category: "plugin", file: "bad.ts", line: 13 });
    expect(found).toContainEqual({ category: "plugin", file: "bad.ts", line: 16 });
  });

  test("a wrapper call without `await` is reported by noFloatingPromises", () => {
    expect(found).toContainEqual({ category: "lint/nursery/noFloatingPromises", file: "bad.ts", line: 19 });
  });

  test("nothing else in the bad sample is reported", () => {
    expect(found.filter((d) => d.file === "bad.ts")).toHaveLength(5);
  });

  test("wrapped and synchronous calls (including transactionSync) are not reported", () => {
    expect(found.filter((d) => d.file === "good.ts")).toEqual([]);
  });
});
