/**
 * Calls `poll` once, `intervalMs` after `resetKey` last changed (the parent changes it whenever an answer arrives, which
 * makes this a poll loop), and immediately when the tab becomes visible again: browsers slow timers in hidden tabs,
 * so a returning player is checked at once instead of waiting for a slow timer. Does nothing while `enabled` is false.
 */
import { useEffect } from "react";

export function useLobbyPoll(enabled: boolean, resetKey: unknown, intervalMs: number, poll: () => void): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey is not read; its change restarts the timer
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(poll, intervalMs);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, resetKey, intervalMs, poll]);
}
