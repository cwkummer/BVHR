/**
 * Reads the `sub` claim (the player's id) of a session token, or null when the token is malformed or has no string
 * `sub`. The token is not verified here: the id is only used to find the player in screens shown when no room is
 * connected and to compare identities, never to trust one. The server verifies every token it is given.
 */
export function sessionTokenSubject(token: string): string | null {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const sub = (JSON.parse(atob(payload)) as { sub?: unknown }).sub;
    return typeof sub === "string" ? sub : null;
  } catch {
    return null;
  }
}

/** Where the session is kept: browser-wide, so a new tab does not ask the player to sign in again. */
export const SESSION_STORAGE_KEY = "rpg_auth";

/**
 * Reads the session saved in `storage` on startup. Anything unusable is removed and treated as signed out, so the
 * player sees the sign-in screen instead of a broken session: nothing saved, text that is not JSON, JSON without a
 * string `token`, or a token whose player id cannot be read (which would leave the end screen waiting forever).
 */
export function loadSavedSession(storage: Pick<Storage, "getItem" | "removeItem">): { token: string } | null {
  const saved = storage.getItem(SESSION_STORAGE_KEY);
  if (!saved) return null;
  try {
    const token = (JSON.parse(saved) as { token?: unknown } | null)?.token;
    if (typeof token === "string" && sessionTokenSubject(token) !== null) return { token };
  } catch {
    // Fall through: not JSON.
  }
  storage.removeItem(SESSION_STORAGE_KEY);
  return null;
}
