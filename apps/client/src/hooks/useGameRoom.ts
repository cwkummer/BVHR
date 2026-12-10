/**
 * React hook managing the WebSocket connection to a match's `GameRoom` Durable Object.
 * Handles:
 *  - One-shot initial ticket consumption scoped to `roomId` and fresh ticket minting on reconnect.
 *  - Application-level ping/pong liveness monitoring alongside DO auto-response ping/pong.
 *  - Exponential backoff with jitter, and `onShardUnavailable` when the server no longer has a ticket for this match
 *    (it is over, or the player is no longer in it) so the app can ask `/api/join` where the player belongs now.
 *  - The end of the player's game: `eliminated` (they lost a duel) and `gameOver` (the match ended); the socket is
 *    closed by the server in both cases and is not reopened.
 *  - Session supersession handling (close code 4001) when another tab opens the same player session.
 *  - Server clock offset estimation (`clockOffsetMs`) and the connection's one-way delay (`latencyMs`, from the
 *    ping round trip), synced `roster` state, active `battle` state,
 *    and mutable `positionsRef` read directly by `GameSceneController` each animation frame.
 */
import { useEffect, useRef, useState, useCallback } from "react";
import {
  CLOSE_ELIMINATED,
  CLOSE_MATCH_OVER,
  type ClientMessage,
  type ServerMessage,
  type PlayerSnapshot,
  type BattleState,
  type BattleOutcome,
  type DuelAction,
  type MatchInfo,
  type MatchResults
} from "shared/protocol";
import { smoothRtt } from "shared/duel-playback";

/**
 * Mutable client-side entity position record updated on `SYNC_STATE`, `SNAPSHOT`, and `PLAYER_JOINED`
 * and consumed directly inside the PixiJS render ticker without triggering React re-renders.
 */
export type EntityPos = {
  id: string;
  username: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  currentZoneId: string | null;
};

// Reconnection backoff, shard failover threshold, and application heartbeat timing constants.
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 15_000;
const MAX_CONSECUTIVE_FAILURES_BEFORE_REMATCH = 3;
// The room treats a socket silent for 15 s as disconnected (`SOCKET_SILENCE_MS`), so ping well inside that.
const PING_INTERVAL_MS = 5_000;
const PONG_TIMEOUT_MS = 5_000;

/** Set when the player lost a duel: they are out, with no spectating. */
export type Elimination = { place: number; playersTotal: number };

/** How a battle ended, kept until the player dismisses the result screen. */
export type BattleResult = {
  outcome: BattleOutcome;
  /** The defeated fighter; null when the duel ended by fleeing. */
  loserId: string | null;
  fledIds: string[];
  participantIds: [string, string];
  log: string;
};

