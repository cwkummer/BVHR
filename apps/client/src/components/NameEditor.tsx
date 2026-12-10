/**
 * The player's name as opponents see it, with a way to change it. It starts as the player's Google name (cleaned up
 * by the server) and can be changed here before joining a lobby. The naming rules are the server's (`shared/username`),
 * used here only to give feedback while typing; the server decides, and also refuses a name someone else has.
 */
import { useState } from "react";
import { checkUsername, USERNAME_MAX_LENGTH } from "shared/username";

type Props = {
  /** The name the player has now. */
  username: string;
  /** Saves a new name (already tidied); rejects with a readable message, e.g. when the name is taken. */
  onRename: (username: string) => Promise<void>;
};

export function NameEditor({ username, onRename }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(username);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checked = checkUsername(draft);
  const unchanged = checked.ok && checked.username === username;
  // Say what is wrong with the typed name straight away, but not before they have changed it.
  const problem = error ?? (draft !== username && !checked.ok ? checked.error : null);

  const start = () => {
    setDraft(username);
    setError(null);
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setError(null);
  };
  const save = async () => {
    if (!checked.ok || unchanged || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRename(checked.username);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change your name");
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <p className="mt-3 text-sm text-slate-300">
        Playing as <strong className="text-white">{username}</strong>{" "}
        <button
          type="button"
          onClick={start}
          className="ml-1 text-amber-400 hover:text-amber-300 underline cursor-pointer"
        >
          Change name
        </button>
      </p>
    );
  }

  return (
    <div className="mt-3">
      <label htmlFor="player-name" className="block text-sm text-slate-300">
        Your name <span className="text-slate-500">(other players see it)</span>
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id="player-name"
          // biome-ignore lint/a11y/noAutofocus: the field only appears after the player asks to change their name
          autoFocus
          value={draft}
          // Longer than the limit on purpose: a too-long name is explained, not silently cut.
          maxLength={USERNAME_MAX_LENGTH * 2}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void save();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              cancel();
            }
          }}
          aria-invalid={problem !== null}
          aria-describedby={problem ? "player-name-problem" : undefined}
          className="flex-1 min-w-0 rounded border border-slate-600 bg-slate-950 px-2 py-1 text-sm text-white"
        />
        <button
          type="button"
          disabled={!checked.ok || unchanged || busy}
          onClick={() => void save()}
          className="py-1 px-3 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-sm cursor-pointer"
        >
          {busy ? "Saving..." : "Save name"}
        </button>
        <button type="button" onClick={cancel} className="text-sm text-slate-400 hover:text-slate-200 cursor-pointer">
          Cancel
        </button>
      </div>
      {problem && (
        <p id="player-name-problem" role="alert" className="mt-1 text-sm text-rose-400">
          {problem}
        </p>
      )}
    </div>
  );
}
