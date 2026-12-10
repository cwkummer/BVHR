/**
 * Unit tests for the helpers that wrap the asynchronous Cloudflare APIs. Each helper must pass its arguments through
 * unchanged and hand back the underlying promise's result (or failure), so callers behave as if they had called
 * the Cloudflare API directly. The fakes below record what they were called with.
 */
import { describe, expect, test } from "bun:test";
import {
  d1Batch,
  d1Query,
  d1Run,
  storageDeleteAlarm,
  storageDeleteAll,
  storageGet,
  storageGetAlarm,
  storageList,
  storagePut,
  storageSetAlarm,
} from "../cf-async";

function fakeStorage() {
  const calls: unknown[][] = [];
  const record =
    <T>(name: string, result: T) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return Promise.resolve(result);
    };
  const storage = {
    get: record("get", "stored"),
    list: record("list", new Map([["k", 1]])),
    put: record("put", undefined),
    setAlarm: record("setAlarm", undefined),
    getAlarm: record("getAlarm", 99),
    deleteAlarm: record("deleteAlarm", undefined),
    deleteAll: record("deleteAll", undefined),
  };
  return { storage: storage as unknown as DurableObjectStorage, calls };
}

describe("Durable Object storage helpers", () => {
  test("pass their arguments straight through and return the result", async () => {
    const { storage, calls } = fakeStorage();
    expect(await storageGet<string>(storage, "k")).toBe("stored");
    await storagePut(storage, "k", { a: 1 });
    await storageSetAlarm(storage, 1234);
    expect(await storageGetAlarm(storage)).toBe(99);
    await storageDeleteAlarm(storage);
    await storageDeleteAll(storage);
    expect([...(await storageList<number>(storage, { prefix: "k" }))]).toEqual([["k", 1]]);
    expect(calls).toEqual([
      ["get", "k"],
      ["put", "k", { a: 1 }],
      ["setAlarm", 1234],
      ["getAlarm"],
      ["deleteAlarm"],
      ["deleteAll"],
      ["list", { prefix: "k" }],
    ]);
  });

  test("a failing storage call rejects the helper's promise", async () => {
    const storage = { put: () => Promise.reject(new Error("storage down")) } as unknown as DurableObjectStorage;
    await expect(storagePut(storage, "k", 1)).rejects.toThrow("storage down");
  });
});

/** A D1 stand-in that records each prepared statement, its bound parameters and the batches it was given. */
function fakeD1() {
  const prepared: { sql: string; params: unknown[] }[] = [];
  const batches: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      const statement = { sql, params: [] as unknown[] };
      prepared.push(statement);
      return {
        statement,
        bind(...params: unknown[]) {
          statement.params = params;
          return this;
        },
        run: () => Promise.resolve({ success: true, results: [], meta: {} }),
      };
    },
    batch(statements: unknown[]) {
      batches.push(statements);
      return Promise.resolve(statements.map(() => ({ success: true, results: [], meta: {} })));
    },
  };
  return { db: db as unknown as D1Database, prepared, batches };
}

describe("D1 helpers", () => {
  test("d1Run prepares, binds and runs one statement", async () => {
    const { db, prepared } = fakeD1();
    const result = await d1Run(db, { sql: "UPDATE t SET a = ?", params: [7] });
    expect(result.success).toBe(true);
    expect(prepared).toEqual([{ sql: "UPDATE t SET a = ?", params: [7] }]);
  });

  test("d1Batch sends every statement in one batch, each with its own parameters", async () => {
    const { db, prepared, batches } = fakeD1();
    const results = await d1Batch(db, [
      { sql: "INSERT INTO a VALUES (?)", params: [1] },
      { sql: "INSERT INTO b VALUES (?, ?)", params: [2, 3] },
    ]);
    expect(results).toHaveLength(2);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    expect(prepared.map((p) => [p.sql, p.params])).toEqual([
      ["INSERT INTO a VALUES (?)", [1]],
      ["INSERT INTO b VALUES (?, ?)", [2, 3]],
    ]);
  });
});

describe("d1Query", () => {
  test("runs a lazy thenable only when awaited, and returns its result", async () => {
    let ran = 0;
    const lazy: PromiseLike<number[]> = {
      // biome-ignore lint/suspicious/noThenProperty: this stands in for a Drizzle query builder, which is a lazy thenable
      then(onFulfilled, onRejected) {
        ran++;
        return Promise.resolve([1, 2]).then(onFulfilled, onRejected);
      },
    };
    const promise = d1Query(lazy);
    expect(promise).toBeInstanceOf(Promise);
    expect(await promise).toEqual([1, 2]);
    expect(ran).toBe(1);
  });

  test("a failing query rejects the returned promise", async () => {
    const failing: PromiseLike<never> = {
      // biome-ignore lint/suspicious/noThenProperty: stands in for a Drizzle query builder
      then(_onFulfilled, onRejected) {
        return Promise.reject(new Error("D1 down")).then(undefined, onRejected);
      },
    };
    await expect(d1Query(failing)).rejects.toThrow("D1 down");
  });
});
