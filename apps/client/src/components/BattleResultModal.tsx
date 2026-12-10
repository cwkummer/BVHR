/**
 * Result screen shown after a duel ends: a victory, a defeat, or a flee, and the final log line.
 * Stays up until the player dismisses it, so the outcome is never missed. There are no rewards.
 */
import { useEffect, useRef } from "react";
import type { PlayerSnapshot } from "shared/protocol";
import type { BattleResult } from "../hooks/useGameRoom";

type Props = {
  myId: string;
  result: BattleResult;
  roster: Record<string, PlayerSnapshot>;
  onClose: () => void;
};

/** The title and subtitle for how a duel ended from `myId`'s point of view. */
export function describeBattleResult(
  result: Pick<BattleResult, "loserId" | "fledIds">,
  myId: string,
  opponentName: string,
): { title: string; subtitle: string; tone: "good" | "bad" | "neutral" } {
  if (result.loserId === myId) return { title: "Defeat", subtitle: `${opponentName} won this one.`, tone: "bad" };
  if (result.loserId !== null) return { title: "Victory!", subtitle: `You beat ${opponentName}.`, tone: "good" };
  const iFled = result.fledIds.includes(myId);
  const theyFled = result.fledIds.some((id) => id !== myId);
  if (iFled && theyFled) return { title: "Both fled", subtitle: "Nobody was defeated.", tone: "neutral" };
  if (iFled) return { title: "You fled", subtitle: `You escaped ${opponentName}.`, tone: "neutral" };
  return { title: "Opponent fled", subtitle: `${opponentName} ran away.`, tone: "neutral" };
}

export function BattleResultModal({ myId, result, roster, onClose }: Props) {
  const opponentId = result.participantIds.find((id) => id !== myId);
  const opponentName = (opponentId && roster[opponentId]?.username) || "your opponent";
  const { title, subtitle, tone } = describeBattleResult(result, myId, opponentName);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  // Move focus into the dialog so keyboard players can dismiss it with Enter or Space, and Escape closes it.
  useEffect(() => {
    buttonRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const border =
    tone === "good" ? "border-emerald-400/60" : tone === "bad" ? "border-rose-400/50" : "border-sky-400/50";
  const color = tone === "good" ? "text-emerald-400" : tone === "bad" ? "text-rose-400" : "text-sky-300";

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="battle-result-title"
        className={`bg-slate-900 border rounded-xl p-6 w-full max-w-md text-white shadow-2xl text-center ${border}`}
      >
        <h2 id="battle-result-title" className={`text-2xl font-bold ${color}`}>
          {title}
        </h2>
        <p className="mt-1 text-sm text-slate-400">{subtitle}</p>
        <p className="mt-4 text-sm font-mono text-slate-300">&gt; {result.log}</p>
        <button
          type="button"
          ref={buttonRef}
          onClick={onClose}
          className="mt-6 py-2 px-6 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm cursor-pointer"
        >
          Continue
        </button>
      </div>
    </div>
  );
}
