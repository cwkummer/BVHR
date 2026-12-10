/**
 * What happens after a duel: the loser is out, the winner fights the next player waiting in the building at once
 * (with the hit points left from the first duel), and a player arriving at a building where a duel is going waits
 * their turn. Part of the duel suites; see `support/battle-suite.ts` for the shared setup. A round is `ROUND` ms here.
 */
import { describe, expect, test } from "bun:test";
import { useBattleServer } from "./support/battle-suite";
import { waitUntil } from "./support/client";

const battle = useBattleServer();
const { joinTogether } = battle;

describe("after a duel", () => {
  test("the loser is out and everyone is told who killed whom; the winner at once fights the player who was waiting, with the hit points they have left", async () => {
    const [a, b, c] = await joinTogether(["rema", "remb", "remc"]);
    const home = a.building!;
    await b.travelTo(home);
    const first = await a.waitFor("BATTLE_STARTED");
    // C sets off for the same building and arrives while the duel is being played: it waits inside.
    await c.travelTo(home);
    expect(c.all("BATTLE_STARTED")).toHaveLength(0);
    expect(a.all("BATTLE_ENDED")).toHaveLength(0);

    const end = await a.waitFor("BATTLE_ENDED", undefined, 30_000);
    const winner = end.loserId === "rema" ? b : a;
    const loser = winner === a ? b : a;

    // The loser is out of the match (no spectating) ...
    const out = await loser.waitFor("ELIMINATED");
    expect(out).toMatchObject({ place: 3, playersTotal: 3 });
    expect(winner.all("ELIMINATED")).toHaveLength(0);
    // ... everyone hears who killed whom, by name only ...
    for (const client of [a, b, c]) {
      const kill = await client.waitFor("PLAYER_KILLED");
      expect(kill).toEqual({
        type: "PLAYER_KILLED",
        winnerName: winner.userId[0].toUpperCase() + winner.userId.slice(1),
        loserName: loser.userId[0].toUpperCase() + loser.userId.slice(1),
      });
    }
    // ... and the winner fights C straight away, with no pause and no healing.
    const second = await c.waitFor("BATTLE_STARTED", undefined, 5_000);
    await winner.waitFor("BATTLE_STARTED", (m) => m.battle.id === second.battle.id);
    expect([second.battle.player1Id, second.battle.player2Id].sort()).toEqual([winner.userId, "remc"].sort());
    const winnerFighter = second.battle.fighters.find((f) => f.id === winner.userId)!;
    const lastHit = first.battle.fighters.find((f) => f.id === winner.userId)!;
    expect(winnerFighter.startHpHalf).toBeLessThanOrEqual(lastHit.startHpHalf);
    expect(winnerFighter.startHpHalf).toBe(winner.all("ROUND_RESOLVED").at(-1)!.hpHalf[winner.userId]);
    expect(second.battle.fighters.find((f) => f.id === "remc")!.startHpHalf).toBe(
      second.battle.fighters.find((f) => f.id === "remc")!.maxHpHalf,
    );
    await c.waitFor("GAME_OVER", undefined, 60_000);
  }, 120_000);

  test("a player waiting in a building with nobody to fight is free to leave", async () => {
    const [a, b, c] = await joinTogether(["alice3", "bob3", "cara3"]);
    const away = c.building!;
    await a.travelTo(away); // fights C at once
    await a.waitFor("BATTLE_STARTED");
    // B is alone in their building: nothing holds them there.
    const mark = b.mark();
    await b.travelTo(11);
    expect(b.all("TRIP_STARTED", mark).map((m) => m.trip.playerId)).toEqual(["bob3"]);
    await waitUntil(() => b.building === 11, 5_000, "B to arrive");
  }, 60_000);
});
