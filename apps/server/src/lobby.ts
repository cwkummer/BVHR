/**
 * The regional lobby Durable Object (`Lobby`, one per region). Players waiting for a game queue here. Once
 * `minPlayers` are queued a countdown of `startWaitSeconds` begins; when it ends (or the queue holds
 * `maxPlayers`) the first `maxPlayers` queued players become the fixed roster of a new match: the lobby
 * creates the match's `GameRoom`, records the match in D1 and assigns each player to it (`users.match_id`).
 * From then on the player's `/api/join` leads to that match, never back here.
 *
 * Players have no connection to the lobby. They poll `/api/join`, which calls `poll()` for a player who is already
 * queued and `join()` otherwise; each call counts as "still here", and a player who has not been seen for `STALE_MS` is dropped from the queue.
 *
 * Starting a match takes several steps (create room, write D1) and may be interrupted, so the chosen roster
 * is saved first as `pending` and the steps are repeated until they all succeed; each step is idempotent.
 */
import { DurableObject } from "cloudflare:workers";
import type { LobbyStatus } from "shared/protocol";
import { type Continent, newMatchId } from "shared/shard-config";
import { d1Batch, d1Run, storageDeleteAlarm, storageGet, storagePut, storageSetAlarm } from "./cf-async";
import type { Env } from "./index";
import { matchConfigFromEnv } from "./match-config";
import { logD1 } from "./match-stats";
import type { PlayerDuelStats } from "./player-identity";
import { locationHintFor } from "./regions";

/** A queued player who has not polled for this long has left. Clients poll every second. */
export const LOBBY_STALE_MS = 3_000;
const START_RETRY_MS = 2_000;

type QueueEntry = { userId: string; username: string; stats: PlayerDuelStats };
type Pending = { matchId: string; players: (PlayerDuelStats & { id: string; username: string })[] };
/** What the lobby answers a queued player: where it stands, and `matched` when this very call started their match. */
export type LobbyReply = LobbyStatus & { matched?: true };
type LobbyState = { region: Continent; queue: QueueEntry[]; startsAt: number | null; pending: Pending | null };

export class Lobby extends DurableObject<Env> {
  private loaded: LobbyState | null = null;
  // When each queued player last asked. Kept in memory only: it changes on every poll, and saving it would write the
  // whole queue to storage once a second per player. After a restart a saved player with no record counts as just seen (see
  // `seenAt`), and the ones who are really gone are dropped a few seconds later.
  private seen = new Map<string, number>();
  // What was last written to storage, so an unchanged state is not written again.
  private savedJson: string | null = null;
  // The time the alarm is set for: a number, null when none is set, undefined when unknown (after a restart).
  private armedAt: number | null | undefined = undefined;
  // Serializes `join` and `alarm`: starting a match awaits other objects, and nothing may interleave with it.
  private chain: Promise<unknown> = Promise.resolve();

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The saved lobby state, or null when this lobby has never been used. */
  private async loadExisting(): Promise<LobbyState | null> {
    if (!this.loaded) {
      this.loaded = (await storageGet<LobbyState>(this.ctx.storage, "state")) ?? null;
      this.savedJson = this.loaded ? JSON.stringify(this.loaded) : null;
    }
    return this.loaded;
  }

  private async load(region: Continent): Promise<LobbyState> {
    const existing = await this.loadExisting();
    if (existing) return existing;
    this.loaded = { region, queue: [], startsAt: null, pending: null };
    return this.loaded;
  }

  /** Writes the state to storage unless it is the same as what was last written. */
  private async save(state: LobbyState): Promise<void> {
    const json = JSON.stringify(state);
    if (json === this.savedJson) return;
    await storagePut(this.ctx.storage, "state", state);
    this.savedJson = json;
  }

  /** Sets the alarm for `at`, or clears it when `at` is null; leaves it alone when it is already armed early enough. */
  private async arm(at: number | null, now: number): Promise<void> {
    if (at === null) {
      if (this.armedAt !== null) await storageDeleteAlarm(this.ctx.storage);
      this.armedAt = null;
      return;
    }
    // An alarm that goes off early only finds nothing to do and sets the next one, so a later `at` needs no new write.
    if (this.armedAt !== undefined && this.armedAt !== null && this.armedAt > now && this.armedAt <= at) return;
    await storageSetAlarm(this.ctx.storage, at);
    this.armedAt = at;
  }

  /**
   * Queues the player with the stats they chose for this game (or refreshes them if already queued, replacing
   * their stats if new ones are given) and returns where the lobby stands. A player who is not queued and gives
   * no stats is not added: the result is null and they must choose first.
   */
  join(
    region: Continent,
    player: { userId: string; username: string },
    stats: PlayerDuelStats | null,
  ): Promise<LobbyReply | null> {
    return this.exclusive(async () => {
      const state = await this.load(region);
      const now = Date.now();
      const existing = state.queue.find((e) => e.userId === player.userId);
      if (existing) {
        existing.username = player.username;
        if (stats) existing.stats = stats;
      } else if (stats) {
        state.queue.push({ ...player, stats });
      } else {
        return null;
      }
      this.seen.set(player.userId, now);
      await this.advance(state, now);
      return this.reply(state, player.userId);
    });
  }

  /**
   * A queued player's poll, from the Worker, without the account read it would otherwise need: the answer for a
   * player who is queued here, or null when they are not (the Worker then takes the full route through D1). It counts
   * as "still here" exactly as `join` does, but changes nothing about the player, so it writes nothing.
   */
  poll(userId: string): Promise<LobbyReply | null> {
    return this.exclusive(async () => {
      const state = await this.loadExisting();
      if (!state?.queue.some((e) => e.userId === userId)) return null;
      const now = Date.now();
      this.seen.set(userId, now);
      await this.advance(state, now);
      return this.reply(state, userId);
    });
  }

