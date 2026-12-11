/**
 * Tests for `useGameRoom` against a fake WebSocket in a small DOM (happy-dom): how server messages become
 * state, how the heartbeat measures latency, and what happens when the socket closes for each reason.
 * Timers are captured, not run, so reconnect and failover steps are triggered by hand.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BattleState, DuelRound, SelfState, ServerMessage, Trip } from "shared/protocol";
import { CLOSE_ELIMINATED, CLOSE_MATCH_OVER } from "shared/protocol";
import { useGameRoom } from "../hooks/useGameRoom";

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  message(msg: ServerMessage | "pong") {
    this.onmessage?.({ data: msg === "pong" ? msg : JSON.stringify(msg) });
  }
  serverClose(code: number) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

type Timer = { fn: () => void; ms: number; id: number; live: boolean };
let timers: Timer[] = [];
const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};
const saved: Record<string, unknown> = {};
const GLOBALS = ["window", "document", "WebSocket", "IS_REACT_ACT_ENVIRONMENT"];

beforeAll(() => {
  const win = new Window({ url: "https://game.test/" });
  for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    WebSocket: FakeWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});
afterAll(() => {
  for (const k of GLOBALS) {
    if (saved[k] === undefined) delete (globalThis as Record<string, unknown>)[k];
    else (globalThis as Record<string, unknown>)[k] = saved[k];
  }
});

beforeEach(() => {
  FakeWebSocket.instances = [];
  timers = [];
  let next = 1;
  const add = (fn: () => void, ms: number) => {
    const id = next++;
    timers.push({ fn, ms, id, live: true });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const cancel = (id: unknown) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.live = false;
  };
  Object.assign(globalThis, { setTimeout: add, setInterval: add, clearTimeout: cancel, clearInterval: cancel });
});
afterEach(() => Object.assign(globalThis, real));

const selfState = (over: Partial<SelfState> = {}): SelfState => ({
  username: "Me",
  buildingId: 4,
  trip: null,
  hpHalf: 30,
  maxHpHalf: 38,
  ...over,
});

const trip = (playerId: string, over: Partial<Trip> = {}): Trip => ({
  playerId,
  username: playerId.toUpperCase(),
  from: 1,
  to: 2,
  departedAt: 1_000,
  arrivesAt: 6_000,
  ...over,
});

const battleState = (over: Partial<BattleState> = {}): BattleState => ({
  id: "b1",
  buildingId: 3,
  player1Id: "me",
  player2Id: "bob",
  fighters: [] as never,
  rounds: [],
  round: 1,
  roundStartedAt: 1000,
  roundEndsAt: 3750,
  roundMs: 2750,
  status: "ACTIVE",
  myAction: null,
  ...over,
});

const syncMsg = (over: Record<string, unknown> = {}): ServerMessage =>
  ({
    type: "SYNC_STATE",
    selfId: "me",
    serverNow: Date.now() + 5000,
    self: selfState(),
    trips: [trip("bob")],
    battle: null,
    match: { playersAlive: 2, playersTotal: 2, endsAt: 99, buildingCount: 8 },
    ...over,
  }) as unknown as ServerMessage;

type Hook = ReturnType<typeof useGameRoom>;
type Setup = { hook: () => Hook; root: Root; shard: { calls: number }; ws: () => FakeWebSocket };

async function mount(opts: { ticket?: string | null; fetch?: (room: string) => Promise<string> } = {}): Promise<Setup> {
  let current!: Hook;
  const shard = { calls: 0 };
  const fetchTicket = opts.fetch ?? (async () => "fresh");
  const ticket = opts.ticket === undefined ? "t1" : opts.ticket;
  function Probe() {
    current = useGameRoom("na-room", ticket, fetchTicket, () => void shard.calls++);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return { hook: () => current, root, shard, ws: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1] };
}
const run = (fn: () => void) => act(async () => fn());
const unmount = (s: Setup) => act(async () => s.root.unmount());

describe("useGameRoom", () => {
  test("connects to the room with the initial ticket, then syncs state", async () => {
    const s = await mount();
    expect(s.ws().url).toBe("wss://game.test/ws/na-room?ticket=t1");
    await run(() => s.ws().open());
    expect(s.hook().connected).toBe(true);
    expect(s.hook().synced).toBe(false);

    await run(() => s.ws().message(syncMsg()));
    expect(s.hook().synced).toBe(true);
    expect(s.hook().selfId).toBe("me");
    expect(s.hook().self).toEqual(selfState());
    expect(Object.keys(s.hook().trips)).toEqual(["bob"]);
    expect(s.hook().matchInfo?.playersAlive).toBe(2);
    expect(Math.abs(s.hook().clockOffsetMs - 5000)).toBeLessThan(500);
    await unmount(s);
  });

  test("trips, the player's own updates and the match count are kept as they arrive", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg()));
    await run(() =>
      s.ws().message({ type: "TRIPS_STARTED", trips: [trip("cat", { to: 7 })] } as unknown as ServerMessage),
    );
    expect(Object.keys(s.hook().trips).sort()).toEqual(["bob", "cat"]);
    expect(s.hook().trips.cat.to).toBe(7);
    // A later trip by the same player replaces the earlier one, and a batch can hold several players' trips.
    await run(() =>
      s.ws().message({
        type: "TRIPS_STARTED",
        trips: [trip("cat", { to: 5 }), trip("dan", { to: 2 })],
      } as unknown as ServerMessage),
    );
    expect(s.hook().trips.cat.to).toBe(5);
    expect(s.hook().trips.dan.to).toBe(2);
    await run(() =>
      s
        .ws()
        .message({ type: "SELF_UPDATE", self: selfState({ buildingId: 6, hpHalf: 11 }) } as unknown as ServerMessage),
    );
    expect(s.hook().self).toMatchObject({ buildingId: 6, hpHalf: 11 });
    await run(() => s.ws().message({ type: "MATCH_UPDATE", playersAlive: 1 } as unknown as ServerMessage));
    expect(s.hook().matchInfo?.playersAlive).toBe(1);
    await unmount(s);
  });

  test("a new sync replaces the trips and the player's state", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg()));
    await run(() => s.ws().message(syncMsg({ self: selfState({ buildingId: 9 }), trips: [] })));
    expect(s.hook().self?.buildingId).toBe(9);
    expect(s.hook().trips).toEqual({});
    await unmount(s);
  });

  test("a kill is announced by name, at most four are kept, and each goes away after a while", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg()));
    const kill = (w: string, l: string) =>
      run(() => s.ws().message({ type: "PLAYER_KILLED", winnerName: w, loserName: l } as unknown as ServerMessage));
    await kill("Ann", "Bob");
    expect(s.hook().announcements.map((a) => a.text)).toEqual(["Ann killed Bob"]);
    for (const n of ["C", "D", "E", "F"]) await kill("Ann", n);
    expect(s.hook().announcements.map((a) => a.text)).toEqual([
      "Ann killed C",
      "Ann killed D",
      "Ann killed E",
      "Ann killed F",
    ]);
    const expiries = timers.filter((t) => t.live && t.ms === 12_000);
    expect(expiries.length).toBe(5);
    await run(() => expiries[4].fn());
    expect(s.hook().announcements.map((a) => a.text)).toEqual(["Ann killed C", "Ann killed D", "Ann killed E"]);
    await unmount(s);
    expect(timers.filter((t) => t.live && t.ms === 12_000)).toHaveLength(0); // cleared with the connection
  });

  test("ignores malformed frames", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().onmessage?.({ data: "{not json" }));
    expect(s.hook().connected).toBe(true);
    await unmount(s);
  });

  test("pings on open and turns the pong round trip into a one-way delay", async () => {
    let now = 1000;
    const realNow = performance.now.bind(performance);
    performance.now = () => now;
    try {
      const s = await mount();
      await run(() => s.ws().open());
      expect(s.ws().sent).toEqual(["ping"]);
      now = 1120;
      await run(() => s.ws().message("pong"));
      expect(s.hook().latencyMs).toBe(60);
      await unmount(s);
    } finally {
      performance.now = realNow;
    }
  });

  test("a missing pong gives up on the socket and schedules a reconnect", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    // Two 5 s timers exist after opening: the ping interval, then the pong deadline.
    const fiveSecond = timers.filter((t) => t.live && t.ms === 5000);
    expect(fiveSecond).toHaveLength(2);
    const pongTimeout = fiveSecond[1];
    expect(pongTimeout).toBeDefined();
    await run(() => pongTimeout!.fn());
    expect(s.hook().connected).toBe(false);
    expect(timers.some((t) => t.live && t.ms >= 1000 && t.ms < 1400)).toBe(true);
    await unmount(s);
  });

  test("a duel: choice is sent and remembered, rounds are added, the result is kept until dismissed", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg({ battle: battleState() })));
    expect(s.hook().battle?.id).toBe("b1");

    await run(() => s.hook().sendDuelAction("FLEE"));
    expect(JSON.parse(s.ws().sent[1])).toEqual({ type: "DUEL_ACTION", battleId: "b1", round: 1, action: "FLEE" });
    expect(s.hook().battle?.myAction).toBe("FLEE");

    const round: DuelRound = { round: 1, firstAttackerId: "me", actions: {}, attacks: [], fledIds: [] };
    await run(() =>
      s.ws().message({
        type: "ROUND_RESOLVED",
        battleId: "b1",
        round,
        serverNow: Date.now(),
        next: { round: 2, startedAt: 4000, endsAt: 6750 },
      } as unknown as ServerMessage),
    );
    expect(s.hook().battle).toMatchObject({ round: 2, roundStartedAt: 4000, roundEndsAt: 6750, myAction: null });
    expect(s.hook().battle?.rounds).toHaveLength(1);

    // A round for some other duel is ignored.
    await run(() =>
      s.ws().message({
        type: "ROUND_RESOLVED",
        battleId: "other",
        round,
        serverNow: Date.now(),
        next: null,
      } as unknown as ServerMessage),
    );
    expect(s.hook().battle?.rounds).toHaveLength(1);

    await run(() =>
      s.ws().message({
        type: "BATTLE_ENDED",
        outcome: "fled",
        loserId: null,
        fledIds: ["me"],
        participantIds: ["me", "bob"],
        log: "x",
      } as unknown as ServerMessage),
    );
    expect(s.hook().battle).toBeNull();
    expect(s.hook().battleResult).toMatchObject({ outcome: "fled", fledIds: ["me"], opponentName: null });
    await run(() => s.hook().dismissBattleResult());
    expect(s.hook().battleResult).toBeNull();
    await unmount(s);
  });

  test("the result of a duel remembers the opponent's name from the duel screen", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    const fighters = [
      { id: "me", username: "Me" },
      { id: "bob", username: "Bob" },
    ] as never;
    await run(() => s.ws().message(syncMsg({ battle: battleState({ fighters }) })));
    await run(() =>
      s.ws().message({
        type: "BATTLE_ENDED",
        outcome: "defeat",
        loserId: "bob",
        fledIds: [],
        participantIds: ["me", "bob"],
        log: "x",
      } as unknown as ServerMessage),
    );
    expect(s.hook().battleResult?.opponentName).toBe("Bob");
    await unmount(s);
  });

  test("duel actions are not sent without a duel", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.hook().sendDuelAction("ATTACK"));
    expect(s.ws().sent).toEqual(["ping"]);
    await run(() => s.hook().sendTravel(5));
    expect(JSON.parse(s.ws().sent[1])).toEqual({ type: "TRAVEL", to: 5 });
    await unmount(s);
  });

  test("elimination and game over are recorded and the socket is not reopened", async () => {
    for (const [code, msg] of [
      [CLOSE_ELIMINATED, { type: "ELIMINATED", place: 4, playersTotal: 9 }],
      [
        CLOSE_MATCH_OVER,
        { type: "GAME_OVER", results: { matchId: "m", winnerId: "bob", endedBy: "last_standing", placements: [] } },
      ],
    ] as const) {
      const s = await mount();
      await run(() => s.ws().open());
      await run(() => s.ws().message(msg as unknown as ServerMessage));
      if (msg.type === "ELIMINATED") expect(s.hook().eliminated).toEqual({ place: 4, playersTotal: 9 });
      else expect(s.hook().gameOver?.winnerId).toBe("bob");
      timers = [];
      await run(() => s.ws().serverClose(code));
      expect(timers.filter((t) => t.live)).toHaveLength(0);
      expect(FakeWebSocket.instances.length).toBe(1);
      await unmount(s);
      FakeWebSocket.instances = [];
    }
  });

  test("close code 4001 marks the tab superseded without reconnecting; reconnectNow tries again", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    timers = [];
    await run(() => s.ws().serverClose(4001));
    expect(s.hook().superseded).toBe(true);
    expect(timers.filter((t) => t.live)).toHaveLength(0);
    await run(() => s.hook().reconnectNow());
    expect(s.hook().superseded).toBe(false);
    expect(FakeWebSocket.instances.length).toBe(2);
    await unmount(s);
  });

  test("an ordinary close reconnects with a fresh ticket after a backoff", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    timers = [];
    await run(() => s.ws().serverClose(1006));
    expect(s.hook().connected).toBe(false);
    const retry = timers.find((t) => t.live);
    expect(retry && retry.ms >= 1000 && retry.ms < 1400).toBe(true);
    await run(async () => retry!.fn());
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(s.ws().url).toContain("ticket=fresh");
    await unmount(s);
  });

  test("three connections that never open hand over to matchmaking", async () => {
    const s = await mount();
    for (let i = 0; i < 3; i++) {
      timers = [];
      await run(() => s.ws().serverClose(1006));
      if (i < 2) await run(async () => timers.find((t) => t.live)!.fn());
    }
    expect(s.shard.calls).toBe(1);
    expect(FakeWebSocket.instances.length).toBe(3);
    await unmount(s);
  });

  test("a ticket refused because the room is gone hands over to matchmaking", async () => {
    const s = await mount({
      ticket: null,
      fetch: async () => {
        throw Object.assign(new Error("gone"), { name: "RoomUnavailableError" });
      },
    });
    expect(s.shard.calls).toBe(1);
    expect(FakeWebSocket.instances.length).toBe(0);
    await unmount(s);
  });

  test("an expired session stops retrying quietly", async () => {
    const s = await mount({
      ticket: null,
      fetch: async () => {
        throw Object.assign(new Error("expired"), { name: "AuthExpiredError" });
      },
    });
    expect(s.shard.calls).toBe(0);
    expect(timers.filter((t) => t.live)).toHaveLength(0);
    await unmount(s);
  });

  test("another ticket failure retries with backoff, and the retry asks for a ticket again", async () => {
    let asked = 0;
    const s = await mount({
      ticket: null,
      fetch: async () => {
        asked++;
        if (asked === 1) throw new Error("network");
        return "second";
      },
    });
    const retry = timers.filter((t) => t.live && t.ms >= 1000);
    expect(retry).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await run(async () => retry[0].fn());
    expect(asked).toBe(2);
    expect(s.ws().url).toContain("ticket=second");
    await unmount(s);
  });

  test("unmounting closes the socket and drops the state", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg()));
    const ws = s.ws();
    await unmount(s);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
  });
});

describe("useGameRoom edge cases", () => {
  test("a tab that becomes visible again pings straight away", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message("pong"));
    expect(s.ws().sent).toEqual(["ping"]);
    await run(() => void document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event));
    expect(s.ws().sent).toEqual(["ping", "ping"]);
    await unmount(s);
  });

  test("small changes in measured delay do not cause updates", async () => {
    let now = 1000;
    const realNow = performance.now.bind(performance);
    performance.now = () => now;
    try {
      const s = await mount();
      await run(() => s.ws().open());
      now = 1120; // 120 ms round trip: 60 ms one way
      await run(() => s.ws().message("pong"));
      expect(s.hook().latencyMs).toBe(60);
      await run(() => void document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event));
      now = 1250; // 130 ms sample, smoothed to 123: still within 5 ms of 60 one way
      await run(() => s.ws().message("pong"));
      expect(s.hook().latencyMs).toBe(60);
      await run(() => void document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event));
      now = 1650; // a 400 ms sample moves the estimate clearly
      await run(() => s.ws().message("pong"));
      expect(s.hook().latencyMs).toBeGreaterThan(70);
      await unmount(s);
    } finally {
      performance.now = realNow;
    }
  });

  test("a socket that closes after the hook unmounted does not reconnect", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    const ws = s.ws();
    await unmount(s);
    timers = [];
    await run(() => ws.serverClose(1006));
    expect(timers.filter((t) => t.live)).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("a pong deadline left over from a replaced socket is ignored", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    const stale = timers.filter((t) => t.live && t.ms === 5000)[1];
    await run(() => s.hook().reconnectNow());
    expect(FakeWebSocket.instances).toHaveLength(2);
    await run(() => s.ws().open());
    await run(() => stale.fn());
    expect(s.hook().connected).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await unmount(s);
  });

  test("a new ticket for the same room is used on the next connection", async () => {
    let current: Hook | undefined;
    const fetchTicket = async () => "fresh";
    function Probe({ ticket }: { ticket: string }) {
      current = useGameRoom("na-room", ticket, fetchTicket);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe ticket="t1" />));
    expect(FakeWebSocket.instances[0].url).toContain("ticket=t1");
    await act(async () => root.render(<Probe ticket="t2" />));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1].url).toContain("ticket=t2");
    expect(current).toBeDefined();
    await act(async () => root.unmount());
  });

  test("without a room it does not connect", async () => {
    function Probe() {
      useGameRoom(null, null, null);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    expect(FakeWebSocket.instances).toHaveLength(0);
    await act(async () => root.unmount());
  });

  test("a duel starting replaces any earlier result; the last round keeps the round clock as it was", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    await run(() => s.ws().message(syncMsg({ battle: battleState() })));
    await run(() =>
      s.ws().message({
        type: "BATTLE_ENDED",
        outcome: "fled",
        loserId: null,
        fledIds: ["me"],
        participantIds: ["me", "bob"],
        log: "x",
      } as unknown as ServerMessage),
    );
    expect(s.hook().battleResult).not.toBeNull();
    await run(() =>
      s.ws().message({
        type: "BATTLE_STARTED",
        battle: battleState({ id: "b2" }),
        serverNow: Date.now(),
      } as unknown as ServerMessage),
    );
    expect(s.hook().battle?.id).toBe("b2");
    expect(s.hook().battleResult).toBeNull();

    const round: DuelRound = { round: 1, firstAttackerId: "me", actions: {}, attacks: [], fledIds: [] };
    await run(() =>
      s.ws().message({
        type: "ROUND_RESOLVED",
        battleId: "b2",
        round,
        serverNow: Date.now(),
        next: null,
      } as unknown as ServerMessage),
    );
    expect(s.hook().battle).toMatchObject({ round: 1, roundEndsAt: 3750 });
    expect(s.hook().battle?.rounds).toHaveLength(1);
    await unmount(s);
  });

  test("a socket that cannot be closed after a missed pong is still replaced", async () => {
    const s = await mount();
    await run(() => s.ws().open());
    const ws = s.ws();
    ws.close = () => {
      throw new Error("already closed");
    };
    const deadline = timers.filter((t) => t.live && t.ms === 5000)[1];
    await run(() => deadline.fn());
    expect(s.hook().connected).toBe(false);
    expect(timers.some((t) => t.live && t.ms >= 1000 && t.ms < 1400)).toBe(true);
    ws.close = () => {};
    await unmount(s);
  });
});
