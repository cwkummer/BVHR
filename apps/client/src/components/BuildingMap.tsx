/**
 * The match map: a grid of buildings the player can travel between, with the trips in progress drawn on top.
 * Nobody can see who is inside a building; the only moving things on the map are travellers (public), each shown
 * between the two buildings of their trip from the server's departure and arrival times. The player's own
 * building is outlined. A building is a button (and the list under the map offers the same trips as a menu, which
 * is easier on a phone with a large map).
 */
import { memo, useEffect, useState } from "react";
import {
  type BuildingMap as BuildingMapSize,
  buildingLabel,
  positionAlong,
  stepsBetween,
  TRAVEL_STEP_MS,
} from "shared/building-map";
import type { Trip } from "shared/protocol";

/** Maps with more buildings than this show a label only on hover/focus: the cells are too small to hold one. */
const LABELLED_UP_TO = 80; // a full 20-player match (9 × 9 cells, 80 buildings) still shows every name

/** Seconds a trip from `from` to `to` takes. */
export const tripSeconds = (map: BuildingMapSize, from: number, to: number) =>
  (stepsBetween(map, from, to) * TRAVEL_STEP_MS) / 1000;

type GridProps = {
  map: BuildingMapSize;
  /** The building the player is in; null while travelling. */
  here: number | null;
  /** The destination of the player's own trip, if any. */
  heading: number | null;
  canTravel: boolean;
  onTravel: (to: number) => void;
};

const Grid = memo(function Grid({ map, here, heading, canTravel, onTravel }: GridProps) {
  const labelled = map.count <= LABELLED_UP_TO;
  const cells = Array.from({ length: map.cols * map.rows }, (_, id) => id);
  return (
    <div
      className="grid gap-1 w-full h-full"
      style={{
        gridTemplateColumns: `repeat(${map.cols}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${map.rows}, minmax(0, 1fr))`,
      }}
    >
      {cells.map((id) => {
        if (id >= map.count) return <div key={id} aria-hidden="true" />;
        const label = buildingLabel(map, id);
        const isHere = id === here;
        const isHeading = id === heading;
        const seconds = here !== null && !isHere ? tripSeconds(map, here, id) : null;
        const tone = isHere
          ? "border-sky-400 bg-sky-900/50"
          : isHeading
            ? "border-sky-400/70 border-dashed bg-slate-800"
            : "border-amber-400/50 bg-slate-800 hover:bg-slate-700";
        return (
          <button
            key={id}
            type="button"
            disabled={!canTravel || isHere}
            onClick={() => onTravel(id)}
            title={isHere ? `${label} (you are here)` : seconds === null ? label : `${label} · ${seconds} s`}
            aria-label={
              isHere
                ? `Building ${label}, you are here`
                : seconds === null
                  ? `Building ${label}`
                  : `Travel to building ${label}, ${seconds} seconds`
            }
            className={`rounded border text-[10px] leading-none text-amber-200 enabled:cursor-pointer disabled:cursor-default ${tone}`}
          >
            {labelled || isHere || isHeading ? label : ""}
          </button>
        );
      })}
    </div>
  );
});

/** Travellers, drawn over the grid and moved every frame from their trip's timestamps. */
function Travellers({
  map,
  trips,
  selfId,
  clockOffsetMs,
}: {
  map: BuildingMapSize;
  trips: Trip[];
  selfId: string | null;
  clockOffsetMs: number;
}) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  useEffect(() => {
    if (trips.length === 0) return;
    let frame = 0;
    const tick = () => {
      setNow(Date.now() + clockOffsetMs);
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [trips.length, clockOffsetMs]);

  return (
    <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
      {trips
        .filter((t) => now < t.arrivesAt)
        .map((t) => {
          const { col, row } = positionAlong(map, t, now);
          const mine = t.playerId === selfId;
          return (
            <div
              key={t.playerId}
              data-testid={`traveller-${t.playerId}`}
              className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center"
              style={{ left: `${((col + 0.5) / map.cols) * 100}%`, top: `${((row + 0.5) / map.rows) * 100}%` }}
            >
              <span className={`block w-3 h-3 rounded-full ${mine ? "bg-sky-400" : "bg-rose-500"}`} />
              <span className="text-[10px] text-white bg-slate-950/70 rounded px-1 whitespace-nowrap">
                {t.username}
              </span>
            </div>
          );
        })}
    </div>
  );
}

type Props = {
  map: BuildingMapSize;
  selfId: string | null;
  here: number | null;
  ownTrip: Trip | null;
  trips: Trip[];
  clockOffsetMs: number;
  canTravel: boolean;
  onTravel: (to: number) => void;
};

export function BuildingMap({ map, selfId, here, ownTrip, trips, clockOffsetMs, canTravel, onTravel }: Props) {
  const [choice, setChoice] = useState("");
  const options = Array.from({ length: map.count }, (_, id) => id).filter((id) => id !== here);
  const chosen = choice === "" ? null : Number(choice);
  return (
    <div className="w-full flex flex-col items-center gap-3">
      <div
        className="relative"
        style={{
          aspectRatio: `${map.cols} / ${map.rows}`,
          width: `min(100%, calc((100vh - 16rem) * ${map.cols / map.rows}))`,
          minWidth: "16rem",
        }}
      >
        <Grid map={map} here={here} heading={ownTrip?.to ?? null} canTravel={canTravel} onTravel={onTravel} />
        <Travellers map={map} trips={trips} selfId={selfId} clockOffsetMs={clockOffsetMs} />
      </div>
      <form
        className="flex items-center gap-2 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (chosen !== null && canTravel) onTravel(chosen);
        }}
      >
        <label htmlFor="travel-to" className="text-slate-300">
          Travel to
        </label>
        <select
          id="travel-to"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          disabled={!canTravel}
          className="bg-slate-800 border border-slate-600 rounded px-2 py-1 text-white"
        >
          <option value="">Choose a building…</option>
          {options.map((id) => (
            <option key={id} value={id}>
              {here === null ? buildingLabel(map, id) : `${buildingLabel(map, id)} · ${tripSeconds(map, here, id)} s`}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={!canTravel || chosen === null}
          className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold enabled:cursor-pointer disabled:opacity-50"
        >
          Go
        </button>
      </form>
    </div>
  );
}
