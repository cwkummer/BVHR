/**
 * Region codes and match ids, which the Worker router, the lobby and the room share.
 */
import { describe, expect, test } from "bun:test";
import { CONTINENTS, isContinent, newMatchId, parseMatchId } from "shared/shard-config";
import { MATCH_CONFIG, matchConfigFromEnv } from "../match-config";

describe("isContinent", () => {
  test("accepts exactly the supported region codes", () => {
    for (const c of CONTINENTS) expect(isContinent(c)).toBe(true);
    for (const bad of ["", "NA", "an", "antarctica", "na-1"]) expect(isContinent(bad)).toBe(false);
  });
});

describe("match ids", () => {
  test("a new id is region-prefixed, parses back and is not repeated", () => {
    const ids = new Set<string>();
    for (const c of CONTINENTS) {
      const id = newMatchId(c);
      expect(id).toMatch(new RegExp(`^${c}-[0-9a-f]{12}$`));
      expect(parseMatchId(id)).toEqual({ continent: c });
      ids.add(id);
    }
    expect(ids.size).toBe(CONTINENTS.length);
    expect(new Set(Array.from({ length: 50 }, () => newMatchId("na"))).size).toBe(50);
  });

  test("rejects anything that is not a well-formed match id", () => {
    for (const bad of [
      "",
      "na",
      "na-",
      "na-overworld-1",
      "overworld-1",
      "xx-0123456789ab",
      "na-0123456789a",
      "na-0123456789abc",
      "NA-0123456789ab",
      "na-0123456789AB",
      "na-0123456789ag",
      " na-0123456789ab",
      "na-0123456789ab\n",
    ]) {
      expect(parseMatchId(bad)).toBeNull();
    }
  });
});

describe("matchConfigFromEnv", () => {
  test("defaults: 20 players, start with 2 after 15 seconds", () => {
    expect(matchConfigFromEnv({})).toEqual(MATCH_CONFIG);
    expect(MATCH_CONFIG).toMatchObject({ maxPlayers: 20, minPlayers: 2, startWaitSeconds: 15 });
  });

  test("applies valid overrides", () => {
    expect(
      matchConfigFromEnv({
        MATCH_MAX_PLAYERS: "8",
        MATCH_MIN_PLAYERS: "3",
        MATCH_START_WAIT_SECONDS: "1",
        MATCH_MAX_MINUTES: "5",
        MATCH_NO_SHOW_SECONDS: "10",
        MATCH_ABSENT_SECONDS: "20",
        MATCH_SOCKET_SILENCE_MS: "1500",
        MATCH_LIVENESS_CHECK_MS: "500",
        MATCH_FINALIZE_RETRY_MS: "600",
        MATCH_TRAVEL_STEP_MS: "200",
        MATCH_TRIP_ANNOUNCE_MS: "50",
        MATCH_ALARM_TICK_MS: "250",
        MATCH_BUILDINGS_PER_PLAYER: "2",
        MATCH_ORDERED_START: "1",
      }),
    ).toEqual({
      maxPlayers: 8,
      minPlayers: 3,
      startWaitSeconds: 1,
      maxMinutes: 5,
      noShowSeconds: 10,
      absentSeconds: 20,
      socketSilenceMs: 1500,
      livenessCheckMs: 500,
      finalizeRetryMs: 600,
      travelStepMs: 200,
      tripAnnounceMs: 50,
      alarmTickMs: 250,
      buildingsPerPlayer: 2,
      orderedStart: true,
    });
  });

  test("ignores invalid values and never lets the minimum exceed the maximum or drop below 2", () => {
    expect(matchConfigFromEnv({ MATCH_MAX_PLAYERS: "abc", MATCH_START_WAIT_SECONDS: "-1" })).toEqual(MATCH_CONFIG);
    expect(matchConfigFromEnv({ MATCH_BUILDINGS_PER_PLAYER: "0" }).buildingsPerPlayer).toBe(4);
    expect(matchConfigFromEnv({ MATCH_MIN_PLAYERS: "1" }).minPlayers).toBe(MATCH_CONFIG.minPlayers);
    expect(matchConfigFromEnv({ MATCH_MAX_PLAYERS: "4", MATCH_MIN_PLAYERS: "9" }).minPlayers).toBe(4);
    expect(matchConfigFromEnv({ MATCH_MAX_PLAYERS: "21" }).maxPlayers).toBe(MATCH_CONFIG.maxPlayers); // 20 is the most
    expect(matchConfigFromEnv({ MATCH_MAX_PLAYERS: "20" }).maxPlayers).toBe(20);
    expect(matchConfigFromEnv({ MATCH_START_WAIT_SECONDS: "0" }).startWaitSeconds).toBe(0);
    for (const bad of ["abc", "5", "100000", "1.5", ""]) {
      expect(matchConfigFromEnv({ MATCH_TRAVEL_STEP_MS: bad }).travelStepMs).toBe(5000);
    }
    expect(matchConfigFromEnv({ MATCH_TRIP_ANNOUNCE_MS: "0" }).tripAnnounceMs).toBe(0); // 0 announces at once
    for (const bad of ["abc", "-1", "60001", "1.5", ""]) {
      expect(matchConfigFromEnv({ MATCH_TRIP_ANNOUNCE_MS: bad }).tripAnnounceMs).toBe(1000);
    }
    expect(matchConfigFromEnv({ MATCH_ALARM_TICK_MS: "100" }).alarmTickMs).toBe(100); // a tick can be switched on
    expect(matchConfigFromEnv({ MATCH_ALARM_TICK_MS: "0" }).alarmTickMs).toBe(0);
    for (const bad of ["abc", "-1", "5001", "1.5", ""]) {
      expect(matchConfigFromEnv({ MATCH_ALARM_TICK_MS: bad }).alarmTickMs).toBe(0); // the default: no tick
    }
    for (const bad of ["abc", "199", "300001", "1.5", ""]) {
      expect(matchConfigFromEnv({ MATCH_SOCKET_SILENCE_MS: bad }).socketSilenceMs).toBe(15_000);
    }
    for (const bad of ["abc", "49", "60001", "1.5", ""]) {
      expect(matchConfigFromEnv({ MATCH_LIVENESS_CHECK_MS: bad }).livenessCheckMs).toBe(5_000);
      expect(matchConfigFromEnv({ MATCH_FINALIZE_RETRY_MS: bad }).finalizeRetryMs).toBe(5_000);
    }
    expect(matchConfigFromEnv({ MATCH_ORDERED_START: "0" }).orderedStart).toBe(false);
    expect(matchConfigFromEnv({ MATCH_ORDERED_START: "yes" }).orderedStart).toBe(false);
  });

  test("a real game takes 5 seconds a step, has no alarm tick and starts players in random buildings", () => {
    expect(MATCH_CONFIG).toMatchObject({
      travelStepMs: 5000,
      tripAnnounceMs: 1000,
      alarmTickMs: 0,
      orderedStart: false,
    });
  });
});
