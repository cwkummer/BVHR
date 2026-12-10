/**
 * The HUD line saying where the player is, with the time left on their trip counting down.
 */
import { useEffect, useState } from "react";
import type { BuildingMap } from "shared/building-map";
import type { SelfState } from "shared/protocol";
import { placeText } from "../screen-text";

type Props = { self: SelfState | null; map: BuildingMap | null; clockOffsetMs: number };

export function PlaceLine({ self, map, clockOffsetMs }: Props) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  const travelling = Boolean(self?.trip);
  useEffect(() => {
    if (!travelling) return;
    const timer = setInterval(() => setNow(Date.now() + clockOffsetMs), 250);
    setNow(Date.now() + clockOffsetMs);
    return () => clearInterval(timer);
  }, [travelling, clockOffsetMs]);
  return <>{placeText(self, map, travelling ? now : Date.now() + clockOffsetMs)}</>;
}
