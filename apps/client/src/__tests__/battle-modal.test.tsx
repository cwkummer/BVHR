/**
 * Render tests for the duel screen: fighters and health, the round log wording, the countdown and the
 * lock once a choice could no longer reach the room in time. Rendered to static HTML (effects do not run).
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { BattleState, DuelFighter, DuelRound } from "shared/protocol";
import { BattleModal } from "../components/BattleModal";

const fighter = (id: string, username: string, over: Partial<DuelFighter> = {}): DuelFighter => ({
  id,
  username,
  attack: 5,
  defense: 4,
  stamina: 3,
  weaponBonus: 0,
  armorBonus: 0,
  maxHpHalf: 20,
  startHpHalf: 20,
  drHalf: 0,
  ...over,
});

const battle = (over: Partial<BattleState> = {}, now = Date.now()): BattleState => ({
  id: "b1",
  buildingId: 3,
  player1Id: "me",
  player2Id: "bob",
  fighters: [fighter("me", "Me"), fighter("bob", "Bob")],
  rounds: [],
  round: 1,
  roundStartedAt: now,
  roundEndsAt: now + 2750,
  roundMs: 2750,
  status: "ACTIVE",
  myAction: null,
  ...over,
});

const render = (b: BattleState, opts: { offset?: number; latency?: number } = {}) =>
  renderToStaticMarkup(
    <BattleModal
      myId="me"
      battle={b}
      where="D1"
      clockOffsetMs={opts.offset ?? 0}
      latencyMs={opts.latency ?? 0}
      onAction={() => {}}
    />,
  );

const attackRound: DuelRound = {
  round: 1,
  firstAttackerId: "me",
  actions: { me: "ATTACK", bob: "ATTACK" },
  attacks: [
    {
      attackerId: "me",
      defenderId: "bob",
      attackRoll: 4,
      defenseRoll: 2,
      attackBonus: 0,
      attackTotal: 9,
      defenseTotal: 6,
      damageHalf: 3,
      defenderHpHalf: 17,
    },
    {
      attackerId: "bob",
      defenderId: "me",
      attackRoll: 1,
      defenseRoll: 5,
      attackBonus: 0,
      attackTotal: 3,
      defenseTotal: 9,
      damageHalf: 0,
      defenderHpHalf: 20,
    },
  ],
  fledIds: [],
};

describe("BattleModal", () => {
  test("shows both fighters, the round and the building", () => {
    const html = render(battle());
    expect(html).toContain("Duel in building D1");
    expect(html).toContain("Round 1");
    expect(html).toContain("Me (you)");
    expect(html).toContain("Bob");
    expect(html).toContain("HP 10 / 10");
  });

  test("health follows the resolved rounds and fractional damage shows a half", () => {
    const html = render(battle({ rounds: [attackRound], round: 2 }));
    expect(html).toContain("HP 8.5 / 10");
    expect(html).toContain("HP 10 / 10");
    expect(html).toContain("Bob health");
  });

  test("health starts from the hit points a fighter brought, not their maximum", () => {
    const html = render(battle({ fighters: [fighter("me", "Me", { startHpHalf: 7 }), fighter("bob", "Bob")] }));
    expect(html).toContain("HP 3.5 / 10");
    expect(html).toContain("HP 10 / 10");
    expect(html).toContain('aria-valuenow="35"');
  });

  test("the log words hits, blocked attacks and flees", () => {
    const fled: DuelRound = {
      round: 2,
      firstAttackerId: "bob",
      actions: { me: "FLEE", bob: "ATTACK" },
      attacks: [],
      fledIds: ["me"],
    };
    const html = render(battle({ rounds: [attackRound, fled], round: 3 }));
    expect(html).toContain("R1: Me attacks Bob: 9 vs 6, 1.5 damage");
    expect(html).toContain("R1: Bob attacks Me: 3 vs 9, blocked");
    expect(html).toContain("R2: Me flees");
    expect(html).not.toContain("Choose Attack or Flee...");
  });

  test("a fighter who tried to flee but was defeated is reported", () => {
    const r: DuelRound = {
      round: 1,
      firstAttackerId: "bob",
      actions: { me: "FLEE", bob: "ATTACK" },
      fledIds: [],
      attacks: [
        {
          attackerId: "bob",
          defenderId: "me",
          attackRoll: 6,
          defenseRoll: 1,
          attackBonus: 0,
          attackTotal: 12,
          defenseTotal: 5,
          damageHalf: 20,
          defenderHpHalf: 0,
        },
      ],
    };
    const html = render(battle({ rounds: [r], round: 2 }));
    expect(html).toContain("Me tried to flee but was defeated");
    expect(html).toContain("HP 0 / 10");
  });

  test("an empty log prompts for a choice", () => {
    expect(render(battle())).toContain("Choose Attack or Flee...");
  });

  test("with no choice yet the player is told they will attack", () => {
    expect(render(battle())).toContain("No choice yet: you will attack in 3s.");
  });

  test("the chosen action is marked and described", () => {
    const atk = render(battle({ myAction: "ATTACK" }));
    expect(atk).toContain("You will attack this round.");
    const flee = render(battle({ myAction: "FLEE" }));
    expect(flee).toContain("You will flee at the end of this round");
    expect(flee).toMatch(/aria-pressed="true"[^>]*>Flee/);
    expect(flee).toMatch(/aria-pressed="false"[^>]*>Attack/);
  });

  test("a full bar at the round start, with the buttons enabled", () => {
    const html = render(battle());
    expect(html).toContain('aria-valuenow="100"');
    expect(html).not.toMatch(/<button[^>]* disabled=""/);
  });

  test("once the round is over the bar is empty and the buttons lock", () => {
    const now = Date.now();
    const html = render(battle({ roundStartedAt: now - 4000, roundEndsAt: now - 1000, myAction: "FLEE" }));
    expect(html).toContain("Locked in: you will flee this round.");
    expect((html.match(/<button[^>]* disabled=""/g) ?? []).length).toBe(2);
    expect(html).toContain('data-testid="round-timer"');
    expect(html).toMatch(/data-testid="round-timer"[^>]*aria-valuenow="0"/);
  });

  test("a slow connection ends the bar early", () => {
    // 800 ms one way: the bar ends 550 ms (800 minus the 250 ms grace) before the round does.
    const now = Date.now();
    const html = render(battle({ roundStartedAt: now - 2300, roundEndsAt: now + 450 }), { latency: 800 });
    expect(html).toContain("Locked in");
  });

  test("the server clock offset moves the deadline", () => {
    const now = Date.now();
    const b = battle({ roundStartedAt: now, roundEndsAt: now + 2750 });
    // Client clock 5 s behind the server: the server's time is already past the round's end.
    expect(render(b, { offset: 5000 })).toContain("Locked in");
    expect(render(b, { offset: 0 })).not.toContain("Locked in");
  });
});
