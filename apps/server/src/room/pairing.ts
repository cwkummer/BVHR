/**
 * Who fights whom inside a building. Pure, so the rule can be unit tested without a room.
 *
 * Players in a building who are not in a duel wait there in the order they arrived. The two earliest waiting players
 * fight at once, then the next two, and so on, so a newcomer fights the player waiting for them straight away, and
 * a winner fights the next player still waiting. A player left without a partner waits, and may leave at any time.
 */

/** A player standing in a building (not travelling). */
export type Occupant = {
  id: string;
  buildingId: number;
  /** When they entered the building (epoch ms). */
  arrivedAt: number;
  /** When their last trip began; breaks a tie between players who arrived together. */
  departedAt: number;
  inDuel: boolean;
};

export type PairInBuilding = { buildingId: number; first: Occupant; second: Occupant };

/** The duels to start now: in each building, waiting players are paired two by two in order of arrival. */
export function pairWaitingPlayers(occupants: Iterable<Occupant>): PairInBuilding[] {
  const waiting = new Map<number, Occupant[]>();
  for (const o of occupants) {
    if (o.inDuel) continue;
    const list = waiting.get(o.buildingId);
    if (list) list.push(o);
    else waiting.set(o.buildingId, [o]);
  }
  const pairs: PairInBuilding[] = [];
  for (const [buildingId, list] of [...waiting].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => a.arrivedAt - b.arrivedAt || a.departedAt - b.departedAt || a.id.localeCompare(b.id));
    for (let i = 0; i + 1 < list.length; i += 2) pairs.push({ buildingId, first: list[i], second: list[i + 1] });
  }
  return pairs;
}