  /**
   * Takes the player out of the queue (the countdown is cancelled if too few are left). Does nothing if they are
   * not queued.
   */
  leave(region: Continent, userId: string): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.load(region);
      const before = state.queue.length;
      state.queue = state.queue.filter((e) => e.userId !== userId);
      this.seen.delete(userId);
      if (state.queue.length !== before) await this.advance(state, Date.now());
    });
  }

  async alarm(): Promise<void> {
    await this.exclusive(async () => {
      // An alarm is only ever armed after a join, so there is state to advance; an unused lobby has nothing to do.
      this.armedAt = null; // this alarm has just gone off, so none is set now
      const state = await this.loadExisting();
      if (state) await this.advance(state, Date.now());
    });
  }

  /** When the player last asked; a player with no record (not seen since a restart) counts as seen `now`. */
  private seenAt(entry: QueueEntry, now: number): number {
    return this.seen.get(entry.userId) ?? now;
  }

  /**
   * The status for a player who has just been seen, marked `matched` when the call that saw them also started their
   * match: they are no longer queued and the match is recorded (nothing is left to retry), so they can be sent to it
   * now rather than shown an empty queue until their next poll.
   */
  private reply(state: LobbyState, userId: string): LobbyReply {
    const matched = state.pending === null && !state.queue.some((e) => e.userId === userId);
    return matched ? { ...this.status(state), matched: true } : this.status(state);
  }

  private status(state: LobbyState): LobbyStatus {
    const config = matchConfigFromEnv(this.env);
    return {
      queued: state.queue.length,
      minPlayers: config.minPlayers,
      maxPlayers: config.maxPlayers,
      startsAt: state.startsAt,
      serverNow: Date.now(),
    };
  }

  /**
   * Moves the lobby forward: finishes an interrupted start, drops players who left, begins or cancels the
   * countdown and starts a match when it is due, then saves and arms the alarm for whatever happens next.
   */
  private async advance(state: LobbyState, now: number): Promise<void> {
    const config = matchConfigFromEnv(this.env);
    let retry = false;

    if (state.pending && !(await this.commit(state))) retry = true;

    while (!retry) {
      state.queue = state.queue.filter((e) => now - this.seenAt(e, now) <= LOBBY_STALE_MS);
      if (state.queue.length < config.minPlayers) {
        state.startsAt = null;
        break;
      }
      state.startsAt ??= now + config.startWaitSeconds * 1000;
      if (state.queue.length < config.maxPlayers && now < state.startsAt) break;

      const chosen = state.queue.slice(0, config.maxPlayers);
      state.queue = state.queue.slice(config.maxPlayers);
      state.startsAt = null;
      state.pending = {
        matchId: newMatchId(state.region),
        players: chosen.map((e) => ({ id: e.userId, username: e.username, ...e.stats })),
      };
      await this.save(state);
      if (!(await this.commit(state))) retry = true;
    }

    await this.save(state);
    // Forget players who are no longer queued (dropped, or in the match just made).
    this.seen = new Map(state.queue.map((e) => [e.userId, this.seenAt(e, now)]));
    let next: number | null = null;
    if (retry) next = now + START_RETRY_MS;
    else if (state.startsAt !== null) next = state.startsAt;
    else if (state.queue.length > 0) {
      next = Math.min(...state.queue.map((e) => this.seenAt(e, now))) + LOBBY_STALE_MS + 50;
    }
    await this.arm(next, now);
  }

  /**
   * Takes each player's name from their account as the match is made. A queued player's poll no longer reads the
   * account, so a name changed while queued reaches the queue only here.
   */
  private async refreshNames(pending: Pending): Promise<void> {
    const ids = pending.players.map((p) => p.id);
    const namesSql = `SELECT id, username FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`;
    logD1(this.env, namesSql);
    const { results } = await d1Run(this.env.DB, { sql: namesSql, params: ids });
    const names = new Map((results as { id: string; username: string }[]).map((r) => [r.id, r.username]));
    for (const p of pending.players) p.username = names.get(p.id) ?? p.username;
  }

  /**
   * Creates the match's room and records the match and every player's assignment in D1. Returns false (and
   * leaves `pending` in place for a retry) if any step fails; all steps are safe to repeat.
   */
  private async commit(state: LobbyState): Promise<boolean> {
    const pending = state.pending;
    if (!pending) return true;
    const config = matchConfigFromEnv(this.env);
    try {
      await this.refreshNames(pending);
      const room = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(pending.matchId), {
        locationHint: locationHintFor(state.region),
      });
      await room.initMatch({
        matchId: pending.matchId,
        region: state.region,
        players: pending.players,
        maxMinutes: config.maxMinutes,
      });
      const statements = [
        {
          sql: "INSERT OR IGNORE INTO matches (id, region, status, created_at) VALUES (?, ?, 'ACTIVE', ?)",
          params: [pending.matchId, state.region, Date.now()],
        },
        ...pending.players.map((p) => ({
          sql: "UPDATE users SET match_id = ? WHERE id = ? AND match_id IS NULL",
          params: [pending.matchId, p.id],
        })),
      ];
      logD1(this.env, ...statements.map((s) => s.sql));
      await d1Batch(this.env.DB, statements);
      state.pending = null;
      await this.save(state);
      return true;
    } catch (err) {
      console.error(`Could not start match ${pending.matchId}; will retry:`, err);
      return false;
    }
  }
}
