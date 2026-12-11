import { storageDeleteAlarm, storageSetAlarm } from "../cf-async";

/**
 * Durable Object alarm scheduling: pure helpers for choosing the next wake-up time and a small wrapper
 * that avoids redundant storage calls.
 */

/**
 * Earliest of the given timestamps, ignoring null/undefined; null when there are none.
 */
export function earliestTime(candidates: ReadonlyArray<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const c of candidates) {
    if (c != null && (best === null || c < best)) best = c;
  }
  return best;
}

/**
 * Sets or clears the single Durable Object alarm, skipping the storage call when it already holds the
 * requested value, or one that is still to come and no later than it. An alarm that goes off early only
 * recomputes what is due and sets the next one, so a later time needs no new write.
 *
 * With a tick, a time still to come is rounded up to the next multiple of it, so everything due within one tick is
 * handled by a single alarm (every alarm costs the room the same fixed amount, however little is due). A time that has
 * already passed is not delayed.
 */
export class AlarmScheduler {
  private scheduledAt: number | null | undefined = undefined;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly tickMs = 0,
  ) {}

  /** Forget the cached alarm; call when the alarm fires or the object restarts (the real value is unknown). */
  reset(): void {
    this.scheduledAt = undefined;
  }

  /** Whether an alarm is known to be set for a time that has not come yet. */
  hasFutureAlarm(now: number = Date.now()): boolean {
    return typeof this.scheduledAt === "number" && this.scheduledAt > now;
  }

  /** Arm the alarm for `at`, or clear it when `at` is null. */
  async schedule(wanted: number | null, now: number = Date.now()): Promise<void> {
    if (wanted !== null) {
      const at = this.tickMs > 0 && wanted > now ? Math.ceil(wanted / this.tickMs) * this.tickMs : wanted;
      if (this.scheduledAt === at) return;
      if (typeof this.scheduledAt === "number" && this.scheduledAt > now && this.scheduledAt <= at) return;
      await storageSetAlarm(this.storage, at);
      this.scheduledAt = at;
    } else {
      if (this.scheduledAt === null) return;
      await storageDeleteAlarm(this.storage);
      this.scheduledAt = null;
    }
  }
}
