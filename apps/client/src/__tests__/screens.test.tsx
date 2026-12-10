/**
 * Render tests for the client's screens. Components are rendered to static HTML (no DOM needed), so these
 * check what a player would read for each state: standings, countdowns, errors and the stat build choices.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LobbyStatus, MatchResults } from "shared/protocol";
import { ErrorPanel } from "../components/ErrorPanel";
import { LobbyScreen } from "../components/LobbyScreen";
import { MatchEndScreen, ordinal } from "../components/MatchEndScreen";
import { StatChoiceScreen } from "../components/StatChoiceScreen";

const noop = () => {};
const noopAsync = async () => {};

describe("ordinal", () => {
  test("handles suffixes, including the teens", () => {
    const got = [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112].map(ordinal);
    expect(got).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "101st",
      "111th",
      "112th",
    ]);
  });
});

describe("MatchEndScreen", () => {
  const results = (over: Partial<MatchResults> = {}): MatchResults => ({
    matchId: "na-abc",
    winnerId: "bob",
    endedBy: "last_standing",
    placements: [
      { playerId: "bob", username: "Bob", place: 1 },
      { playerId: "me", username: "Me", place: 2 },
    ],
    ...over,
  });
  const render = (r: MatchResults | null, eliminated: { place: number; playersTotal: number } | null = null) =>
    renderToStaticMarkup(<MatchEndScreen myId="me" results={r} eliminated={eliminated} onBack={noopAsync} />);

  test("a loser is told who won and where they placed, and sees the standings", () => {
    const html = render(results());
    expect(html).toContain("Match over");
    expect(html).toContain("Bob won. You placed 2nd.");
    expect(html).toContain("1st Bob");
    expect(html).toContain("2nd Me (you)");
  });

  test("the last one standing sees Victory", () => {
    const html = render(results({ winnerId: "me", placements: [{ playerId: "me", username: "Me", place: 1 }] }));
    expect(html).toContain("Victory!");
    expect(html).toContain("You are the last one standing.");
  });

  test("a timed-out match with several survivors shares first place", () => {
    const html = render(
      results({
        winnerId: null,
        endedBy: "time_limit",
        placements: [
          { playerId: "me", username: "Me", place: 1 },
          { playerId: "bob", username: "Bob", place: 1 },
        ],
      }),
    );
    expect(html).toContain("You survived!");
    expect(html).toContain("Time ran out. The survivors share first place.");
  });

  test("an eliminated player waiting for the match to end sees their place", () => {
    expect(render(null, { place: 5, playersTotal: 12 })).toContain(
      "You placed 5th of 12. The match goes on without you.",
    );
    expect(render(null)).toContain("The match goes on without you.");
  });

  test("offers a way back to the lobby", () => {
    expect(render(null)).toContain("Back to lobby");
  });
});

describe("LobbyScreen", () => {
  const lobby = (over: Partial<LobbyStatus> = {}): LobbyStatus => ({
    queued: 1,
    minPlayers: 2,
    maxPlayers: 20,
    startsAt: null,
    serverNow: 1_000_000,
    ...over,
  });
  const render = (l: LobbyStatus, build: { attack: number; defense: number; stamina: number } | null = null) =>
    renderToStaticMarkup(
      <LobbyScreen
        lobby={l}
        receivedAt={Date.now()}
        onSignOut={noop}
        build={build}
        onChangeBuild={noop}
        onLeave={noopAsync}
      />,
    );

  test("says how many more players are needed, with correct plurals", () => {
    expect(render(lobby())).toContain("Waiting for 1 more player to start");
    expect(render(lobby({ queued: 0 }))).toContain("Waiting for 2 more players to start");
  });

  test("shows the countdown once a start time is set", () => {
    expect(render(lobby({ queued: 2, startsAt: 1_015_000 }))).toContain("Game starts in 15s");
  });

  test("shows the queue size and the player's build", () => {
    const html = render(lobby({ queued: 7 }), { attack: 5, defense: 4, stamina: 3 });
    expect(html).toContain("7");
    expect(html).toContain("/ 20");
    expect(html).toContain("ATK 5");
    expect(html).toContain("DEF 4");
    expect(html).toContain("STA 3");
  });

  test("omits the build line when it is unknown", () => {
    expect(render(lobby())).not.toContain("Your build");
  });
});

describe("ErrorPanel", () => {
  test("always offers a reload; retry and details only when given", () => {
    const bare = renderToStaticMarkup(<ErrorPanel title="Oops" message="It broke" />);
    expect(bare).toContain("Oops");
    expect(bare).toContain("It broke");
    expect(bare).toContain("Reload page");
    expect(bare).not.toContain("Try again");
    expect(bare).not.toContain("Technical details");

    const full = renderToStaticMarkup(
      <ErrorPanel title="Oops" message="It broke" detail="stack here" onRetry={noop} />,
    );
    expect(full).toContain("Try again");
    expect(full).toContain("stack here");
  });
});

describe("StatChoiceScreen", () => {
  test("lists every build with its hit points", () => {
    const html = renderToStaticMarkup(<StatChoiceScreen onChoose={noopAsync} onSignOut={noop} />);
    // 5/4/3 in any order (6 builds) plus 4/4/4.
    expect((html.match(/<button/g) ?? []).length).toBeGreaterThanOrEqual(7);
    expect(html).toContain("ATK");
  });

  test("shows a cancel button only when changing a build", () => {
    const fresh = renderToStaticMarkup(<StatChoiceScreen onChoose={noopAsync} onSignOut={noop} />);
    const change = renderToStaticMarkup(
      <StatChoiceScreen
        onChoose={noopAsync}
        onSignOut={noop}
        onCancel={noop}
        current={{ attack: 4, defense: 4, stamina: 4 }}
      />,
    );
    expect(fresh).not.toMatch(/Cancel|Back to lobby/);
    expect(change).toMatch(/Cancel|Back|lobby/i);
  });
});
