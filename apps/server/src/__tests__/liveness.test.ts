/**
 * The rule for treating a silent socket as disconnected: pings every few seconds, three missed means gone.
 */
import { describe, expect, test } from "bun:test";
import {
  CLIENT_PING_MS,
  LIVENESS_CHECK_MS,
  SOCKET_SILENCE_MS,
  isSilent,
  lastHeardAt
} from "../room/liveness";

describe("socket liveness", () => {
  test("the limits leave room for missed pings and a check between them", () => {
    expect(SOCKET_SILENCE_MS).toBeGreaterThanOrEqual(3 * CLIENT_PING_MS);
    expect(LIVENESS_CHECK_MS).toBeLessThanOrEqual(CLIENT_PING_MS);
  });

  test("a socket is last heard from at its latest ping, or at connection if it has not pinged", () => {
    expect(lastHeardAt(1_000, null)).toBe(1_000);
    expect(lastHeardAt(1_000, 4_000)).toBe(4_000);
    // A ping timestamp from an earlier socket of the same player cannot make a new one look older.
    expect(lastHeardAt(9_000, 4_000)).toBe(9_000);
  });

  test("silent only after the limit has passed", () => {
    expect(isSilent(10_000, 10_000 + SOCKET_SILENCE_MS)).toBe(false);
    expect(isSilent(10_000, 10_000 + SOCKET_SILENCE_MS + 1)).toBe(true);
    expect(isSilent(10_000, 10_000, 5_000)).toBe(false);
    expect(isSilent(10_000, 15_001, 5_000)).toBe(true);
  });
});
