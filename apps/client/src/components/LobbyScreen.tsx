/**
 * Waiting room shown while the player is queued for a game. The server starts a match when enough players
 * have queued and a countdown has run out; this screen only displays that and the parent keeps polling.
 */
import { useEffect, useState } from "react";
import type { LobbyStatus } from "shared/protocol";

type Props = {
  lobby: LobbyStatus;
  /** `Date.now()` when `lobby` arrived, to tell how much of the countdown is already gone. */
  receivedAt: number;
  onSignOut: () => void;
};

export function LobbyScreen({ lobby, receivedAt, onSignOut }: Props) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  // `startsAt` is on the server's clock: compare it with how far the server's clock had got when this arrived.
  const secondsLeft =
    lobby.startsAt === null ? null : Math.max(0, Math.ceil((lobby.startsAt - lobby.serverNow - (now - receivedAt)) / 1000));
  const needed = Math.max(0, lobby.minPlayers - lobby.queued);

  return (
    <main className="w-full h-screen bg-slate-950 text-white flex items-center justify-center p-4">
      <div role="status" aria-live="polite" className="bg-slate-900 border border-amber-400/50 rounded-xl p-6 w-full max-w-sm text-center shadow-2xl">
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
        <p className="mt-1 text-xs text-slate-500">The last player standing wins. Lose a duel and you are out.</p>
        <button onClick={onSignOut} className="mt-5 text-sm text-slate-400 hover:text-slate-200 cursor-pointer">
          Sign out
        </button>
      </div>
    </main>
  );
}
