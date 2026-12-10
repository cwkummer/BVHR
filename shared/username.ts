/**
 * The rules for a player's name, shared by the server (which enforces them) and the client (which uses them to give
 * feedback before saving). A name is what every opponent sees, so it is kept to plain visible characters: no emoji,
 * and no invisible or text-reversing characters that could be used to hide or fake a name.
 *
 *  - 3 to 20 characters, after cleaning up: Unicode-normalised (NFC), trimmed, and runs of spaces made into one.
 *  - Letters (any language), digits, combining marks (needed by many scripts), spaces, and `_ - . '`.
 *  - It starts and ends with a letter or digit.
 *
 * Names are also unique ignoring upper and lower case; the server checks that against the database.
 */

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;

const ALLOWED = /^[\p{L}\p{M}\p{Nd} _.'-]+$/u;
const EDGE = /^[\p{L}\p{Nd}]/u;
const EDGE_END = /[\p{L}\p{M}\p{Nd}]$/u;

/** The number of characters a person would count (an accented letter or a symbol counts once). */
const lengthOf = (s: string): number => Array.from(s).length;

/** Why a name was not accepted, in words fit to show the player. */
export type UsernameResult = { ok: true; username: string } | { ok: false; error: string };

/** Tidies a name the way it will be saved: NFC, outer spaces removed, runs of whitespace made into one space. */
export function tidyUsername(raw: string): string {
  return raw.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** Checks a name a player typed. On success, `username` is the tidied name to save. */
export function checkUsername(raw: unknown): UsernameResult {
  if (typeof raw !== "string") return { ok: false, error: "Enter a name." };
  const username = tidyUsername(raw);
  const length = lengthOf(username);
  if (length < USERNAME_MIN_LENGTH) return { ok: false, error: `Use at least ${USERNAME_MIN_LENGTH} characters.` };
  if (length > USERNAME_MAX_LENGTH) return { ok: false, error: `Use at most ${USERNAME_MAX_LENGTH} characters.` };
  if (!ALLOWED.test(username)) {
    return { ok: false, error: "Use letters, numbers, spaces and _ - . ' only." };
  }
  if (!EDGE.test(username) || !EDGE_END.test(username)) {
    return { ok: false, error: "Start and end the name with a letter or number." };
  }
  return { ok: true, username };
}

/**
 * Turns the name Google gives us into a valid username, or null when nothing usable is left (an all-emoji name, or
 * under 3 characters once the unusable ones are removed). Characters that are not allowed are dropped, not
 * rejected, because the player did not choose this name yet; a name that is too long is cut at 20 characters.
 */
export function usernameFromGoogleName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const kept = Array.from(tidyUsername(raw))
    .map((ch) => (/[\p{L}\p{M}\p{Nd} _.'-]/u.test(ch) ? ch : " "))
    .join("");
  const cut = Array.from(tidyUsername(kept)).slice(0, USERNAME_MAX_LENGTH).join("");
  // Cutting may leave punctuation or a space at the end; take it off, and anything awkward at the start.
  const trimmed = cut.replace(/^[^\p{L}\p{Nd}]+/u, "").replace(/[^\p{L}\p{M}\p{Nd}]+$/u, "");
  const result = checkUsername(trimmed);
  return result.ok ? result.username : null;
}
