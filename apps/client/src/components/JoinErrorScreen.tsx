/**
 * Shown when signing in or finding a game fails (or a session expires). With a session the player can try again or
 * sign out; without one the only action is going back to the sign-in screen.
 */
type Props = {
  message: string;
  /** Whether the player still has a session: it decides which buttons make sense. */
  signedIn: boolean;
  onRetry: () => void;
  /** Signs out (with a session) or just dismisses the message (without one). */
  onLeave: () => void;
};

export function JoinErrorScreen({ message, signedIn, onRetry, onLeave }: Props) {
  return (
    <main
      role="alert"
      className="w-full h-screen bg-slate-950 text-slate-200 flex flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <h1 className="text-lg font-semibold text-rose-400">Something went wrong</h1>
      <p className="max-w-md text-sm text-slate-300">{message}</p>
      <div className="flex items-center gap-2">
        {signedIn && (
          <button
            type="button"
            onClick={onRetry}
            className="px-4 py-2 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm cursor-pointer"
          >
            Try again
          </button>
        )}
        <button
          type="button"
          onClick={onLeave}
          className="px-4 py-2 rounded bg-slate-800 text-white text-sm border border-slate-600 cursor-pointer"
        >
          {signedIn ? "Sign out" : "Back to sign-in"}
        </button>
      </div>
    </main>
  );
}
