/**
 * The only place the Worker calls the asynchronous Cloudflare storage and D1 APIs directly.
 *
 * Every function here has an explicit `Promise` return type, so Biome's `noFloatingPromises` rule can see when a
 * caller forgets to `await` one (it cannot see through the Cloudflare ambient types). A lint rule
 * (`biome/no-direct-cloudflare-async.grit`) bans the underlying calls everywhere else, so all async storage and
 * D1 access goes through these helpers. Synchronous calls (`transactionSync`, `ctx.storage.sql`) are not covered
 * and need no wrapper.
 */

/* biome-ignore-all lint/plugin: this file is where the banned calls are allowed to live */

/** Reads one value from Durable Object storage. */
export function storageGet<T>(storage: DurableObjectStorage, key: string): Promise<T | undefined> {
  return storage.get<T>(key);
}

/** Writes one value to Durable Object storage. */
export function storagePut(storage: DurableObjectStorage, key: string, value: unknown): Promise<void> {
  return storage.put(key, value);
}

/** Reads every value in Durable Object storage, or those matching `options` (a key prefix, a limit, ...). */
export function storageList<T>(
  storage: DurableObjectStorage,
  options?: DurableObjectListOptions,
): Promise<Map<string, T>> {
  return storage.list<T>(options);
}

/** Arms the Durable Object alarm for the given time (epoch milliseconds). */
export function storageSetAlarm(storage: DurableObjectStorage, at: number): Promise<void> {
  return storage.setAlarm(at);
}

/** The time the Durable Object alarm is armed for (epoch milliseconds), or null when none is. */
export function storageGetAlarm(storage: DurableObjectStorage): Promise<number | null> {
  return storage.getAlarm();
}

/** Clears the Durable Object alarm. */
export function storageDeleteAlarm(storage: DurableObjectStorage): Promise<void> {
  return storage.deleteAlarm();
}

/** Deletes everything in Durable Object storage. */
export function storageDeleteAll(storage: DurableObjectStorage): Promise<void> {
  return storage.deleteAll();
}

/** One parameterised D1 statement. */
export interface D1Statement {
  sql: string;
  params: ReadonlyArray<unknown>;
}

/** Runs a single D1 statement. */
export function d1Run(db: D1Database, statement: D1Statement): Promise<D1Result> {
  return db
    .prepare(statement.sql)
    .bind(...statement.params)
    .run();
}

/** Runs several D1 statements in one atomic batch. */
export function d1Batch(db: D1Database, statements: ReadonlyArray<D1Statement>): Promise<D1Result[]> {
  return db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
}

/**
 * Runs a Drizzle D1 query. Drizzle's D1 query builders are lazy thenables: nothing is sent until they are awaited, so
 * a forgotten `await` would silently skip the query, and Biome cannot see them as promises. Wrapping the builder here
 * gives it a real `Promise` type, so `noFloatingPromises` flags an unawaited call. The lint rule bans awaiting or
 * leaving a bare builder anywhere else.
 */
export function d1Query<T>(query: PromiseLike<T>): Promise<T> {
  return Promise.resolve(query);
}
