/**
 * Unit tests covering core shared physics, the pairing of players who walk into a duel zone,
 * JWT scope isolation between session tokens and WebSocket tickets, and JWKS cache TTL clamping.
 */

import { describe, expect, test } from "bun:test";
import { MAP_HEIGHT, MAP_WIDTH, PLAYER_RADIUS, stepMovement, WALLS } from "shared/map-zones";
import { mintSessionToken, mintWsTicket, parseCacheMaxAgeMs, verifySessionToken, verifyWsTicket } from "../auth";
import { type EncounterCandidate, pickEncounterPairs } from "../encounters";
import { parseChosenStats, parsePlayerIdHeader } from "../player-identity";

describe("movement and collision physics", () => {
  test("clamps movement inside world bounds", () => {
    const topLeft = stepMovement(PLAYER_RADIUS, PLAYER_RADIUS, -1, -1, 1);
    expect(topLeft.x).toBe(PLAYER_RADIUS);
    expect(topLeft.y).toBe(PLAYER_RADIUS);

    const bottomRight = stepMovement(MAP_WIDTH - PLAYER_RADIUS, MAP_HEIGHT - PLAYER_RADIUS, 1, 1, 1);
    expect(bottomRight.x).toBe(MAP_WIDTH - PLAYER_RADIUS);
    expect(bottomRight.y).toBe(MAP_HEIGHT - PLAYER_RADIUS);
  });

  test("pushes player out of solid wall rectangles", () => {
    const rock = WALLS[0];
    const startX = rock.x - PLAYER_RADIUS - 2;
    const startY = rock.y + rock.h / 2;
    const moved = stepMovement(startX, startY, 1, 0, 0.2);
    expect(moved.x).toBeLessThanOrEqual(rock.x - PLAYER_RADIUS + 0.01);
  });
});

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

describe("encounter matching", () => {
  const mk = (id: string, over: Partial<EncounterCandidate> = {}): EncounterCandidate => ({
    id,
    currentZoneId: "tavern",
    battleId: null,
    battleCooldownUntil: 0,
    zoneArmed: false,
    zoneEnteredAt: 0,
    ...over,
  });

  test("armed entrant is paired with an idle player and returned as the challenger (`first`)", () => {
    const [pair] = pickEncounterPairs([mk("idle"), mk("entrant", { zoneArmed: true })], 1000);
    expect(pair.first.id).toBe("entrant");
    expect(pair.second.id).toBe("idle");
  });

  test("when both players are armed, the one who entered most recently leads", () => {
    const early = mk("early", { zoneArmed: true, zoneEnteredAt: 100 });
    const late = mk("late", { zoneArmed: true, zoneEnteredAt: 900 });
    // Order in the list must not matter.
    for (const list of [
      [early, late],
      [late, early],
    ]) {
      const [pair] = pickEncounterPairs(list, 1000);
      expect(pair.first.id).toBe("late");
      expect(pair.second.id).toBe("early");
    }
  });

  test("two disarmed players standing together do not rematch", () => {
    expect(pickEncounterPairs([mk("a"), mk("b")], 1000)).toHaveLength(0);
  });

  test("armed player waits out immunity, then fights once it expires", () => {
    const players = [mk("a", { zoneArmed: true, battleCooldownUntil: 2000 }), mk("b")];
    expect(pickEncounterPairs(players, 1999)).toHaveLength(0);
    expect(pickEncounterPairs(players, 2000)).toHaveLength(1);
  });

  test("ignores players in battle or in different zones", () => {
    const players = [
      mk("a", { zoneArmed: true }),
      mk("b", { battleId: "x" }),
      mk("c", { currentZoneId: "bank" }),
      mk("d", { currentZoneId: null }),
    ];
    expect(pickEncounterPairs(players, 1000)).toHaveLength(0);
  });

  test("pairs are disjoint when a zone has several players", () => {
    const pairs = pickEncounterPairs(
      [mk("a", { zoneArmed: true }), mk("b"), mk("c", { zoneArmed: true }), mk("d")],
      1000,
    );
    const ids = pairs.flatMap((p) => [p.first.id, p.second.id]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(pairs).toHaveLength(2);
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
