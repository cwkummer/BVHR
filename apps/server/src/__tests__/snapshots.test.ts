/**
 * The projections of room state sent to clients: what a player is told about their own place and trip, and a duel as one player should see it
 * (including that a player never sees the other's pending choice).
 */
import { describe, expect, test } from "bun:test";
import { type BattleSource, type PlacedPlayer, toBattleState, toSelfState, toTrip } from "../room/snapshots";

describe("trips and self state", () => {
  const base: PlacedPlayer = {
    playerId: "p1",
    username: "Ann",
    buildingId: 3,
    travelTo: null,
    departedAt: 100,
    arrivesAt: 200,
    hpHalf: 30,
  };

  test("a player inside a building has no public trip and knows their building", () => {
    expect(toTrip(base)).toBeNull();
    expect(toSelfState(base, 38)).toEqual({ username: "Ann", buildingId: 3, trip: null, hpHalf: 30, maxHpHalf: 38 });
  });

  test("a travelling player has a public trip and no building", () => {
    const moving = { ...base, travelTo: 9 };
    const trip = { playerId: "p1", username: "Ann", from: 3, to: 9, departedAt: 100, arrivesAt: 200 };
    expect(toTrip(moving)).toEqual(trip);
    expect(toSelfState(moving, 38)).toEqual({ username: "Ann", buildingId: null, trip, hpHalf: 30, maxHpHalf: 38 });
  });

  test("a trip carries no hit points or other private numbers", () => {
    expect(Object.keys(toTrip({ ...base, travelTo: 9 })!).sort()).toEqual(
      ["arrivesAt", "departedAt", "from", "playerId", "to", "username"].sort(),
    );
  });
});

describe("toBattleState", () => {
  const row: BattleSource = {
    id: "b1",
    buildingId: 12,
    player1Id: "p1",
    player2Id: "p2",
    fightersJson: JSON.stringify([{ id: "p1" }, { id: "p2" }]),
    roundsJson: JSON.stringify([{ round: 1 }]),
    round: 2,
    roundStartedAt: 1000,
    roundEndsAt: 3750,
    action1: "ATTACK",
    action2: "FLEE",
    status: "ACTIVE",
  };

  test("parses the stored duel and derives the round length", () => {
    const s = toBattleState(row, "p1");
    expect(s.fighters.map((f) => f.id)).toEqual(["p1", "p2"]);
    expect(s.rounds).toEqual([{ round: 1 } as never]);
    expect(s).toMatchObject({
      id: "b1",
      buildingId: 12,
      round: 2,
      roundStartedAt: 1000,
      roundEndsAt: 3750,
      roundMs: 2750,
      status: "ACTIVE",
    });
  });

  test("each player sees only their own choice", () => {
    expect(toBattleState(row, "p1").myAction).toBe("ATTACK");
    expect(toBattleState(row, "p2").myAction).toBe("FLEE");
  });

  test("a bystander, an unset choice or a garbage value gives no choice", () => {
    expect(toBattleState(row, "p3").myAction).toBeNull();
    expect(toBattleState({ ...row, action1: null }, "p1").myAction).toBeNull();
    expect(toBattleState({ ...row, action1: "DANCE" }, "p1").myAction).toBeNull();
  });
});
