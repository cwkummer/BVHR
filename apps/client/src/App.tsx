/**
 * Top-level client application shell for BHVR Edge RPG.
 * Coordinates:
 *  1. Google Identity Services sign-in and exchange of Google ID tokens for minimal session tokens.
 *  2. Session persistence in `localStorage`. An expired session is noticed by the first request that gets a 401.
 *  3. `/api/join`, which says where the player belongs (the lobby queue, their match, or the results of a finished
 *     one), with epoch guarding and in-flight deduplication. Lobby polling repeats it every few seconds.
 *  4. WebSocket room connection (useGameRoom), the building map (BuildingMap), the duel screen (BattleModal) and the
 *     lobby, elimination and results screens.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildingLabel, buildingMapOfSize } from "shared/building-map";
import type { CoreStats } from "shared/duel-config";
import { createApiClient, type JoinSuccess, publicApiClient, readApiError } from "./api/client";
import { BattleModal } from "./components/BattleModal";
import { BattleResultModal } from "./components/BattleResultModal";
import { BuildingMap } from "./components/BuildingMap";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { JoinErrorScreen } from "./components/JoinErrorScreen";
import { LobbyScreen } from "./components/LobbyScreen";
import { MatchEndScreen } from "./components/MatchEndScreen";
import { PlaceLine } from "./components/PlaceLine";
import { SignOutConfirm } from "./components/SignOutConfirm";
import { StatChoiceScreen } from "./components/StatChoiceScreen";
import { useGameRoom } from "./hooks/useGameRoom";
import { useLobbyPoll } from "./hooks/useLobbyPoll";
import {
  connectionStatusText,
  hpText,
  matchStatusText,
  QUEUE_DROPPED_NOTICE,
  wasDroppedFromQueue,
} from "./screen-text";
import { loadSavedSession, SESSION_STORAGE_KEY, sessionTokenSubject } from "./session-token";

/** The answer of `/api/join`, with the time it arrived (the lobby countdown is measured from it). */
type JoinState = JoinSuccess & { receivedAt: number };

/** How often a player waiting in the lobby asks again (the server forgets a silent player after 3 s). */
const LOBBY_POLL_MS = 1_000;

/**
 * Sentinel error thrown when an authenticated API call receives HTTP 401,
 * allowing callers (such as `useGameRoom` ticket fetches) to distinguish expired sessions
 * from transient network or shard errors and stop background reconnect retries.
 */
class AuthExpiredError extends Error {
  constructor(message = "Session expired. Please sign in with Google again.") {
    super(message);
    this.name = "AuthExpiredError";
  }
}

/**
 * Thrown when `/api/join` no longer leads to the match the socket belongs to (it is over, or the player is out
 * of it), so reconnecting is pointless and the client should show where `/api/join` now sends the player.
 */
class RoomUnavailableError extends Error {
  constructor(message = "Room unavailable") {
    super(message);
    this.name = "RoomUnavailableError";
  }
}

/**
 * Minimal client-side session container. User identity and profile stats remain
 * server-authoritative and arrive over the WebSocket (`SYNC_STATE`).
 */
type AuthSession = {
  token: string;
};

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: {
            client_id: string;
            callback: (response: { credential?: string }) => void;
            auto_select?: boolean;
            cancel_on_tap_outside?: boolean;
          }) => void;
          prompt: (
            onMoment?: (n: {
              isNotDisplayed: () => boolean;
              isSkippedMoment: () => boolean;
              isDismissedMoment: () => boolean;
            }) => void,
          ) => void;
          cancel: () => void;
          renderButton: (
            parent: HTMLElement,
            options: { theme?: "outline" | "filled_blue" | "filled_black"; size?: "large" | "medium" | "small" },
          ) => void;
        };
      };
    };
  }
}

// Public Google OAuth client ID injected at build time by Vite.
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;

const GSI_SCRIPT_ID = "google-gsi-script";
// How long to wait for Google to hand back a credential without any user interaction.
const SILENT_REAUTH_TIMEOUT_MS = 8000;

/** Loads Google Identity Services once; resolves when `window.google.accounts.id` is usable. */
function loadGsi(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.getElementById(GSI_SCRIPT_ID) as HTMLScriptElement | null;
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => reject(new Error("Could not load Google sign-in")), { once: true });
    if (!existing) {
      script.id = GSI_SCRIPT_ID;
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });
}

