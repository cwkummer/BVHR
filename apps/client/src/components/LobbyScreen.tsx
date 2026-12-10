/**
 * Waiting room shown while the player is queued for a game. The server starts a match when enough players
 * have queued and a countdown has run out; this screen only displays that and the parent keeps polling.
 */
import { useEffect, useState } from "react";
import type { CoreStats } from "shared/duel-config";
import type { LobbyStatus } from "shared/protocol";

type Props = {
  lobby: LobbyStatus;
  /** `Date.now()` when `lobby` arrived, to tell how much of the countdown is already gone. */
  receivedAt: number;
  onSignOut: () => void;
  /** The build the player queued with, if known. */
  build: CoreStats | null;
  /** Opens the build picker; the player stays queued. */
  onChangeBuild: () => void;
  /** Leaves the queue; rejects with a readable error message. */
  onLeave: () => Promise<void>;
};

export function LobbyScreen({ lobby, receivedAt, onSignOut, build, onChangeBuild, onLeave }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    setError(null);
    try {
      await onLeave();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not leave the queue");
      setLeaving(false);
    }
  };
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  // `startsAt` is on the server's clock: compare it with how far the server's clock had got when this arrived.
  const secondsLeft =
    lobby.startsAt === null
      ? null
      : Math.max(0, Math.ceil((lobby.startsAt - lobby.serverNow - (now - receivedAt)) / 1000));
  const needed = Math.max(0, lobby.minPlayers - lobby.queued);

  return (
    <main className="w-full h-screen bg-slate-950 text-white flex items-center justify-center p-4">
      <div
        role="status"
        aria-live="polite"
        className="bg-slate-900 border border-amber-400/50 rounded-xl p-6 w-full max-w-sm text-center shadow-2xl"
      >
        <h1 className="text-xl font-bold text-amber-400">Waiting for players</h1>
        <p className="mt-4 text-3xl font-mono">
          {lobby.queued}
          <span className="text-slate-500 text-lg"> / {lobby.maxPlayers}</span>
        </p>
        <p className="text-xs text-slate-400">players in the lobby</p>
        <p className="mt-4 text-sm text-slate-200">
          {secondsLeft !== null
            ? `Game starts in ${secondsLeft}s`
            : `Waiting for ${needed} more player${needed === 1 ? "" : "s"} to start`}
        </p>
        {build && (
          <p className="mt-3 text-xs font-mono text-slate-300">
            Your build: ATK {build.attack} · DEF {build.defense} · STA {build.stamina}
          </p>
        )}
        <p className="mt-1 text-xs text-slate-500">The last player standing wins. Lose a duel and you are out.</p>
        <p className="mt-1 text-xs text-slate-500">
          Keep this tab open and visible. If it sits in the background you may be removed from the queue.
        </p>
        {error && (
          <p role="alert" className="mt-3 text-sm text-rose-400">
            {error}
          </p>
        )}
        <div className="mt-5 flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={onChangeBuild}
            disabled={leaving}
            className="px-3 py-2 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm border border-slate-600 cursor-pointer"
          >
            Change build
          </button>
          <button
            type="button"
            onClick={() => void leave()}
            disabled={leaving}
            className="px-3 py-2 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm border border-slate-600 cursor-pointer"
          >
            {leaving ? "Leaving..." : "Leave queue"}
          </button>
        </div>
        <button
          type="button"
          onClick={onSignOut}
          className="mt-4 text-sm text-slate-400 hover:text-slate-200 cursor-pointer"
        >
          Sign out
        </button>
      </div>
    </main>
  );
}
