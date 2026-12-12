import { describe, expect, test } from "bun:test";
import { type BotTraceEvent, formatTrace, formatTraceEvent } from "./support/bot-trace";

const base = { player: "load7", alive: 2 };

describe("bot trace", () => {
  test("describes each kind of event with its time counted from the start", () => {
    const names = new Map<string, string>();
    const arrive: BotTraceEvent = { ...base, at: 10_000, kind: "arrive", building: 5, stayMs: 3_400, hunting: true };
    const hold: BotTraceEvent = { ...base, at: 10_500, kind: "hold", building: 5, untilMs: 800 };
    const leave: BotTraceEvent = {
      ...base,
      at: 12_000,
      kind: "leave",
      building: 5,
      to: 9,
      target: 20,
      away: 5,
      hunting: true,
    };
    expect(formatTraceEvent(arrive, 9_000, names)).toContain("+1.0 s");
    expect(formatTraceEvent(arrive, 9_000, names)).toContain("arrived at building 5, hunting, stays 3.4 s");
    expect(formatTraceEvent(hold, 9_000, names)).toContain("somebody is heading here, waits at most 0.8 s more");
    expect(formatTraceEvent(leave, 9_000, names)).toContain(
      "leaves building 5 for 9, hunting: chasing building 20 (5 steps away)",
    );
    expect(formatTraceEvent({ ...leave, target: null, away: null, hunting: false }, 9_000, names)).toContain(
      "wandering: knows of nobody to chase, moves at random",
    );
  });

  test("a trace lists a game's events in time order, with times before the start negative", () => {
    const events: BotTraceEvent[] = [
      { ...base, at: 5_000, kind: "leave", building: 1, to: 2, target: null, away: null, hunting: false },
      { ...base, at: 1_000, kind: "arrive", building: 1, stayMs: 1_000, hunting: false },
    ];
    const lines = formatTrace("Game x", events, 3_000, new Map()).split("\n");
    expect(lines[0]).toBe("Game x");
    expect(lines[1]).toContain("-2.0 s");
    expect(lines[2]).toContain("+2.0 s");
    expect(lines).toHaveLength(3);
  });
});
