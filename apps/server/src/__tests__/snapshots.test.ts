/**
 * The projections of room state sent to clients: a lean player snapshot and a duel as one player should see it
 * (including that a player never sees the other's pending choice).
 */
import { describe, expect, test } from "bun:test";
import { createLivePlayer } from "../room/live-player";
import { type BattleSource, toBattleState, toPlayerSnapshot } from "../room/snapshots";

describe("toPlayerSnapshot", () => {
  test("keeps only what clients may see", () => {
    const live = createLivePlayer(
      {
        id: "p1",
        username: "Ann",
        x: 5,
        y: 6,
        currentZoneId: "arena",
        battleId: "b1",
        attack: 5,
        defense: 4,
        stamina: 3,
      } as never,
      0,
    );
    expect(toPlayerSnapshot(live)).toEqual({
      id: "p1",
      username: "Ann",
      x: 5,
      y: 6,
      currentZoneId: "arena",
      battleId: "b1",
    });
  });
});

describe("toBattleState", () => {
  const row: BattleSource = {
    id: "b1",
    zoneId: "arena",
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
      zoneId: "arena",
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
