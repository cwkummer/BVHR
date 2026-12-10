/**
 * Unit tests for reading the player's id out of a session token. The id is read without any request, so these
 * cover every shape of token the client could be holding, including damaged ones.
 */
import { describe, expect, test } from "bun:test";
import { loadSavedSession, SESSION_STORAGE_KEY, sessionTokenSubject } from "../session-token";

/** Builds an unsigned token-shaped string: three dot-separated base64url parts, the middle one being the payload. */
function tokenWith(payload: unknown): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.signature`;
}

describe("sessionTokenSubject", () => {
  test("returns the sub claim of a well-formed token", () => {
    expect(sessionTokenSubject(tokenWith({ sub: "user-123", exp: 1 }))).toBe("user-123");
  });

  test("handles base64url characters and missing padding", () => {
    // This payload encodes to a base64url string that contains both "-" and "_" and has no "=" padding.
    const sub = "??>>??>>?";
    expect(sessionTokenSubject(tokenWith({ sub }))).toBe(sub);
  });

  test("returns null when there is no sub, or it is not a string", () => {
    expect(sessionTokenSubject(tokenWith({ exp: 1 }))).toBeNull();
    expect(sessionTokenSubject(tokenWith({ sub: 42 }))).toBeNull();
    expect(sessionTokenSubject(tokenWith({ sub: null }))).toBeNull();
  });

  test("returns null for a token that is damaged rather than throwing", () => {
    expect(sessionTokenSubject("")).toBeNull();
    expect(sessionTokenSubject("not-a-token")).toBeNull();
    expect(sessionTokenSubject("a.%%%.c")).toBeNull();
    expect(sessionTokenSubject(`a.${Buffer.from("not json").toString("base64url")}.c`)).toBeNull();
  });
});

describe("loadSavedSession", () => {
  /** A minimal in-memory stand-in for `sessionStorage` that records removals. */
  function storageWith(value: string | null) {
    const removed: string[] = [];
    return {
      removed,
      getItem: (key: string) => (key === SESSION_STORAGE_KEY ? value : null),
      removeItem: (key: string) => void removed.push(key),
    };
  }

  test("returns the saved session when its token is readable", () => {
    const token = tokenWith({ sub: "user-123" });
    const storage = storageWith(JSON.stringify({ token }));
    expect(loadSavedSession(storage)).toEqual({ token });
    expect(storage.removed).toEqual([]);
  });

  test("returns null and leaves storage alone when nothing is saved", () => {
    const storage = storageWith(null);
    expect(loadSavedSession(storage)).toBeNull();
    expect(storage.removed).toEqual([]);
  });

  test("discards anything unusable, so the player signs in again instead of getting a broken session", () => {
    const unusable = [
      "not json",
      "null",
      "42",
      JSON.stringify({}),
      JSON.stringify({ token: 7 }),
      JSON.stringify({ token: "not-a-token" }),
      JSON.stringify({ token: tokenWith({ exp: 1 }) }), // readable, but no player id
    ];
    for (const value of unusable) {
      const storage = storageWith(value);
      expect(loadSavedSession(storage)).toBeNull();
      expect(storage.removed).toEqual([SESSION_STORAGE_KEY]);
    }
  });
});
