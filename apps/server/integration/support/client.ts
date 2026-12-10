/**
 * A scripted game client over the real HTTP API and WebSocket protocol, plus small polling helpers.
 */
import { BUILDINGS } from "shared/map-zones";
import type { BattleState, ClientMessage, DuelAction, ServerMessage } from "shared/protocol";
import type { TestServer } from "./server";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls `cond` until it is true or `timeoutMs` elapses (then throws, naming `label`). */
export async function waitUntil(cond: () => boolean, timeoutMs: number, label: string, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    await sleep(intervalMs);
  }
}

export type ApiResult = { status: number; json: any };

/** POSTs JSON to an API route with the user's session token (no body unless one is given). */
export async function post(server: TestServer, path: string, userId: string, body?: unknown): Promise<ApiResult> {
  const res = await fetch(server.baseUrl + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${await server.token(userId)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/**
 * HTTP status of a WebSocket upgrade request, without completing the upgrade. Only meaningful for
 * requests the server refuses (any success would be a 101 that `fetch` cannot represent).
 */
export async function upgradeStatus(
  server: TestServer,
  roomId: string,
  ticket: string,
  extraHeaders: Record<string, string> = {},
): Promise<number> {
  const res = await fetch(`${server.baseUrl}/ws/${roomId}?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Upgrade: "websocket", ...extraHeaders },
  });
  return res.status;
}

export type ChosenStats = { attack: number; defense: number; stamina: number };
export const DEFAULT_STATS: ChosenStats = { attack: 5, defense: 4, stamina: 3 };

/**
 * Polls `/api/join` until the player is in a match (rather than the lobby) and returns where to connect. The
 * first call carries the stats chosen for this game (like the real client after its stat-choice screen); later
 * polls carry no body.
 */
export async function waitForMatch(
  server: TestServer,
  userId: string,
  timeoutMs = 20_000,
  stats: ChosenStats = DEFAULT_STATS,
): Promise<{ roomId: string; wsTicket: string }> {
  const deadline = Date.now() + timeoutMs;
  let first = true;
  for (;;) {
    const res = await post(server, "/api/join", userId, first ? stats : undefined);
    first = false;
    if (res.status === 200 && res.json.status === "match") return res.json;
    if (res.status !== 200 || res.json.status !== "lobby") {
      throw new Error(`/api/join for ${userId}: ${res.status} ${JSON.stringify(res.json)}`);
    }
    if (Date.now() > deadline) throw new Error(`${userId} was not put into a match within ${timeoutMs}ms`);
    // The real client polls every second; `/api/join` allows 120 requests a minute per user.
    await sleep(1_000);
  }
}

export class GameClient {
  readonly messages: ServerMessage[] = [];
  selfId = "";
  x = 0;
  y = 0;
  zone: string | null = null;
  battle: BattleState | null = null;
  closeCode: number | null = null;
  /** How many "pong" replies to our "ping" frames have arrived. */
  pongs = 0;
  roomId = "";
  private ws!: WebSocket;
  private pinger: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly server: TestServer,
    readonly userId: string,
  ) {}

  /**
   * Queues in the lobby (polling `/api/join` like the real client) until the player is assigned to a match, then
   * connects to it. A match needs another player to start, so queue the others at the same time (see `joinMatch`).
   */
  static async join(
    server: TestServer,
    userId: string,
    timeoutMs = 20_000,
    stats: ChosenStats = DEFAULT_STATS,
  ): Promise<GameClient> {
    const client = new GameClient(server, userId);
    const { roomId, wsTicket } = await waitForMatch(server, userId, timeoutMs, stats);
    await client.connect(roomId, wsTicket);
    return client;
  }

  /** Queues every listed player at once and returns their connected clients, in the same order. */
  static joinMatch(
    server: TestServer,
    userIds: string[],
    statsById: Record<string, ChosenStats> = {},
  ): Promise<GameClient[]> {
    return Promise.all(userIds.map((id) => GameClient.join(server, id, 20_000, statsById[id] ?? DEFAULT_STATS)));
  }

  /** (Re)connects to the player's match using a fresh ticket from `/api/join`. */
  async reconnect(): Promise<void> {
    const res = await post(this.server, "/api/join", this.userId);
    if (res.status !== 200 || res.json.status !== "match") {
      throw new Error(`/api/join did not return a match for ${this.userId}: ${res.status} ${JSON.stringify(res.json)}`);
    }
    await this.connect(res.json.roomId, res.json.wsTicket);
  }

  /**
   * Opens the socket and resolves after the first `SYNC_STATE`; rejects if the upgrade is refused. Use
   * `connect(..., { expectSync: false })` for a player who is out or whose match is over: the room then sends
   * `ELIMINATED` or `GAME_OVER` and closes instead of syncing.
   */
  async connect(
    roomId: string,
    ticket: string,
    headers?: Record<string, string>,
    options: { expectSync?: boolean } = {},
  ): Promise<void> {
    this.roomId = roomId;
    this.closeCode = null;
    const mark = this.messages.length;
    this.ws = new WebSocket(
      `${this.server.wsUrl}/ws/${roomId}?ticket=${encodeURIComponent(ticket)}`,
      headers ? ({ headers } as any) : undefined,
    );
    this.ws.onmessage = (e) => this.onMessage(e.data as string);
    this.ws.onclose = (e) => {
      this.closeCode = e.code;
      if (this.pinger) clearInterval(this.pinger);
      this.pinger = null;
    };
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error(`WebSocket to ${roomId} failed for ${this.userId}`));
    });
    // Like the real client, ping every 5 s: the room drops a socket that has been silent for 15 s.
    const ws = this.ws;
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, 5_000);
    if (options.expectSync !== false) await this.waitFor("SYNC_STATE", undefined, 5_000, mark);
  }

  private onMessage(raw: string) {
    if (raw === "pong") {
      this.pongs++;
      return;
    }
    const m = JSON.parse(raw) as ServerMessage;
    this.messages.push(m);
    switch (m.type) {
      case "SYNC_STATE": {
        this.selfId = m.selfId;
        this.battle = m.battle;
        const me = m.players.find((p) => p.id === m.selfId);
        if (me) [this.x, this.y, this.zone] = [me.x, me.y, me.currentZoneId];
        break;
      }
      case "SNAPSHOT": {
        const me = m.players.find((p) => p.id === this.selfId);
        if (me) [this.x, this.y, this.zone] = [me.x, me.y, me.currentZoneId];
        break;
      }
      case "BATTLE_STARTED":
        this.battle = m.battle;
        break;
      case "ROUND_RESOLVED":
        if (this.battle?.id === m.battleId) {
          this.battle = {
            ...this.battle,
            rounds: [...this.battle.rounds, m.round],
            ...(m.next
              ? { round: m.next.round, roundStartedAt: m.next.startedAt, roundEndsAt: m.next.endsAt, myAction: null }
              : {}),
          };
        }
        break;
      case "BATTLE_ENDED":
        this.battle = null;
        break;
    }
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Stops the automatic pings, as a connection that died without telling anyone would. */
  stopPinging(): void {
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = null;
  }

  /** Sends a raw frame exactly as given (for malformed or binary input a real client would never send). */
  sendRaw(data: string | Uint8Array): void {
    this.ws.send(data);
  }

  /** Chooses `action` for the current round of the player's duel. */
  chooseAction(action: DuelAction): void {
    const b = this.battle;
    if (!b) throw new Error(`${this.userId} is not in a duel`);
    this.send({ type: "DUEL_ACTION", battleId: b.id, round: b.round, action });
  }

  /** Index to pass as `from` so later waits ignore everything received so far. */
  mark(): number {
    return this.messages.length;
  }

  /** All received messages of a type. */
  all<T extends ServerMessage["type"]>(type: T, from = 0): Extract<ServerMessage, { type: T }>[] {
    return this.messages.slice(from).filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }

  /** Resolves with the first message of `type` (matching `pred`) at or after index `from`. */
  async waitFor<T extends ServerMessage["type"]>(
    type: T,
    pred?: (m: Extract<ServerMessage, { type: T }>) => boolean,
    timeoutMs = 5_000,
    from = 0,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const find = () => this.all(type, from).find((m) => !pred || pred(m));
    await waitUntil(() => find() !== undefined, timeoutMs, `${this.userId} to receive ${type}`);
    return find()!;
  }

  /**
   * Walks into a building zone: horizontally to the zone's centre line, then vertically until the server
   * reports the player inside. It stops as soon as the player is inside, because entering can immediately
   * start a battle, which freezes movement.
   */
  async walkInto(zoneId: string): Promise<void> {
    const b = BUILDINGS.find((z) => z.id === zoneId);
    if (!b) throw new Error(`Unknown zone ${zoneId}`);
    const tx = b.x + b.w / 2;

    if (Math.abs(this.x - tx) > 8) {
      const sign = this.x < tx ? 1 : -1;
      this.send({ type: "WASD", dx: sign, dy: 0 });
      await waitUntil(
        () => (sign === 1 ? this.x >= tx : this.x <= tx),
        15_000,
        `${this.userId} to line up with ${zoneId}`,
        20,
      );
      this.send({ type: "WASD", dx: 0, dy: 0 });
      await sleep(80);
    }

    if (this.zone !== zoneId) {
      const sign = this.y < b.y ? 1 : -1;
      this.send({ type: "WASD", dx: 0, dy: sign });
      await waitUntil(() => this.zone === zoneId, 15_000, `${this.userId} to enter ${zoneId}`, 20);
      this.send({ type: "WASD", dx: 0, dy: 0 });
    }
  }

  /** Whether the socket is currently open. */
  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Closes the socket and waits for the close to be observed. */
  async close(code = 1000): Promise<void> {
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      this.ws.close(code);
      await waitUntil(() => this.closeCode !== null, 3_000, `${this.userId} socket to close`).catch(() => {});
    }
  }
}
