/**
 * Asks before signing out in the middle of a match: leaving disconnects the player, and once the forfeit limit
 * passes they forfeit the match. Escape or "Stay" keeps them in the game.
 */
import { useEffect, useRef } from "react";

type Props = { onConfirm: () => void; onCancel: () => void };

export function SignOutConfirm({ onConfirm, onCancel }: Props) {
  const stayRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    stayRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="signout-title"
        aria-describedby="signout-text"
        className="bg-slate-900 border border-amber-400/50 rounded-xl p-6 w-full max-w-sm text-white shadow-2xl"
      >
        <h2 id="signout-title" className="text-lg font-bold text-amber-400">
          Leave this match?
        </h2>
        <p id="signout-text" className="mt-2 text-sm text-slate-300">
          If you sign out now you will forfeit your match. Sign out anyway?
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            ref={stayRef}
            onClick={onCancel}
            className="px-4 py-2 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
          >
            Stay
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-2 rounded bg-slate-800 hover:bg-slate-700 text-white text-sm border border-slate-600 cursor-pointer"
          >
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