/**
 * Asks Google for a credential without showing a sign-in screen (One Tap with auto-select, which
 * succeeds when the player is still signed in to Google and previously approved this app).
 * Resolves to null if Google shows nothing, the player dismisses it, or it takes too long.
 */
function requestSilentGoogleCredential(): Promise<string | null> {
  return new Promise((resolve) => {
    const gsi = window.google?.accounts?.id;
    if (!gsi || !GOOGLE_CLIENT_ID) {
      resolve(null);
      return;
    }
    const timer = window.setTimeout(() => {
      gsi.cancel();
      resolve(null);
    }, SILENT_REAUTH_TIMEOUT_MS);
    const finish = (credential: string | null) => {
      window.clearTimeout(timer);
      resolve(credential);
    };
    gsi.initialize({
      client_id: GOOGLE_CLIENT_ID,
      auto_select: true,
      cancel_on_tap_outside: false,
      callback: (resp) => finish(resp.credential ?? null),
    });
    gsi.prompt((moment) => {
      if (moment.isNotDisplayed() || moment.isSkippedMoment()) finish(null);
    });
  });
}

export default function App() {
  // Hydrate persisted session token from localStorage on initial mount.
  const [auth, setAuth] = useState<AuthSession | null>(() => loadSavedSession(localStorage));
  // The player's own id, needed for screens shown when no room is connected. It is read from the session token
  // (no request, so it cannot fail; a saved session whose token has no readable id is discarded on startup, so
  // this is never null while signed in), and is only used to find the player in the results, never to trust an identity.
  const myUserId = auth ? sessionTokenSubject(auth.token) : null;
  const [joined, setJoined] = useState<JoinState | null>(null);
  const session = joined?.status === "match" ? joined : null;
  // The latest answer, readable from `runJoinRequest` to tell what changed without depending on it.
  const joinedRef = useRef(joined);
  joinedRef.current = joined;
  const [joinError, setJoinError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // The build chosen for the game being queued for, and whether the player is picking a different one.
  const [chosenBuild, setChosenBuild] = useState<CoreStats | null>(null);
  const [changingBuild, setChangingBuild] = useState(false);
  // Why the player is back on the build screen after being queued (the server dropped them), if that happened.
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  // Monotonic epoch counter used to ignore async join completions from superseded/expired sessions.
  const joinEpochRef = useRef(0);
  // Current session, readable from callbacks without making them depend on the token. A silent
  // renewal swaps the token here, so a running connection and its reconnect loop keep their identity.
  const authRef = useRef<AuthSession | null>(auth);
  const refreshInFlightRef = useRef<Promise<boolean> | null>(null);

  /**
   * Clears stored credentials and active React auth/room state,
   * while advancing `joinEpochRef` to invalidate any in-flight asynchronous join requests.
   */
  const clearExpiredSession = useCallback(() => {
    joinEpochRef.current += 1;
    authRef.current = null;
    localStorage.removeItem(SESSION_STORAGE_KEY);
    setAuth(null);
    setJoined(null);
    setChosenBuild(null);
    setQueueNotice(null);
    setConfirmingSignOut(false);
  }, []);

  /**
   * Handles an unrecoverable HTTP 401 by clearing the session and asking for a manual sign-in.
   * The player's match is remembered by the server, so signing back in leads straight back to it.
   */
  const handleAuthExpired = useCallback(() => {
    clearExpiredSession();
    setJoinError("Session expired. Please sign in with Google again.");
  }, [clearExpiredSession]);

  /**
   * Tries to renew an expired session without the player doing anything, by asking Google for a
   * credential silently and exchanging it for a new session token. Concurrent callers share one
   * attempt. Returns false when it cannot (the caller then asks the player to sign in), including when
   * Google would sign in as a different account or the player signed out while it was running.
   */
  const refreshSession = useCallback((): Promise<boolean> => {
    if (refreshInFlightRef.current !== null) return refreshInFlightRef.current;
    const epoch = joinEpochRef.current;
    const previousSubject = authRef.current ? sessionTokenSubject(authRef.current.token) : null;
    const attempt = (async () => {
      try {
        await loadGsi();
        const credential = await requestSilentGoogleCredential();
        if (!credential || joinEpochRef.current !== epoch) return false;
        const res = await publicApiClient.api.auth.google.$post({ json: { idToken: credential } });
        if (!res.ok || joinEpochRef.current !== epoch) return false;
        const { token } = await res.json();
        // Never swap the account of a running game; a different Google account must sign in explicitly.
        if (previousSubject && sessionTokenSubject(token) !== previousSubject) return false;
        const nextAuth: AuthSession = { token };
        authRef.current = nextAuth;
        localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(nextAuth));
        setAuth(nextAuth);
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      refreshInFlightRef.current = null;
    });
    refreshInFlightRef.current = attempt;
    return attempt;
  }, []);

  /**
   * Runs an authenticated request with the current session token. On a 401 it first tries a silent
   * re-authentication and repeats the request once; only if that fails does it end the session.
   * A 401 never reaches the caller: it has already been handled and surfaces as AuthExpiredError.
   */
  const authedRequest = useCallback(
    async (send: (token: string) => Promise<Response>): Promise<Response> => {
      const token = authRef.current?.token;
      if (!token) throw new AuthExpiredError();
      const first = await send(token);
      if (first.status !== 401) return first;
      if (await refreshSession()) {
        const renewed = authRef.current?.token;
        if (renewed) {
          const second = await send(renewed);
          if (second.status !== 401) return second;
        }
      }
      handleAuthExpired();
      throw new AuthExpiredError();
    },
    [refreshSession, handleAuthExpired],
  );

  /**
   * Exchanges a Google credential JWT with `/api/auth/google` for a server-signed session token
   * and persists it in `localStorage` so every tab of this browser shares it.
   */
  const handleGoogleCredential = useCallback(async (idToken: string) => {
    setJoinError(null);
    const res = await publicApiClient.api.auth.google.$post({
      json: { idToken },
    });
    if (!res.ok) {
      throw new Error(await readApiError(res, "Google sign-in failed"));
    }
    const data = await res.json();
    const nextAuth: AuthSession = {
      token: data.token,
    };
    authRef.current = nextAuth;
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(nextAuth));
    setAuth(nextAuth);
  }, []);

  /**
   * Lazily loads Google Identity Services (`gsi/client`) when unauthenticated and renders
   * the sign-in button into `googleBtnRef`.
   */
  useEffect(() => {
    if (auth || !GOOGLE_CLIENT_ID) return;
    let cancelled = false;

    loadGsi()
      .then(() => {
        if (cancelled || !googleBtnRef.current || !window.google?.accounts?.id) return;
        googleBtnRef.current.innerHTML = "";
        window.google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: (resp) => {
            if (!resp.credential) {
              setJoinError("Missing Google credential");
              return;
            }
            handleGoogleCredential(resp.credential).catch((err: Error) => {
              setJoinError(err.message);
            });
          },
        });
        window.google.accounts.id.renderButton(googleBtnRef.current, {
          theme: "filled_blue",
          size: "large",
        });
      })
      .catch((err: Error) => {
        if (!cancelled) setJoinError(err.message);
      });

    return () => {
      cancelled = true;
    };
  }, [auth, handleGoogleCredential]);

  /**
   * Signs the user out explicitly and clears any displayed matchmaking or auth error.
   */
  const signOut = useCallback(() => {
    clearExpiredSession();
    setJoinError(null);
  }, [clearExpiredSession]);

  /**
   * Asks `/api/join` where the player belongs: the lobby queue, their match (with a one-time WebSocket ticket), or
   * the results of a match that has ended. Asking again is always safe.
   */
  const requestJoin = useCallback(
    async (stats?: CoreStats): Promise<JoinState> => {
      // The stats chosen for this game go with the request that joins the lobby; later polls carry none.
      const res = await authedRequest((token) =>
        fetch("/api/join", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, ...(stats ? { "Content-Type": "application/json" } : {}) },
          body: stats ? JSON.stringify(stats) : undefined,
        }),
      );
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to join"));
      }
      return { ...((await res.json()) as JoinSuccess), receivedAt: Date.now() };
    },
    [authedRequest],
  );

  /**
   * Gets a fresh WebSocket ticket for reconnecting to `targetRoomId`: asks `/api/join` again, which leads back
   * to the same match for as long as the player is in it. 429 and 5xx are transient and retried with backoff.
   */
  const fetchWsTicket = useCallback(
    async (targetRoomId: string): Promise<string> => {
      const res = await authedRequest((token) => createApiClient(token).api.join.$post());
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to get a reconnect ticket"));
      }
      const data = (await res.json()) as JoinSuccess;
      if (data.status !== "match" || data.roomId !== targetRoomId) {
        throw new RoomUnavailableError("This match is no longer available");
      }
      return data.wsTicket;
    },
    [authedRequest],
  );

  const signedIn = auth !== null;

  // A sign-out question belongs to the match it was asked in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the room id is not read; its change closes the question
  useEffect(() => {
    setConfirmingSignOut(false);
  }, [session?.roomId]);

  // The build picker only belongs to the lobby: leave it behind once the player is anywhere else.
  useEffect(() => {
    if (joined?.status !== "lobby") setChangingBuild(false);
  }, [joined?.status]);

  // Shares a single in-flight /api/join promise across retry effects and shard failovers.
  const inFlightJoinRef = useRef<Promise<JoinState> | null>(null);

  /**
   * Executes or joins an in-flight `/api/join` request while enforcing cancellation
   * and epoch checks so stale responses never overwrite newer session state.
   */
  const runJoinRequest = useCallback(
    (epoch: number, isCancelled?: () => boolean) => {
      const task = (inFlightJoinRef.current ?? requestJoin()).finally(() => {
        if (inFlightJoinRef.current === task) {
          inFlightJoinRef.current = null;
        }
      });
      inFlightJoinRef.current = task;

      task
        .then((nextRoom) => {
          if (isCancelled?.() || joinEpochRef.current !== epoch) return;
          setJoinError(null);
          if (wasDroppedFromQueue(joinedRef.current?.status, nextRoom.status)) setQueueNotice(QUEUE_DROPPED_NOTICE);
          setJoined(nextRoom);
        })
        .catch((err: Error) => {
          if (isCancelled?.() || joinEpochRef.current !== epoch) return;
          setJoinError(err.message);
        });
    },
    [requestJoin],
  );

  // Automatically ask `/api/join` once authenticated, or when the user clicks Retry World Join. A player with no
  // match is answered `choose_stats`: they pick their stats for the game, then join the lobby with them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryNonce is not read inside; changing it is how Retry re-runs the join
  useEffect(() => {
    if (!signedIn) {
      inFlightJoinRef.current = null;
      return;
    }
    let cancelled = false;
    const epoch = joinEpochRef.current;
    runJoinRequest(epoch, () => cancelled);

    return () => {
      cancelled = true;
    };
  }, [signedIn, runJoinRequest, retryNonce]);

  /** Joins the lobby with the stats chosen for this game (only for this game: the next lobby asks again). */
  const chooseStats = useCallback(
    async (stats: CoreStats) => {
      const epoch = ++joinEpochRef.current;
      const next = await requestJoin(stats);
      if (joinEpochRef.current !== epoch) return;
      setJoinError(null);
      setQueueNotice(null);
      setChosenBuild(stats);
      setChangingBuild(false);
      setJoined(next);
    },
    [requestJoin],
  );

  /** Saves a new name for the player. Rejects with the server's message (e.g. the name is taken). */
  const renameSelf = useCallback(
    async (username: string) => {
      const res = await authedRequest((token) => createApiClient(token).api.username.$post({ json: { username } }));
      if (!res.ok) throw new Error(await readApiError(res, "Could not change your name"));
      const saved = (await res.json()) as { username: string };
      setJoined((j) => (j?.status === "choose_stats" ? { ...j, username: saved.username } : j));
    },
    [authedRequest],
  );

  /**
   * "Leave queue": takes the player out of the lobby, then asks `/api/join` where they belong, which is the build
   * choice (or their match, if one was made for them just before). Rejects with a readable message.
   */
  const leaveQueue = useCallback(async () => {
    const res = await authedRequest((token) => createApiClient(token).api.lobby.leave.$post());
    // 409: a match was already made for this player; asking `/api/join` again leads to it.
    if (!res.ok && res.status !== 409) throw new Error(await readApiError(res, "Could not leave the queue"));
    joinEpochRef.current += 1;
    setChangingBuild(false);
    setChosenBuild(null);
    setJoined(null);
    setRetryNonce((n) => n + 1);
  }, [authedRequest]);

  // While waiting in the lobby, ask again every second: that keeps the player in the queue (the server drops a
  // player it has not heard from for 3 s) and finds the match as soon as it has started. A hidden tab's timers are
  // slowed by the browser, so the player is also checked the moment the tab is visible again.
  const pollLobby = useCallback(() => runJoinRequest(joinEpochRef.current), [runJoinRequest]);
  useLobbyPoll(signedIn && joined?.status === "lobby", joined, LOBBY_POLL_MS, pollLobby);

  /**
   * Triggered by `useGameRoom` when the match can no longer be reached (it is over, or the player is out of it):
   * asks `/api/join` again so the player lands on the right screen.
   */
  const handleShardUnavailable = useCallback(() => {
    if (!signedIn) return;
    const epoch = ++joinEpochRef.current;
    runJoinRequest(epoch);
  }, [signedIn, runJoinRequest]);

  /** "Back to lobby": leaves the finished or lost match, then queues again. Rejects with a readable message. */
  const leaveMatch = useCallback(async () => {
    const res = await authedRequest((token) => createApiClient(token).api.match.leave.$post());
    if (!res.ok) throw new Error(await readApiError(res, "Could not leave the match"));
    joinEpochRef.current += 1;
    setJoined(null);
    setRetryNonce((n) => n + 1);
  }, [authedRequest]);

  // Connect to the assigned GameRoom Durable Object and subscribe to live world/combat updates.
  const {
    connected,
    synced,
    selfId,
    superseded,
    clockOffsetMs,
    latencyMs,
    self,
    trips,
    announcements,
    battle,
    battleResult,
    matchInfo,
    eliminated,
    gameOver,
    dismissBattleResult,
    sendDuelAction,
    sendTravel,
    reconnectNow,
  } = useGameRoom(
    session?.roomId ?? null,
    session?.wsTicket ?? null,
    signedIn ? fetchWsTicket : null,
    handleShardUnavailable,
  );

  // The player id the canvas is drawn for. `selfId` is cleared whenever the socket drops, but the canvas
  // must stay mounted across a reconnect (rebuilding the whole Pixi scene causes a blank flash), so keep
  // the last known id until the user signs out.
  const [lastSelfId, setLastSelfId] = useState<string | null>(null);
  useEffect(() => {
    if (selfId) setLastSelfId(selfId);
  }, [selfId]);
  useEffect(() => {
    if (!auth) setLastSelfId(null);
  }, [auth]);

  // The map follows from how many buildings the match has; the player can travel only from a building, while
  // connected and not in a duel.
  const buildingCount = matchInfo?.buildingCount ?? null;
  const map = useMemo(() => (buildingCount === null ? null : buildingMapOfSize(buildingCount)), [buildingCount]);
  const canTravel = connected && synced && !battle && !battleResult && self?.buildingId != null;

  // Error screen: with a session the player can try again or sign out; without one it only dismisses the notice.
  if (joinError) {
    return (
      <JoinErrorScreen
        message={joinError}
        signedIn={Boolean(auth)}
        onRetry={() => {
          setJoinError(null);
          setRetryNonce((n) => n + 1);
        }}
        onLeave={auth ? signOut : () => setJoinError(null)}
      />
    );
  }

  // Render Google Sign-In screen when no session token is present.
  if (!auth) {
    return (
      <main className="w-full h-screen bg-slate-950 text-white flex flex-col items-center justify-center gap-4">
        <h1 className="text-2xl font-bold text-amber-400">BHVR Edge RPG</h1>
        <p className="text-sm text-slate-300">Sign in with your Google account to enter the world.</p>
        {!GOOGLE_CLIENT_ID ? (
          <div className="text-rose-400 text-sm">Missing VITE_GOOGLE_CLIENT_ID</div>
        ) : (
          <div ref={googleBtnRef} />
        )}
      </main>
    );
  }

  // Every game starts with choosing stats, which are used for that game only.
  if (joined?.status === "choose_stats") {
    return (
      <StatChoiceScreen
        onChoose={chooseStats}
        onSignOut={signOut}
        username={joined.username}
        onRename={renameSelf}
        notice={queueNotice}
      />
    );
  }

  // The player's game is over: the match ended (from the socket, or found on join after a reload) ...
  const finalResults = gameOver ?? (joined?.status === "results" ? joined.results : null);
  if ((finalResults || eliminated) && (myUserId ?? lastSelfId)) {
    return (
      <MatchEndScreen
        myId={(myUserId ?? lastSelfId)!}
        results={finalResults}
        eliminated={eliminated}
        onBack={leaveMatch}
      />
    );
  }

  // Waiting in the lobby queue for enough players.
  if (joined?.status === "lobby") {
    // Changing the build keeps the player queued (the lobby is still being polled behind this screen).
    if (changingBuild) {
      return (
        <StatChoiceScreen
          onChoose={chooseStats}
          onSignOut={signOut}
          onCancel={() => setChangingBuild(false)}
          current={chosenBuild}
        />
      );
    }
    return (
      <LobbyScreen
        lobby={joined.lobby}
        receivedAt={joined.receivedAt}
        onSignOut={signOut}
        build={chosenBuild}
        onChangeBuild={() => setChangingBuild(true)}
        onLeave={leaveQueue}
      />
    );
  }

  // Waiting for /api/join to answer.
  if (!session) {
    return (
      <main className="w-full h-screen bg-slate-950 text-white flex items-center justify-center">
        Finding your game...
      </main>
    );
  }

  return (
    <main className="w-full min-h-screen bg-slate-950 text-white select-none p-4 flex flex-col items-center gap-4">
      {/* Where the player is, their hit points, the match, recent kills and session actions */}
      <div className="w-full max-w-3xl bg-slate-900/80 px-3 py-2 rounded-lg text-xs border border-slate-700">
        <div>Status: {connectionStatusText(connected, superseded)}</div>
        <div>You: {self?.username ?? (synced ? "Player" : "Syncing...")}</div>
        <div className="text-sky-300">{matchStatusText(matchInfo)}</div>
        <div className="text-amber-300" data-testid="place-line">
          <PlaceLine self={self} map={map} clockOffsetMs={clockOffsetMs} />
          {self ? ` · ${hpText(self)}` : ""}
        </div>
        <div className="text-slate-400 mt-1">
          You are inside a building and nobody can see which. Travel to another building: if another player is there,
          you fight. Lose a duel and you are out; flee and you run to a building next door.
        </div>
        {announcements.length > 0 && (
          <ul className="mt-1 text-rose-300" aria-live="polite" aria-label="Recent kills">
            {announcements.map((a) => (
              <li key={a.id}>{a.text}</li>
            ))}
          </ul>
        )}
        <div className="mt-2 flex items-center gap-2">
          {superseded && (
            <button
              type="button"
              onClick={reconnectNow}
              className="px-2 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer"
            >
              Play in this tab
            </button>
          )}
          <button
            type="button"
            onClick={() => setConfirmingSignOut(true)}
            className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 cursor-pointer"
          >
            Sign out
          </button>
        </div>
      </div>

      {/* Signing out in a match forfeits it, so ask first */}
      {confirmingSignOut && (
        <SignOutConfirm
          onConfirm={() => {
            setConfirmingSignOut(false);
            signOut();
          }}
          onCancel={() => setConfirmingSignOut(false)}
        />
      )}

      {/* The map: travel is possible from a building, when connected and not in a duel */}
      {map && (
        <ErrorBoundary title="The map could not be drawn" message="Reload the page to try again.">
          <BuildingMap
            map={map}
            selfId={selfId ?? lastSelfId}
            here={self?.buildingId ?? null}
            ownTrip={self?.trip ?? null}
            trips={Object.values(trips)}
            clockOffsetMs={clockOffsetMs}
            canTravel={canTravel}
            onTravel={sendTravel}
          />
        </ErrorBoundary>
      )}

      {/* Duel screen shown whenever the player is in an active duel */}
      {battle && selfId && map && (
        <BattleModal
          myId={selfId}
          battle={battle}
          where={buildingLabel(map, battle.buildingId)}
          clockOffsetMs={clockOffsetMs}
          latencyMs={latencyMs}
          onAction={sendDuelAction}
        />
      )}

      {/* Outcome of the last duel (victory, defeat or fled, and the final log line), shown until dismissed */}
      {!battle && battleResult && lastSelfId && (
        <BattleResultModal myId={lastSelfId} result={battleResult} onClose={dismissBattleResult} />
      )}
    </main>
  );
}
