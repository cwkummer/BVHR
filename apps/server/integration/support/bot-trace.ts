/**
 * A diagnostic for slow endings: what the bots did once a match was down to a few players. Each bot reports where it
 * arrived, what it was waiting for, and where it went and why, but only while four or fewer players are left, so the
 * trace stays short. The load test saves the slowest games' traces next to its report (`LOAD_LOG`).
 */

/** Bots report only while this many players or fewer are left in their match. */
export const TRACE_ALIVE = 4;

/** What happened: the bot arrived somewhere, waits for somebody who is heading there, or leaves. */
export type BotTraceDetail =
  | { kind: "arrive"; building: number; stayMs: number; hunting: boolean }
  | { kind: "hold"; building: number; untilMs: number }
  | { kind: "leave"; building: number; to: number; target: number | null; away: number | null; hunting: boolean };

export type BotTraceEvent = {
  /** Epoch ms. */
  at: number;
  /** The bot's user id. */
  player: string;
  /** Players left in the match, as that bot knows it. */
  alive: number;
} & BotTraceDetail;

const seconds = (ms: number) => `${ms >= 0 ? "+" : "-"}${(Math.abs(ms) / 1000).toFixed(1)} s`;

/** One line for an event, with its time counted from `from` (epoch ms). */
export function formatTraceEvent(e: BotTraceEvent, from: number, names: Map<string, string>): string {
  const who = names.get(e.player) ?? e.player;
  const head = `${seconds(e.at - from).padStart(9)}  ${who.padEnd(10)} ${e.alive} left  `;
  const mode = (hunting: boolean) => (hunting ? "hunting" : "wandering");
  switch (e.kind) {
    case "arrive":
      return `${head}arrived at building ${e.building}, ${mode(e.hunting)}, stays ${(e.stayMs / 1000).toFixed(1)} s`;
    case "hold":
      return `${head}in building ${e.building}: somebody is heading here, waits at most ${(e.untilMs / 1000).toFixed(1)} s more`;
    case "leave": {
      const aim =
        e.target === null
          ? "knows of nobody to chase, moves at random"
          : `chasing building ${e.target} (${e.away} steps away)`;
      return `${head}leaves building ${e.building} for ${e.to}, ${mode(e.hunting)}: ${aim}`;
    }
  }
}

/** The trace of one game as text; `from` is the moment its count first fell to two (or the first event). */
export function formatTrace(title: string, events: BotTraceEvent[], from: number, names: Map<string, string>): string {
  const sorted = [...events].sort((a, b) => a.at - b.at);
  return [title, ...sorted.map((e) => `  ${formatTraceEvent(e, from, names)}`)].join("\n");
}
