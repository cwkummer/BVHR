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
