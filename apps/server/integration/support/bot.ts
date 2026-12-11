/**
 * The scripted players shared by the load test and the integration suite: they travel one or two steps at a time, wait in
 * buildings, fight, and a few drop their connection and come back. Five minutes into a match each bot still playing has a
 * one in two chance of turning aggressive, and ten minutes in all of them are: they wait only 1 to 2 s and head for the
 * nearest player they have heard of, to start a duel (they only know of trips, as the room announces nothing else).
 * Every time here is for the real pace and is multiplied by `pace.scale`, so a server running at a tenth of production
 * (see `pace.ts`) gets bots that are a tenth as patient.
 */
import { buildingMapOfSize } from "shared/building-map";
import { seededRandom } from "../../src/duel/random";
import { isHunting, moveToward, pickMove, World } from "./bot-moves";
import type { GameClient } from "./client";
import { sleep } from "./client";
import type { Pace } from "./pace";

/** The match must be over by then (the real pace plays to the 20-minute limit). */
export const botTimeoutMs = (pace: Pace) => 24 * 60_000 * pace.scale;

/** When a bot that drops its connection does (after its match starts), and how long it stays away. */
export const dropAtMs = (pace: Pace) => 5 * 60_000 * pace.scale;
export const reconnectDelayMs = (pace: Pace) => 20_000 * pace.scale;

/** What a match's bots have heard of everybody's trips: one `World` per match, shared by its bots. */
export class Worlds {
  private readonly byRoom = new Map<string, World>();

  /** The world of this client's match; the client's messages feed it from now on. Call it once the client is connected. */
  join(c: GameClient): World {
    let world = this.byRoom.get(c.roomId);
    if (!world) {
      world = new World(buildingMapOfSize(c.all("SYNC_STATE")[0].match.buildingCount));
      this.byRoom.set(c.roomId, world);
    }
    const heard = world;
    c.messages.forEach((m) => heard.observe(m));
    c.tap = (m) => heard.observe(m);
    return world;
  }
}

export type BotOptions = {
  pace: Pace;
  /** Everything the bot chooses at random comes from this seed. */
  seed: number;
  /** Whether this bot drops its connection once and reconnects. */
  drops: boolean;
  /** When the bot's match started (epoch ms): the hunting and dropping times count from here. */
  matchStart: number;
};

/** One bot: travels, fights, and drops once if it is a dropper. Runs until the player is out or the match is over. */
export async function playBot(c: GameClient, world: World, options: BotOptions) {
  const { pace, seed, matchStart } = options;
  const scale = pace.scale;
  /** The longest a bot goes without looking at its state, in case a wake-up is missed. */
  const lookMs = Math.max(100, 1_000 * scale);
  const finished = () => c.ended;
  const rng = seededRandom(seed);
  const dropAt = matchStart + dropAtMs(pace);
  let dropped = !options.drops;
  let lastRound = "";
  let leaveAt: number | null = null; // when to leave the building the bot is in
  // Whether this bot is one of the half that start hunting at five minutes (all of them hunt from ten minutes). The
  // draw is made now, from its own source, so that it does not depend on when a bot looks.
  const inHunterHalf = seededRandom(seed ^ 0x5bd1e995).nextInt(2) === 0;
  const hunting = () => isHunting(Date.now() - matchStart, inHunterHalf, scale);
  /** How long to stay in a building: 1 to 2 s one time in five (and always when hunting), otherwise 3 to 8 s. */
  const dwell = () =>
    scale * (hunting() || rng.nextInt(10) < 2 ? 1_000 + rng.nextInt(1_001) : 3_000 + rng.nextInt(5_001));
  const dropDue = () => !dropped && Date.now() > dropAt;
  /** Waits for `done()` (or the match to end, or the bot's drop to be due) for at most `ms`. */
  const wait = (done: () => boolean, ms: number) =>
    c.waitForChange(
      () => finished() || !c.isOpen || dropDue() || done(),
      Math.min(ms, lookMs, dropped ? ms : Math.max(1, dropAt - Date.now() + 1)),
    );
  while (!finished() && Date.now() - matchStart < botTimeoutMs(pace)) {
    if (!c.isOpen) {
      await c.nextChange(50);
      continue;
    }
    if (dropDue()) {
      dropped = true;
      await c.close();
      await sleep(reconnectDelayMs(pace));
      await c.reconnect().catch(() => {}); // fails if the player was eliminated meanwhile
      continue;
    }
    const battle = c.battle;
    if (battle) {
      leaveAt = null;
      const key = `${battle.id}:${battle.round}`;
      if (key !== lastRound) {
        lastRound = key;
        c.chooseAction(rng.nextInt(10) === 0 ? "FLEE" : "ATTACK");
      }
      await wait(() => c.battle !== battle, lookMs); // a round resolved, or the duel ended
      continue;
    }
    const here = c.building;
    if (here === null) {
      leaveAt = null;
      await wait(() => c.building !== null || c.battle !== null, lookMs);
      continue;
    }
    // In a building: stay a while, as somebody may arrive and fight, then go one or two steps.
    leaveAt ??= Date.now() + dwell();
    const left = leaveAt - Date.now();
    if (left > 0) {
      await wait(() => c.battle !== null || c.building !== here, left);
      continue;
    }
    leaveAt = null;
    const hunts = hunting();
    const target = hunts ? world.nearestOpponent(c.selfId, here, rng, Date.now()) : null;
    if (hunts && target === null && world.destinations(c.selfId).length > 0) {
      // Everyone this bot knows of is on a trip: wait a beat for one to arrive rather than chase one across the map.
      leaveAt = Date.now() + scale * (500 + rng.nextInt(501));
      continue;
    }
    let to = target === null ? pickMove(world.map, here, rng) : moveToward(world.map, here, target, rng);
    if (to === here) to = pickMove(world.map, here, rng);
    c.send({ type: "TRAVEL", to });
    await c.waitForChange(() => c.building !== here || c.battle !== null || finished(), 3_000);
  }
}
