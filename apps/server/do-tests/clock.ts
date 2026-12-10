/**
 * A controllable clock for the Durable Object tests: `Date` is replaced for each test and moved with `advance`.
 * It starts at the real time, because an alarm set for a time that has already passed (in real time) would run at
 * once, on its own, instead of when a test runs it.
 */
import { afterEach, beforeEach, vi } from "vitest";

export function useFakeClock(): { start: () => number; advance: (ms: number) => void } {
  let start = 0;
  beforeEach(() => {
    start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(start);
  });
  afterEach(() => vi.useRealTimers());
  return { start: () => start, advance: (ms) => void vi.setSystemTime(Date.now() + ms) };
}
