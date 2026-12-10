/**
 * Shown when the player's game is over: either they lost a duel (`eliminated`) or the match has ended
 * (`results`, with the final standings). "Back to lobby" releases them from the match so they can queue again.
 */
import { useState } from "react";
import type { MatchResults } from "shared/protocol";

type Props = {
  myId: string;
  results: MatchResults | null;
  eliminated: { place: number; playersTotal: number } | null;
  /** Leaves the match for the lobby; rejects with a readable message if that fails. */
  onBack: () => Promise<void>;
};

export const ordinal = (n: number) => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10] ?? "th"}`;
};

export function MatchEndScreen({ myId, results, eliminated, onBack }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = results?.placements.find((p) => p.playerId === myId);
  const won = results !== null && mine?.place === 1;
  const winnerName = results?.placements.find((p) => p.playerId === results.winnerId)?.username;

  const back = async () => {
    setBusy(true);
    setError(null);
    try {
      await onBack();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not leave the match");
      setBusy(false);
    }
  };

  let title: string;
  let subtitle: string;
  if (results) {
    title = won ? (results.winnerId === null ? "You survived!" : "Victory!") : "Match over";
    subtitle =
      results.endedBy === "time_limit"
        ? "Time ran out. The survivors share first place."
        : won
          ? "You are the last one standing."
          : `${winnerName ?? "Another player"} won. You placed ${mine ? ordinal(mine.place) : "outside the top"}.`;
  } else {
    title = "You are out";
    subtitle = eliminated
      ? `You placed ${ordinal(eliminated.place)} of ${eliminated.playersTotal}. The match goes on without you.`
      : "The match goes on without you.";
  }

  return (
    <main className="w-full h-screen bg-slate-950 text-white flex items-center justify-center p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="end-title"
        className={`bg-slate-900 border rounded-xl p-6 w-full max-w-md shadow-2xl text-center ${won ? "border-emerald-400/60" : "border-rose-400/50"}`}
      >
        <h1 id="end-title" className={`text-2xl font-bold ${won ? "text-emerald-400" : "text-rose-400"}`}>
          {title}
        </h1>
        <p className="mt-1 text-sm text-slate-400">{subtitle}</p>

        {results && (
          <ol
            className="mt-4 text-left text-sm font-mono max-h-60 overflow-y-auto space-y-1"
            aria-label="Final standings"
          >
            {results.placements.map((p) => (
              <li
                key={p.playerId}
                className={`flex justify-between px-2 py-1 rounded ${p.playerId === myId ? "bg-slate-800 text-amber-300" : "text-slate-300"}`}
              >
                <span>
                  {ordinal(p.place)} {p.username}
                  {p.playerId === myId ? " (you)" : ""}
                </span>
              </li>
            ))}
          </ol>
        )}

        {error && (
          <p role="alert" className="mt-3 text-sm text-rose-400">
            {error}
          </p>
        )}
        <button
          type="button"
          onClick={() => void back()}
          disabled={busy}
          className="mt-6 py-2 px-6 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-sm cursor-pointer"
        >
          {busy ? "Leaving..." : "Back to lobby"}
        </button>
      </div>
    </main>
  );
}
