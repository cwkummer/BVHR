/**
 * Thin wrapper over a Durable Object's hibernatable WebSockets. Sockets are tagged with their player id,
 * so per-player lookups use the runtime's index instead of scanning every connection.
 */
import type { ServerMessage } from "shared/protocol";
import { lastHeardAt } from "./liveness";

/** Each socket's player, read from its attachment once (the attachment is written when the socket is accepted and never changes). */
const playerIds = new WeakMap<WebSocket, string | undefined>();

export class SocketHub {
  /** Messages sent to sockets since the room started (for the diagnostics in `match-stats.ts`). */
  sent = 0;
  // The room's sockets, grouped by player, kept so that a broadcast does not ask the runtime for them each time. The
  // lists are rebuilt the next time they are needed after a socket joins or goes (and are empty after a restart).
  private all: WebSocket[] | null = null;
  private byPlayer = new Map<string, WebSocket[]>();

  constructor(private readonly ctx: DurableObjectState) {}

  /** Forgets the socket lists, so the next use asks the runtime again. Call it whenever a socket joins or closes. */
  invalidate(): void {
    this.all = null;
  }

  /** Every socket of the room (open or closing). */
  private sockets(): WebSocket[] {
    if (this.all === null) {
      this.all = this.ctx.getWebSockets();
      this.byPlayer.clear();
      for (const ws of this.all) {
        const id = SocketHub.playerIdOf(ws);
        if (id) this.byPlayer.set(id, [...(this.byPlayer.get(id) ?? []), ws]);
      }
    }
    return this.all;
  }

  /** The sockets of one player. */
  private socketsOf(playerId: string): WebSocket[] {
    this.sockets();
    return this.byPlayer.get(playerId) ?? [];
  }

  /** Accepts `server` as a hibernatable socket tagged and attributed to `playerId`. */
  accept(server: WebSocket, playerId: string): void {
    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId, connectedAt: Date.now() });
    this.invalidate();
  }

  /** Open sockets with the player each belongs to and when each was last heard from (its latest ping, or its connection). */
  openSockets(): { ws: WebSocket; playerId: string; heardAt: number }[] {
    const sockets: { ws: WebSocket; playerId: string; heardAt: number }[] = [];
    for (const ws of this.sockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const attachment = ws.deserializeAttachment() as { playerId?: string; connectedAt?: number } | null;
      if (!attachment?.playerId) continue;
      const ping = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
      sockets.push({ ws, playerId: attachment.playerId, heardAt: lastHeardAt(attachment.connectedAt ?? 0, ping) });
    }
    return sockets;
  }

  /** The player a socket belongs to, from its attachment. */
  static playerIdOf(ws: WebSocket): string | undefined {
    if (playerIds.has(ws)) return playerIds.get(ws);
    const id = (ws.deserializeAttachment() as { playerId?: string } | null)?.playerId;
    playerIds.set(ws, id);
    return id;
  }

  /** Ids of players that currently have an open socket (used to recover state after a restart). */
  openPlayerIds(): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.sockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const id = SocketHub.playerIdOf(ws);
      if (id) ids.add(id);
    }
    return ids;
  }

  /** Number of open sockets in the room. */
  openCount(): number {
    return this.sockets().filter((ws) => ws.readyState === WebSocket.OPEN).length;
  }

  /** Whether `playerId` has at least one open socket, optionally ignoring `exclude`. */
  hasOpenSocket(playerId: string, exclude?: WebSocket): boolean {
    return this.socketsOf(playerId).some((ws) => ws !== exclude && ws.readyState === WebSocket.OPEN);
  }

  /** Closes every other socket of `playerId` with code 4001 so only one tab stays connected. */
  closeSuperseded(playerId: string, active: WebSocket): void {
    for (const existing of this.socketsOf(playerId)) {
      if (existing === active) continue;
      try {
        existing.close(4001, "Superseded by new session");
      } catch {
        // Ignore already-closing sockets.
      }
    }
  }

  /** Closes every socket of `playerId` (code and reason are delivered to the client). */
  closePlayer(playerId: string, code: number, reason: string): void {
    for (const ws of this.socketsOf(playerId)) this.closeQuietly(ws, code, reason);
  }

  /** Closes every socket in the room. */
  closeAll(code: number, reason: string): void {
    for (const ws of this.sockets()) this.closeQuietly(ws, code, reason);
  }

  private closeQuietly(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closing or closed.
    }
  }

  /** Sends to every open socket except `exclude`; one broken socket cannot stop delivery to the rest. */
  broadcast(payload: ServerMessage, exclude?: WebSocket): void {
    const msg = JSON.stringify(payload);
    for (const ws of this.sockets()) {
      if (ws !== exclude && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(msg);
          this.sent++;
        } catch (err) {
          console.warn("Failed to broadcast WebSocket message:", err);
        }
      }
    }
  }

  /** Sends to every open socket of each listed player. */
  sendToPlayers(playerIds: string[], payload: ServerMessage): void {
    const msg = JSON.stringify(payload);
    for (const playerId of playerIds) {
      for (const ws of this.socketsOf(playerId)) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        try {
          ws.send(msg);
          this.sent++;
        } catch (err) {
          console.warn(`Failed to send WebSocket message to ${playerId}:`, err);
        }
      }
    }
  }
}
