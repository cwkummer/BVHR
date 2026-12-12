/**
 * The scripted players shared by the load test and the integration suite: they travel one or two steps at a time, wait in
 * buildings, fight, and a few drop their connection and come back. Five minutes into a match each bot still playing has a
 * one in two chance of turning aggressive, and ten minutes in (or once three or fewer players are left) all of them are: they head for the
 * nearest player they have heard of, where that player is or, for one on a trip, where it is heading, to start a duel; and
 * a hunter in a building that somebody is heading for waits there until a duel starts, for 11 s (1.1 s at the fast pace) at most from when it heard of them (they only know of trips, as the room announces nothing else).
 * Every time here is for the real pace and is multiplied by `pace.scale`, so a server running at a tenth of production
 * (see `pace.ts`) gets bots that are a tenth as patient.
 */
import { buildingMapOfSize, stepsBetween } from "shared/building-map";
import { seededRandom } from "../../src/duel/random";
import { isHunting, moveToward, pickMove, World } from "./bot-moves";
import { type BotTraceDetail, type BotTraceEvent, TRACE_ALIVE } from "./bot-trace";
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
  /** Told what the bot does once four or fewer players are left (see `bot-trace.ts`); it changes nothing the bot does. */
  trace?: (event: BotTraceEvent) => void;
  /** The bot reports while this many players or fewer are left in its match (default `TRACE_ALIVE`). */
  traceAlive?: number;
};

/** One bot: travels, fights, and drops once if it is a dropper. Runs until the player is out or the match is over. */
export async function playBot(c: GameClient, world: World, options: BotOptions) {
  const { pace, seed, matchStart } = options;
  const scale = pace.scale;
  /** The longest a bot goes without looking at its state, in case a wake-up is missed. */
  const lookMs = Math.max(100, 1_000 * scale);
  const finished = () => c.ended;
  const emit = (detail: BotTraceDetail) => {
    const alive = c.playersAlive;
    if (options.trace && alive !== null && alive <= (options.traceAlive ?? TRACE_ALIVE))
      options.trace({ at: Date.now(), player: c.userId, alive, ...detail });
  };
  const rng = seededRandom(seed);
  const dropAt = matchStart + dropAtMs(pace);
  let dropped = !options.drops;
  let lastRound = "";
  // For the building the bot is in: when it arrived, when its regular wait ends, and, for a hunter that somebody is
  // heading towards, when to leave instead (that wait replaces the regular one).
  let arrivedAt: number | null = null;
  let leaveAt: number | null = null;
  let holdUntil: number | null = null;
  const forgetBuilding = () => {
    arrivedAt = null;
    leaveAt = null;
    holdUntil = null;
  };
  // Whether this bot is one of the half that start hunting at five minutes (all of them hunt from ten minutes, or when three or fewer are left). The
  // draw is made now, from its own source, so that it does not depend on when a bot looks.
  const inHunterHalf = seededRandom(seed ^ 0x5bd1e995).nextInt(2) === 0;
  const hunting = () => isHunting(Date.now() - matchStart, inHunterHalf, scale, c.playersAlive);
  /** How long to stay in a building: 1 to 2 s one time in five and 3 to 8 s the rest, for hunters too. */
  const dwell = () => scale * (rng.nextInt(10) < 2 ? 1_000 + rng.nextInt(1_001) : 3_000 + rng.nextInt(5_001));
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
      forgetBuilding();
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
      forgetBuilding();
      await wait(() => c.building !== null || c.battle !== null, lookMs);
      continue;
    }
    // In a building: stay a while, as somebody may arrive and fight, then go one or two steps. A hunter that somebody is
    // heading towards stays until a duel starts (an arrival starts one at once), for at most `pace.incomingWaitMs` (11 s,
    // or 1.1 s at the fast pace) from the moment it heard of them, and does not leave at the moment the announced arrival
    // is due, as the room completes the arrival a little after that time; that wait replaces the regular one, it does not
    // add to it.
    const now = Date.now();
    const hunts = hunting();
    if (arrivedAt === null) {
      arrivedAt = now;
      const stay = dwell();
      leaveAt = now + stay;
      emit({ kind: "arrive", building: here, stayMs: stay, hunting: hunts });
    }
    const incoming = hunts ? world.incomingTo(c.selfId, here, now) : null;
    if (incoming !== null && holdUntil === null) {
      holdUntil = now + pace.incomingWaitMs;
      emit({ kind: "hold", building: here, untilMs: pace.incomingWaitMs });
    }
    const left = (holdUntil ?? leaveAt ?? now) - now;
    if (left > 0) {
      await wait(() => c.battle !== null || c.building !== here, left);
      continue;
    }
    forgetBuilding();
    const target = hunts ? world.nearestOpponent(c.selfId, here, rng) : null;
    // A wanderer keeps out of buildings somebody is heading for (a duel there would not be of its choosing), unless
    // every building within two steps is one of them; a hunter does not mind.
    const avoid = hunts ? undefined : world.headedTo(c.selfId, Date.now());
    let to = target === null ? pickMove(world.map, here, rng, avoid) : moveToward(world.map, here, target, rng);
    if (to === here) to = pickMove(world.map, here, rng, avoid);
    emit({
      kind: "leave",
      building: here,
      to,
      target,
      away: target === null ? null : stepsBetween(world.map, here, target),
      hunting: hunts,
    });
    c.send({ type: "TRAVEL", to });
    await c.waitForChange(() => c.building !== here || c.battle !== null || finished(), 3_000);
  }
}
