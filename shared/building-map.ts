/**
 * The match map: a grid of buildings, and the trips between them. Players spend the match inside buildings and
 * travel from one to another; a trip takes `TRAVEL_STEP_MS` for every step across the grid. Pure and shared, so the
 * server (who may travel where, and when they arrive) and the client (drawing and animating) agree.
 *
 * Buildings are numbered 0..count−1 along the rows of the grid. The map has `BUILDINGS_PER_PLAYER` buildings for
 * every player in the match, laid out in `cols × rows` cells (the last row may be short). A step is one cell in
 * any of the eight directions, so the number of steps between two buildings is the larger of their column and row
 * distances.
 */

export const BUILDINGS_PER_PLAYER = 4;
/** How long one step of a trip takes (milliseconds): about 5 seconds to an adjacent building, 5 more per building between. */
export const TRAVEL_STEP_MS = 5_000;
/** A fled duel sends the fighter to an adjacent building: one step. */
export const FLEE_STEPS = 1;

export type BuildingMap = { count: number; cols: number; rows: number };

/** The map for a match with `players` players (`perPlayer` buildings each, normally `BUILDINGS_PER_PLAYER`). */
export function buildingMapFor(players: number, perPlayer: number = BUILDINGS_PER_PLAYER): BuildingMap {
  const count = Math.max(1, Math.floor(players)) * perPlayer;
  return buildingMapOfSize(count);
}

/** A map with exactly `count` buildings (a square-ish grid). */
export function buildingMapOfSize(count: number): BuildingMap {
  const cols = Math.ceil(Math.sqrt(count));
  return { count, cols, rows: Math.ceil(count / cols) };
}

export function isBuildingId(map: BuildingMap, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < map.count;
}

export function cellOf(map: BuildingMap, id: number): { col: number; row: number } {
  return { col: id % map.cols, row: Math.floor(id / map.cols) };
}

/** A building's name on the map: its row as a letter and its column as a number, like "C4". */
export function buildingLabel(map: BuildingMap, id: number): string {
  const { col, row } = cellOf(map, id);
  return `${String.fromCharCode(65 + (row % 26))}${col + 1}`;
}

/** Whole steps between two buildings (diagonals count as one step). */
export function stepsBetween(map: BuildingMap, a: number, b: number): number {
  const from = cellOf(map, a);
  const to = cellOf(map, b);
  return Math.max(Math.abs(from.col - to.col), Math.abs(from.row - to.row));
}

/** How long a trip of `steps` steps takes. */
export function travelDurationMs(steps: number, stepMs: number = TRAVEL_STEP_MS): number {
  return steps * stepMs;
}

/** The buildings one step from `id` (up to eight), in ascending order. */
export function neighbours(map: BuildingMap, id: number): number[] {
  const { col, row } = cellOf(map, id);
  const result: number[] = [];
  for (let r = row - 1; r <= row + 1; r++) {
    for (let c = col - 1; c <= col + 1; c++) {
      if (c < 0 || r < 0 || c >= map.cols || (r === row && c === col)) continue;
      const other = r * map.cols + c;
      if (other < map.count) result.push(other);
    }
  }
  return result;
}

/** A public trip: shown to everyone while it lasts. Times are epoch milliseconds on the server's clock. */
export type Trip = {
  playerId: string;
  username: string;
  from: number;
  to: number;
  departedAt: number;
  arrivesAt: number;
};

/** Where a traveller is on the grid (fractional cell coordinates) at `now`; clamped to the trip's ends. */
export function positionAlong(
  map: BuildingMap,
  trip: Pick<Trip, "from" | "to" | "departedAt" | "arrivesAt">,
  now: number,
): { col: number; row: number } {
  const span = trip.arrivesAt - trip.departedAt;
  const t = span <= 0 ? 1 : Math.min(1, Math.max(0, (now - trip.departedAt) / span));
  const a = cellOf(map, trip.from);
  const b = cellOf(map, trip.to);
  return { col: a.col + (b.col - a.col) * t, row: a.row + (b.row - a.row) * t };
}
