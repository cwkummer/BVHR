/**
 * Optional diagnostics, off unless `MATCH_STATS=1`. When on, each room counts what it did and logs one
 * `[match-stats]` line as the match ends (messages sent and received, Durable Object storage rows read and written,
 * trips, duels and rounds), and every D1 statement logs a `[d1] read` or `[d1] write` line. The load tests read these
 * lines to report what a game costs. Nothing here changes how the game behaves.
 */
export type StatsEnv = { MATCH_STATS?: string };

export const statsEnabled = (env: StatsEnv): boolean => env.MATCH_STATS === "1";

/** What a room has done so far. The counters are plain numbers and always kept; only the storage counting needs the switch. */
export class RoomStats {
  readonly startedAt = Date.now();
  wsReceived = 0;
  trips = 0;
  duels = 0;
  rounds = 0;
  private statements = 0;
  private readonly cursors: { rowsRead: number; rowsWritten: number }[] = [];

  /** The storage with every SQL statement counted: its cursor is kept, and its rows are totalled when asked for. */
  wrap(storage: DurableObjectStorage): DurableObjectStorage {
    const sql = storage.sql;
    const exec = sql.exec.bind(sql);
    const countedSql = new Proxy(sql, {
      get: (target, prop) => {
        if (prop === "exec") {
          return (...args: Parameters<typeof exec>) => {
            const cursor = exec(...args);
            this.statements++;
            this.cursors.push(cursor);
            return cursor;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return new Proxy(storage, {
      get: (target, prop) => {
        if (prop === "sql") return countedSql;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  summary(matchId: string, players: number, wsSent: number, now: number) {
    let rowsRead = 0;
    let rowsWritten = 0;
    for (const c of this.cursors) {
      rowsRead += c.rowsRead;
      rowsWritten += c.rowsWritten;
    }
    return {
      matchId,
      players,
      seconds: Math.round((now - this.startedAt) / 100) / 10,
      wsSent,
      wsReceived: this.wsReceived,
      storageStatements: this.statements,
      storageRowsRead: rowsRead,
      storageRowsWritten: rowsWritten,
      trips: this.trips,
      duels: this.duels,
      rounds: this.rounds,
    };
  }
}

/** Logs one line per D1 statement: a read or a write. */
export function logD1(env: StatsEnv, ...statements: string[]): void {
  if (!statsEnabled(env)) return;
  for (const sql of statements) console.log(`[d1] ${/^\s*select/i.test(sql) ? "read" : "write"}`);
}

/** Options for `drizzle(env.DB, ...)` that log each statement when the diagnostics are on. */
export function d1DrizzleOptions(env: StatsEnv): { logger?: { logQuery(query: string): void } } {
  return statsEnabled(env) ? { logger: { logQuery: (query) => logD1(env, query) } } : {};
}