export function useGameRoom(
  roomId: string | null,
  initialWsTicket: string | null,
  fetchWsTicket: ((roomId: string) => Promise<string>) | null,
  onShardUnavailable?: () => void
) {
  const wsRef = useRef<WebSocket | null>(null);
  const positionsRef = useRef<Map<string, EntityPos>>(new Map());
  // Tracks whether `initialWsTicket` has already been consumed for the active `roomId`.
  const consumedInitialTicketRef = useRef<{ roomId: string; ticket: string } | null>(null);
  const onShardUnavailableRef = useRef(onShardUnavailable);
  onShardUnavailableRef.current = onShardUnavailable;

  const [connected, setConnected] = useState(false);
  const [synced, setSynced] = useState(false);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [superseded, setSuperseded] = useState(false);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  // Estimated one-way delay to the server (half the smoothed ping round trip), in ms; 0 until measured.
  const [latencyMs, setLatencyMs] = useState(0);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [roster, setRoster] = useState<Record<string, PlayerSnapshot>>({});
  const [battle, setBattle] = useState<BattleState | null>(null);
  const [battleResult, setBattleResult] = useState<BattleResult | null>(null);
  const [matchInfo, setMatchInfo] = useState<MatchInfo | null>(null);
  const [eliminated, setEliminated] = useState<Elimination | null>(null);
  const [gameOver, setGameOver] = useState<MatchResults | null>(null);
  // The active duel, readable from callbacks that must not change identity when it advances.
  const battleRef = useRef<BattleState | null>(null);
  battleRef.current = battle;

  useEffect(() => {
    if (!fetchWsTicket || !roomId) {
      setSynced(false);
      return;
    }

    // Reset ticket consumption tracking whenever the target room or initial ticket changes.
    if (
      consumedInitialTicketRef.current &&
      (consumedInitialTicketRef.current.roomId !== roomId ||
        consumedInitialTicketRef.current.ticket !== initialWsTicket)
    ) {
      consumedInitialTicketRef.current = null;
    }
    setSynced(false);

    let reconnectTimer: ReturnType<typeof setTimeout>;
    let pingTimer: ReturnType<typeof setInterval>;
    let pongTimeout: ReturnType<typeof setTimeout> | undefined;
    let onVisible: (() => void) | null = null;
    let pingSentAt: number | null = null;
    let smoothedRtt: number | null = null;
    let isUnmounted = false;
    let reconnectAttempt = 0;
    let openedOnce = false;
    let failedBeforeOpen = 0;

    /**
     * Acquires a WebSocket ticket (using `initialWsTicket` once for this `roomId`, then minting
     * new tickets via `fetchWsTicket`), opens the WebSocket, and wires message/close handlers.
     */
    const connect = async () => {
      if (isUnmounted) return;
      let ticket: string;
      const hasUnusedInitialTicket =
        Boolean(initialWsTicket) &&
        consumedInitialTicketRef.current?.roomId === roomId &&
        consumedInitialTicketRef.current?.ticket === initialWsTicket;
      if (hasUnusedInitialTicket && initialWsTicket) {
        consumedInitialTicketRef.current = { roomId, ticket: "" };
        ticket = initialWsTicket;
      } else if (initialWsTicket && consumedInitialTicketRef.current === null) {
        consumedInitialTicketRef.current = { roomId, ticket: "" };
        ticket = initialWsTicket;
      } else {
        try {
          ticket = await fetchWsTicket(roomId);
        } catch (err) {
          // Do not retry if the session token itself is expired/invalid.
          if (err instanceof Error && err.name === "AuthExpiredError") return;
          // The server cannot take us back into this room: re-matchmake instead of retrying it.
          if (err instanceof Error && err.name === "RoomUnavailableError" && onShardUnavailableRef.current) {
            onShardUnavailableRef.current();
            return;
          }
          if (!isUnmounted) {
            const expDelay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** reconnectAttempt);
            const jitter = Math.floor(Math.random() * 400);
            reconnectAttempt += 1;
            reconnectTimer = setTimeout(() => void connect(), expDelay + jitter);
          }
          return;
        }
      }
      if (isUnmounted) return;

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/ws/${encodeURIComponent(roomId)}?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        openedOnce = true;
        failedBeforeOpen = 0;
        reconnectAttempt = 0;
        setSuperseded(false);
        setConnected(true);
        clearInterval(pingTimer);
        clearTimeout(pongTimeout);
        pongTimeout = undefined;

        // Periodically send "ping"; if no "pong" arrives within PONG_TIMEOUT_MS the connection is dead. A socket that
        // died silently may never report its close, so give up on it here and reconnect without waiting for that.
        const sendPing = () => {
          if (ws.readyState !== WebSocket.OPEN || pongTimeout !== undefined) return;
          pingSentAt = performance.now();
          ws.send("ping");
          pongTimeout = setTimeout(() => {
            pongTimeout = undefined;
            if (wsRef.current !== ws) return;
            ws.onopen = ws.onmessage = ws.onclose = null;
            try {
              ws.close();
            } catch {
              // Already closed.
            }
            handleClosed(1006);
          }, PONG_TIMEOUT_MS);
        };
        pingTimer = setInterval(sendPing, PING_INTERVAL_MS);
        sendPing(); // measure the connection straight away, not only after the first interval
        // Browsers slow timers in hidden tabs: ping the moment the tab is back so a quiet tab is not taken for dead.
        onVisible = () => {
          if (document.visibilityState === "visible") sendPing();
        };
        document.addEventListener("visibilitychange", onVisible);
      };

      ws.onmessage = (event) => {
        if (event.data === "pong") {
          clearTimeout(pongTimeout);
          pongTimeout = undefined;
          if (pingSentAt !== null) {
            smoothedRtt = smoothRtt(smoothedRtt, performance.now() - pingSentAt);
            pingSentAt = null;
            const oneWay = Math.round(smoothedRtt / 2);
            setLatencyMs((prev) => (Math.abs(prev - oneWay) >= 5 ? oneWay : prev));
          }
          return;
        }
        let msg: ServerMessage;
        try {
          msg = JSON.parse(event.data) as ServerMessage;
        } catch {
          // Ignore malformed JSON frames.
          return;
        }
        const posMap = positionsRef.current;

        switch (msg.type) {
          case "SYNC_STATE": {
            // Estimate clock offset so the round timer lines up with the server's schedule.
            setClockOffsetMs(msg.serverNow - Date.now());
            setSelfId(msg.selfId);
            posMap.clear();
            const nextRoster: Record<string, PlayerSnapshot> = {};
            for (const p of msg.players) {
              posMap.set(p.id, {
                id: p.id,
                username: p.username,
                x: p.x,
                y: p.y,
                targetX: p.x,
                targetY: p.y,
                currentZoneId: p.currentZoneId
              });
              nextRoster[p.id] = p;
            }
            setRoster(nextRoster);
            setBattle(msg.battle);
            setMatchInfo(msg.match);
            setSynced(true);
            break;
          }

          case "SNAPSHOT": {
            // Update target coordinates for interpolation; newly joined players arrive via PLAYER_JOINED.
            for (const p of msg.players) {
              const entry = posMap.get(p.id);
              if (entry) {
                entry.targetX = p.x;
                entry.targetY = p.y;
                entry.currentZoneId = p.currentZoneId;
              }
            }
            break;
          }

          case "PLAYER_JOINED": {
            const p = msg.player;
            posMap.set(p.id, {
              id: p.id,
              username: p.username,
              x: p.x,
              y: p.y,
              targetX: p.x,
              targetY: p.y,
              currentZoneId: p.currentZoneId
            });
            setRoster((prev) => ({ ...prev, [p.id]: p }));
            break;
          }

          case "PLAYER_LEFT": {
            posMap.delete(msg.playerId);
            setRoster((prev) => {
              const copy = { ...prev };
              delete copy[msg.playerId];
              return copy;
            });
            break;
          }

          case "BATTLE_STARTED":
            setClockOffsetMs(msg.serverNow - Date.now());
            setBattle(msg.battle);
            setBattleResult(null);
            break;

          case "ROUND_RESOLVED":
            // The room resolved a round: add it to the duel and start the next round's clock, if there is one.
            setClockOffsetMs(msg.serverNow - Date.now());
            setBattle((prev) =>
              prev && prev.id === msg.battleId
                ? {
                    ...prev,
                    rounds: [...prev.rounds, msg.round],
                    ...(msg.next
                      ? { round: msg.next.round, roundStartedAt: msg.next.startedAt, roundEndsAt: msg.next.endsAt, myAction: null }
                      : {})
                  }
                : prev
            );
            break;

          case "MATCH_UPDATE":
            setMatchInfo((prev) => (prev ? { ...prev, playersAlive: msg.playersAlive } : prev));
            break;

          case "ELIMINATED":
            setBattle(null);
            setEliminated({ place: msg.place, playersTotal: msg.playersTotal });
            break;

          case "GAME_OVER":
            setBattle(null);
            setGameOver(msg.results);
            break;

          case "BATTLE_ENDED":
            setBattle(null);
            setBattleResult({
              outcome: msg.outcome,
              loserId: msg.loserId,
              fledIds: msg.fledIds,
              participantIds: msg.participantIds,
              log: msg.log
            });
            break;
        }
      };

      /** Everything that follows a connection ending, whether the socket reported it or the heartbeat gave up on it. */
      const handleClosed = (code: number) => {
        setConnected(false);
        setSynced(false);
        setSelfId(null);
        setBattle(null);
        clearInterval(pingTimer);
        clearTimeout(pongTimeout);
        pongTimeout = undefined;
        if (onVisible) document.removeEventListener("visibilitychange", onVisible);
        onVisible = null;
        if (isUnmounted) return;

        // The server closed this socket because the player is out or the match is over: nothing to reconnect to.
        if (code === CLOSE_ELIMINATED || code === CLOSE_MATCH_OVER) return;

        // Close code 4001 indicates the server closed this socket because a newer tab took over.
        if (code === 4001) {
          setSuperseded(true);
          return;
        }

        // If a connection never opened before closing, count toward shard failover threshold.
        if (!openedOnce) {
          failedBeforeOpen += 1;
          if (failedBeforeOpen >= MAX_CONSECUTIVE_FAILURES_BEFORE_REMATCH && onShardUnavailableRef.current) {
            failedBeforeOpen = 0;
            onShardUnavailableRef.current();
            return;
          }
        }

        const expDelay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** reconnectAttempt);
        const jitter = Math.floor(Math.random() * 400);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => void connect(), expDelay + jitter);
      };
      ws.onclose = (event) => handleClosed(event.code);
    };

    void connect();
    return () => {
      isUnmounted = true;
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      clearTimeout(pongTimeout);
      if (onVisible) document.removeEventListener("visibilitychange", onVisible);
      wsRef.current?.close();
      positionsRef.current.clear();
      setRoster({});
      setBattle(null);
      setBattleResult(null);
      setMatchInfo(null);
      setEliminated(null);
      setGameOver(null);
      setSynced(false);
      setSelfId(null);
    };
  }, [roomId, initialWsTicket, fetchWsTicket, reconnectNonce]);

  /**
   * Dismisses the battle result screen.
   */
  const dismissBattleResult = useCallback(() => setBattleResult(null), []);

  /**
   * Manually triggers a fresh connection attempt, clearing any superseded-tab banner.
   */
  const reconnectNow = useCallback(() => {
    setSuperseded(false);
    setReconnectNonce((n) => n + 1);
  }, []);

  /**
   * Sends a JSON-encoded client intent message only when the socket is open.
   */
  const sendMessage = useCallback((payload: ClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  }, []);

  /**
   * Chooses Attack or Flee for the current round of the player's duel. The last choice before the round ends
   * counts; the server ignores a choice that arrives late.
   */
  const sendDuelAction = useCallback(
    (action: DuelAction) => {
      const b = battleRef.current;
      if (!b) return;
      sendMessage({ type: "DUEL_ACTION", battleId: b.id, round: b.round, action });
      setBattle((prev) => (prev && prev.id === b.id && prev.round === b.round ? { ...prev, myAction: action } : prev));
    },
    [sendMessage]
  );

  /**
   * Emits a movement direction update (`dx`, `dy` in `{-1, 0, 1}`).
   */
  const sendWASD = useCallback(
    (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => sendMessage({ type: "WASD", dx, dy }),
    [sendMessage]
  );

  return {
    connected,
    synced,
    selfId,
    superseded,
    clockOffsetMs,
    latencyMs,
    positionsRef,
    roster,
    battle,
    battleResult,
    matchInfo,
    eliminated,
    gameOver,
    dismissBattleResult,
    sendDuelAction,
    sendWASD,
    reconnectNow
  };
}
