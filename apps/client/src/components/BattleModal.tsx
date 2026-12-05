/**
 * Duel screen shown while the local player is in an active duel. The server decided the whole duel up front;
 * this plays it back on the shared schedule (`duelFrame`), so a reconnect lands mid-duel at the right round.
 * Shows both fighters' HP and a log of the attacks revealed so far. There is nothing to click: rounds are automatic.
 */
import { useEffect, useRef, useState } from "react";
import type { BattleState, DuelAttack } from "shared/protocol";
import { duelFrame } from "shared/duel-playback";

type Props = { myId: string; battle: BattleState; clockOffsetMs: number };

const half = (n: number) => (n % 2 === 0 ? String(n / 2) : (n / 2).toFixed(1));

export function BattleModal({ myId, battle, clockOffsetMs }: Props) {
  const { reveal, startedAt, roundMs } = battle;
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const tick = () => setNow(Date.now() + clockOffsetMs);
    tick();
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  }, [battle.id, clockOffsetMs]);

  const frame = duelFrame(reveal, startedAt, roundMs, now);
  const nameOf = (id: string) => reveal.fighters.find((f) => f.id === id)?.username ?? "?";
  const describe = (a: DuelAttack) =>
    `${nameOf(a.attackerId)} attacks ${nameOf(a.defenderId)}: ${a.attackTotal} vs ${a.defenseTotal}` +
    (a.damageHalf > 0 ? `, ${half(a.damageHalf)} damage` : ", blocked");
  const untilStart = Math.max(0, Math.ceil((startedAt - now) / 1000));

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [frame.events.length]);

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50">
      <div role="dialog" aria-modal="true" aria-labelledby="battle-title" className="bg-slate-900 border border-amber-400/50 rounded-xl p-6 w-full max-w-md text-white shadow-2xl">
        <div className="flex items-center justify-between gap-2 mb-4">
          <h2 id="battle-title" className="text-xl font-bold text-amber-400">Duel in {battle.zoneId.toUpperCase()}</h2>
          <span className="px-2.5 py-1 rounded text-xs font-mono font-bold border bg-slate-800 text-amber-300 border-amber-400/40">
            {untilStart > 0 ? `Starts in ${untilStart}s` : `Round ${frame.round}/${reveal.rounds.length}`}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-4 mb-4">
          {reveal.fighters.map((f) => {
            const hpHalf = frame.hpHalf[f.id] ?? f.maxHpHalf;
            const pct = Math.round((hpHalf / f.maxHpHalf) * 100);
            return (
              <div key={f.id} className="bg-slate-800 p-3 rounded-lg">
                <div className="font-semibold">{f.username}{f.id === myId ? " (you)" : ""}</div>
                <div className="text-xs text-slate-400 mt-0.5 font-mono">ATK {f.attack} · DEF {f.defense} · STA {f.stamina}</div>
                <div className="mt-2 h-2 rounded bg-slate-950 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${f.username} health`}>
                  <div className="h-full bg-emerald-500 transition-all duration-300" style={{ width: `${pct}%` }} />
                </div>
                <div className="text-xs text-emerald-400 font-mono mt-1">HP {half(hpHalf)} / {half(f.maxHpHalf)}</div>
              </div>
            );
          })}
        </div>

        <div role="log" aria-live="polite" className="bg-slate-950 rounded p-3 h-32 overflow-y-auto text-xs space-y-1 font-mono text-slate-300">
          {frame.events.length === 0 && <div className="text-slate-500">Get ready...</div>}
          {frame.events.map((e, i) => (
            <div key={i}>&gt; R{e.round}: {describe(e.attack)}</div>
          ))}
          <div ref={logEndRef} />
        </div>
      </div>
    </div>
  );
}
