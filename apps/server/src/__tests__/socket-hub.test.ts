import { describe, expect, test } from "bun:test";
import type { ServerMessage } from "shared/protocol";
import { SocketHub } from "../room/socket-hub";

const OPEN = 1;
type FakeSocket = {
  readyState: number;
  sent: string[];
  attachment: { playerId?: string; connectedAt?: number } | null;
  reads: number;
  send(msg: string): void;
  close(): void;
  serializeAttachment(a: unknown): void;
  deserializeAttachment(): unknown;
};

const socket = (playerId: string | undefined, readyState = OPEN): FakeSocket => {
  const s: FakeSocket = {
    readyState,
    sent: [],
    attachment: playerId === undefined ? null : { playerId, connectedAt: 1 },
    reads: 0,
    send: (m) => {
      if (s.readyState !== OPEN) throw new Error("closed");
      s.sent.push(m);
    },
    close: () => {
      s.readyState = 3;
    },
    serializeAttachment: (a) => {
      s.attachment = a as FakeSocket["attachment"];
    },
    deserializeAttachment: () => {
      s.reads++;
      return s.attachment;
    },
  };
  return s;
};

/** A room context holding some sockets, that counts how often it is asked for them. */
function room(initial: FakeSocket[]) {
  const sockets = [...initial];
  const asked = { all: 0, byTag: 0 };
  const ctx = {
    getWebSockets: (tag?: string) => {
      if (tag === undefined) asked.all++;
      else asked.byTag++;
      return tag === undefined ? [...sockets] : sockets.filter((s) => s.attachment?.playerId === tag);
    },
    acceptWebSocket: (s: FakeSocket) => {
      sockets.push(s);
    },
  };
  return { hub: new SocketHub(ctx as unknown as DurableObjectState), sockets, asked };
}

const msg = { type: "MATCH_UPDATE", playersAlive: 3 } as ServerMessage;
(globalThis as { WebSocket?: unknown }).WebSocket ??= { OPEN };

describe("SocketHub", () => {
  test("the runtime is asked for the sockets once, however many messages go out", () => {
    const { hub, asked } = room([socket("a"), socket("b"), socket("c")]);
    for (let i = 0; i < 10; i++) hub.broadcast(msg);
    for (let i = 0; i < 10; i++) hub.sendToPlayers(["a", "b"], msg);
    expect(hub.openCount()).toBe(3);
    expect(hub.hasOpenSocket("a")).toBe(true);
    expect(asked.all).toBe(1);
    expect(asked.byTag).toBe(0);
  });

  test("messages reach the right sockets", () => {
    const a = socket("a");
    const b = socket("b");
    const b2 = socket("b");
    const { hub } = room([a, b, b2]);
    hub.sendToPlayers(["b"], msg);
    expect([a.sent.length, b.sent.length, b2.sent.length]).toEqual([0, 1, 1]);
    hub.broadcast(msg, b as unknown as WebSocket);
    expect([a.sent.length, b.sent.length, b2.sent.length]).toEqual([1, 1, 2]);
    expect(hub.sent).toBe(4);
  });

  test("a socket that joins is found after invalidate and accept, and one that left stops getting messages", () => {
    const a = socket("a");
    const { hub, asked } = room([a]);
    hub.broadcast(msg);
    const late = socket(undefined);
    hub.accept(late as unknown as WebSocket, "z");
    hub.broadcast(msg);
    expect(late.sent).toHaveLength(1); // accept made the hub look again
    expect(asked.all).toBe(2);
    late.readyState = 3; // the runtime closed it
    hub.invalidate();
    hub.broadcast(msg);
    expect(late.sent).toHaveLength(1);
    expect(hub.hasOpenSocket("z")).toBe(false);
    expect(hub.openCount()).toBe(1);
    expect(a.sent).toHaveLength(3);
  });

  test("a socket that closed without anyone saying so is skipped, not sent to", () => {
    const a = socket("a");
    const b = socket("b");
    const { hub } = room([a, b]);
    hub.broadcast(msg);
    b.readyState = 3;
    hub.broadcast(msg); // no invalidate: the closed state alone keeps it out
    expect([a.sent.length, b.sent.length]).toEqual([2, 1]);
    expect(hub.openPlayerIds()).toEqual(new Set(["a"]));
  });

  test("a player's id is read from the socket's attachment once", () => {
    const a = socket("a");
    expect(SocketHub.playerIdOf(a as unknown as WebSocket)).toBe("a");
    expect(SocketHub.playerIdOf(a as unknown as WebSocket)).toBe("a");
    expect(SocketHub.playerIdOf(a as unknown as WebSocket)).toBe("a");
    expect(a.reads).toBe(1);
    expect(SocketHub.playerIdOf(socket(undefined) as unknown as WebSocket)).toBeUndefined();
  });

  test("closing a player or the room closes the right sockets", () => {
    const a = socket("a");
    const b = socket("b");
    const b2 = socket("b");
    const { hub } = room([a, b, b2]);
    hub.closeSuperseded("b", b2 as unknown as WebSocket);
    expect([a.readyState, b.readyState, b2.readyState]).toEqual([OPEN, 3, OPEN]);
    hub.closePlayer("b", 4000, "x");
    expect([a.readyState, b2.readyState]).toEqual([OPEN, 3]);
    hub.closeAll(4000, "x");
    expect(a.readyState).toBe(3);
  });
});
