/**
 * Unit tests covering JWT scope isolation between session tokens and WebSocket tickets, and JWKS cache TTL clamping.
 */

import { describe, expect, test } from "bun:test";
import { mintSessionToken, mintWsTicket, parseCacheMaxAgeMs, verifySessionToken, verifyWsTicket } from "../auth";
import { parseChosenStats, parsePlayerIdHeader } from "../player-identity";

describe("JWT scope isolation and JWKS cache parsing", () => {
  const secret = "unit-test-secret-key-12345";

  test("prevents ws tickets from authenticating session endpoints and binds tickets to roomId", async () => {
    const sessionJwt = await mintSessionToken(secret, "user-1", "Hero");
    const wsTicket = await mintWsTicket(secret, "user-1", "na-overworld-1");

    // Session token passes session verification; wsTicket must be rejected as a session Bearer token.
    expect(await verifySessionToken(`Bearer ${sessionJwt}`, secret)).toBe("user-1");
    expect(await verifySessionToken(`Bearer ${wsTicket}`, secret)).toBeNull();

    // WebSocket ticket is valid only for the bound regional room ID.
    expect(await verifyWsTicket(wsTicket, secret, "na-overworld-1")).toBe("user-1");
    expect(await verifyWsTicket(wsTicket, secret, "na-overworld-2")).toBeNull();
  });

  test("clamps Cache-Control max-age within safe bounds", () => {
    expect(parseCacheMaxAgeMs("public, max-age=1800")).toBe(1_800_000);
    expect(parseCacheMaxAgeMs("public, max-age=10")).toBe(300_000);
    expect(parseCacheMaxAgeMs("public, max-age=999999")).toBe(21_600_000);
  });
});

describe("player id header validation", () => {
  test("accepts a normal id", () => {
    expect(parsePlayerIdHeader("3f2c1b7a-9d4e-4f6a-8c1d-2b5e7a9c0d1e")).toBe("3f2c1b7a-9d4e-4f6a-8c1d-2b5e7a9c0d1e");
  });

  test("rejects a missing, empty or oversized id", () => {
    expect(parsePlayerIdHeader(null)).toBeNull();
    expect(parsePlayerIdHeader("")).toBeNull();
    expect(parsePlayerIdHeader("x".repeat(65))).toBeNull();
    expect(parsePlayerIdHeader("x".repeat(64))).toBe("x".repeat(64));
  });
});

describe("stats chosen for a game", () => {
  const gear = { weaponBonus: 7, armorBonus: 5 };

  test("accepts every build, adds the gear and drops unknown fields", () => {
    for (const [attack, defense, stamina] of [
      [5, 4, 3],
      [5, 3, 4],
      [4, 5, 3],
      [4, 3, 5],
      [3, 5, 4],
      [3, 4, 5],
      [4, 4, 4],
    ]) {
      expect(parseChosenStats({ attack, defense, stamina, extra: 1 }, gear)).toEqual({
        attack,
        defense,
        stamina,
        ...gear,
      });
    }
  });

  test("rejects 0/0/0, other arrays, impossible values and non-objects", () => {
    expect(parseChosenStats(null, gear)).toBeNull();
    expect(parseChosenStats("5/4/3", gear)).toBeNull();
    expect(parseChosenStats({ attack: 0, defense: 0, stamina: 0 }, gear)).toBeNull();
    expect(parseChosenStats({ attack: 5, defense: 5, stamina: 3 }, gear)).toBeNull();
    expect(parseChosenStats({ attack: 4.5, defense: 4, stamina: 3.5 }, gear)).toBeNull();
    expect(parseChosenStats({ attack: "4", defense: 4, stamina: 4 }, gear)).toBeNull();
    expect(parseChosenStats({ attack: 5, defense: 4 }, gear)).toBeNull();
  });

  test("rejects gear outside 0–7 weapon and 0–5 armor", () => {
    const ok = { attack: 5, defense: 4, stamina: 3 };
    expect(parseChosenStats(ok, { weaponBonus: 8, armorBonus: 0 })).toBeNull();
    expect(parseChosenStats(ok, { weaponBonus: 0, armorBonus: 6 })).toBeNull();
    expect(parseChosenStats(ok, { weaponBonus: -1, armorBonus: 0 })).toBeNull();
  });
});
