/**
 * Unit tests for the naming rules shared by the server and the client: what a typed name must look like, and how a
 * name from Google becomes a starting name.
 */
import { describe, expect, test } from "bun:test";
import {
  checkUsername,
  tidyUsername,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  usernameFromGoogleName,
} from "shared/username";

const ok = (raw: string) => {
  const r = checkUsername(raw);
  if (!r.ok) throw new Error(`expected ${JSON.stringify(raw)} to be accepted: ${r.error}`);
  return r.username;
};
const why = (raw: unknown) => {
  const r = checkUsername(raw);
  return r.ok ? null : r.error;
};

describe("tidyUsername", () => {
  test("trims, makes runs of whitespace one space, and normalises to NFC", () => {
    expect(tidyUsername("  Ann \t\n  Lee ")).toBe("Ann Lee");
    expect(tidyUsername("Ann\u2028\u00a0Lee")).toBe("Ann Lee"); // line separators and non-breaking spaces are spaces
    expect(tidyUsername("Café")).toBe("Café"); // e + combining accent becomes é
  });
});

describe("checkUsername", () => {
  test("accepts ordinary names, in any language, and returns them tidied", () => {
    expect(ok("Alice")).toBe("Alice");
    expect(ok("  Mary   Jane  ")).toBe("Mary Jane");
    expect(ok("O'Brien")).toBe("O'Brien");
    expect(ok("jean-luc_9.1")).toBe("jean-luc_9.1");
    expect(ok("José")).toBe("José");
    expect(ok("Анна")).toBe("Анна");
    expect(ok("山田太郎")).toBe("山田太郎");
    expect(ok("नमस्ते")).toBe("नमस्ते"); // combining marks are part of the script
    expect(ok("007")).toBe("007");
  });

  test("the length limits count characters, not code units", () => {
    expect(ok("a".repeat(USERNAME_MAX_LENGTH))).toHaveLength(USERNAME_MAX_LENGTH);
    expect(why("a".repeat(USERNAME_MAX_LENGTH + 1))).toMatch(/at most 20/);
    expect(why("ab")).toMatch(/at least 3/);
    expect(why("   ab   ")).toMatch(/at least 3/); // spaces do not count
    expect(ok("𝒜𝒷𝒸")).toBe("𝒜𝒷𝒸"); // three characters, six code units
    expect(USERNAME_MIN_LENGTH).toBe(3);
  });

  test("rejects emoji, symbols and anything invisible or text-reversing", () => {
    // Invisible and direction-changing characters are built from code points so they stay visible in this file.
    const zeroWidthSpace = String.fromCodePoint(0x200b);
    const rightToLeftOverride = String.fromCodePoint(0x202e);
    const nul = String.fromCodePoint(0);
    for (const bad of [
      "Hero🎉",
      "a<b>c",
      `a${zeroWidthSpace}b c`,
      `ab${rightToLeftOverride}c`,
      `a${nul}bc`,
      "Ann@Lee",
      "a/b/c",
    ]) {
      expect(why(bad)).not.toBeNull();
    }
    expect(why("Hero🎉")).toMatch(/letters, numbers/);
  });

  test("must start and end with a letter or number", () => {
    for (const bad of ["-Alice", "Alice-", "_bob_", ".dot.", "'quote'", "ab c-"]) {
      expect(why(bad)).toMatch(/start and end/i);
    }
  });

  test("anything that is not text is refused", () => {
    for (const bad of [undefined, null, 42, {}, ["Alice"], true]) expect(why(bad)).toMatch(/Enter a name/);
  });
});

describe("usernameFromGoogleName", () => {
  test("keeps a normal name as it is", () => {
    expect(usernameFromGoogleName("Alice Smith")).toBe("Alice Smith");
    expect(usernameFromGoogleName("  Zoë   O'Brien ")).toBe("Zoë O'Brien");
  });

  test("drops characters a name cannot hold instead of refusing the whole name", () => {
    expect(usernameFromGoogleName("Pat 🎉 Lee")).toBe("Pat Lee");
    expect(usernameFromGoogleName(`A${String.fromCodePoint(0x202e)}bc`)).toBe("A bc");
    expect(usernameFromGoogleName("Dr. Smith (MD)")).toBe("Dr. Smith MD");
  });

  test("cuts a long name at 20 characters without leaving a dangling space or mark", () => {
    expect(usernameFromGoogleName("x".repeat(50))).toBe("x".repeat(20));
    expect(usernameFromGoogleName("Alexander Montgomery Smithson")).toBe("Alexander Montgomery");
    expect(usernameFromGoogleName("Alexandra Montgomeries Jr")).toBe("Alexandra Montgomeri");
    expect(usernameFromGoogleName("Alexandra Montgome- Smith")).toBe("Alexandra Montgome"); // the cut leaves "- "
  });

  test("gives null when nothing usable is left, so the player gets a generated name", () => {
    for (const none of [undefined, null, 5, "", "   ", "🎉🎉🎉", "Al", "-.-", String.fromCodePoint(0x200b).repeat(3)]) {
      expect(usernameFromGoogleName(none)).toBeNull();
    }
  });
});
