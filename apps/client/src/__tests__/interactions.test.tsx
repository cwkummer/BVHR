/**
 * Interaction tests for the screens' buttons and effects, run in happy-dom with React's `act`: choosing a
 * build and a name, leaving the queue, going back to the lobby, and dismissing a duel result. Failures from the parent's
 * callbacks must show as a readable message and leave the buttons usable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { buildingMapFor } from "shared/building-map";
import type { BattleState, SelfState, Trip } from "shared/protocol";
import { BattleModal } from "../components/BattleModal";
import { BattleResultModal } from "../components/BattleResultModal";
import { BuildingMap } from "../components/BuildingMap";
import { ErrorPanel } from "../components/ErrorPanel";
import { JoinErrorScreen } from "../components/JoinErrorScreen";
import { LobbyScreen } from "../components/LobbyScreen";
import { MatchEndScreen } from "../components/MatchEndScreen";
import { NameEditor } from "../components/NameEditor";
import { PlaceLine } from "../components/PlaceLine";
import { SignOutConfirm } from "../components/SignOutConfirm";
import { StatChoiceScreen } from "../components/StatChoiceScreen";
import { useLobbyPoll } from "../hooks/useLobbyPoll";

const GLOBALS = [
  "window",
  "document",
  "KeyboardEvent",
  "IS_REACT_ACT_ENVIRONMENT",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];
// Animation frames are queued here and run by hand.
let frames: (() => void)[] = [];
const saved: Record<string, unknown> = {};
beforeAll(() => {
  const win = new Window({ url: "https://game.test/" });
  for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    KeyboardEvent: win.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
    cancelAnimationFrame: () => {},
  });
});
afterAll(() => {
  for (const k of GLOBALS) {
    if (saved[k] === undefined) delete (globalThis as Record<string, unknown>)[k];
    else (globalThis as Record<string, unknown>)[k] = saved[k];
  }
});

let roots: Root[] = [];
afterEach(async () => {
  for (const r of roots) await act(async () => r.unmount());
  roots = [];
  frames = [];
  document.body.innerHTML = "";
});

async function mount(el: ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(el));
  return host;
}
const button = (host: HTMLElement, text: string) => {
  const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.includes(text));
  if (!b) throw new Error(`no button "${text}"`);
  return b as HTMLButtonElement;
};
const click = (el: HTMLElement) => act(async () => el.click());
const alertText = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent ?? null;
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("BattleResultModal", () => {
  const result = {
    outcome: "defeat" as const,
    loserId: "bob",
    fledIds: [],
    participantIds: ["me", "bob"] as [string, string],
    opponentName: "Bob" as string | null,
    log: "Bob falls",
  };

  test("shows the outcome from the viewer's side with the opponent's name and log", async () => {
    const host = await mount(<BattleResultModal myId="me" result={result} onClose={() => {}} />);
    expect(host.textContent).toContain("Victory!");
    expect(host.textContent).toContain("You beat Bob.");
    expect(host.textContent).toContain("> Bob falls");
  });

  test("falls back to a generic name when the opponent's name is not known", async () => {
    const host = await mount(
      <BattleResultModal myId="me" result={{ ...result, opponentName: null }} onClose={() => {}} />,
    );
    expect(host.textContent).toContain("You beat your opponent.");
  });

  test("Continue and Escape both dismiss it, and focus starts on the button", async () => {
    let closed = 0;
    const host = await mount(<BattleResultModal myId="me" result={result} onClose={() => closed++} />);
    expect(document.activeElement).toBe(button(host, "Continue"));
    await click(button(host, "Continue"));
    expect(closed).toBe(1);
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(closed).toBe(2);
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" })));
    expect(closed).toBe(2);
  });
});

/** Types into a React-controlled input the way a browser would, so React sees the change. */
const typeInto = (input: HTMLInputElement, text: string) =>
  act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setValue?.call(input, text);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
const nameInput = (host: HTMLElement) => host.querySelector("#player-name") as HTMLInputElement;
const pressKey = (el: HTMLElement, key: string) =>
  act(async () => void el.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));

describe("NameEditor", () => {
  test("shows the name with a way to change it, and no field until asked", async () => {
    const host = await mount(<NameEditor username="Alice" onRename={async () => {}} />);
    expect(host.textContent).toContain("Playing as Alice");
    expect(nameInput(host)).toBeNull();
    await click(button(host, "Change name"));
    expect(nameInput(host).value).toBe("Alice");
    expect(button(host, "Save name").disabled).toBe(true); // nothing to save yet
  });

  test("saves the typed name, tidied, and closes", async () => {
    const saved: string[] = [];
    const host = await mount(<NameEditor username="Alice" onRename={async (n) => void saved.push(n)} />);
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "  Sir   Lancelot ");
    expect(button(host, "Save name").disabled).toBe(false);
    await click(button(host, "Save name"));
    expect(saved).toEqual(["Sir Lancelot"]);
    expect(nameInput(host)).toBeNull();
  });

  test("explains a name that breaks the rules as it is typed, and will not save it", async () => {
    const saved: string[] = [];
    const host = await mount(<NameEditor username="Alice" onRename={async (n) => void saved.push(n)} />);
    await click(button(host, "Change name"));
    expect(alertText(host)).toBeNull(); // nothing is wrong with the name as it stands
    await typeInto(nameInput(host), "Hero 🎉");
    expect(alertText(host)).toMatch(/letters, numbers/);
    expect(nameInput(host).getAttribute("aria-invalid")).toBe("true");
    expect(button(host, "Save name").disabled).toBe(true);
    await typeInto(nameInput(host), "ab");
    expect(alertText(host)).toMatch(/at least 3/);
    await typeInto(nameInput(host), "Bob");
    expect(alertText(host)).toBeNull();
    expect(nameInput(host).getAttribute("aria-invalid")).toBe("false");
    expect(saved).toEqual([]);
  });

  test("shows the server's refusal, keeps what was typed, and allows another try", async () => {
    let calls = 0;
    const host = await mount(
      <NameEditor
        username="Alice"
        onRename={async () => {
          if (++calls === 1) throw new Error("That name is already taken.");
        }}
      />,
    );
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "Bob");
    await click(button(host, "Save name"));
    expect(alertText(host)).toBe("That name is already taken.");
    expect(nameInput(host).value).toBe("Bob");
    await typeInto(nameInput(host), "Bobby"); // typing again clears the old message
    expect(alertText(host)).toBeNull();
    await click(button(host, "Save name"));
    expect(calls).toBe(2);
    expect(nameInput(host)).toBeNull();
  });

  test("a failure that is not an Error still gives a readable message", async () => {
    const host = await mount(
      <NameEditor
        username="Alice"
        onRename={async () => {
          throw "boom";
        }}
      />,
    );
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "Bob");
    await click(button(host, "Save name"));
    expect(alertText(host)).toBe("Could not change your name");
  });

  test("the button says it is saving, and a second click does nothing while it is", async () => {
    const pending = deferred();
    let calls = 0;
    const host = await mount(
      <NameEditor
        username="Alice"
        onRename={() => {
          calls++;
          return pending.promise;
        }}
      />,
    );
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "Bob");
    await click(button(host, "Save name"));
    expect(button(host, "Saving...").disabled).toBe(true);
    await pressKey(nameInput(host), "Enter"); // Enter while saving is ignored too
    expect(calls).toBe(1);
    await act(async () => pending.resolve());
    expect(nameInput(host)).toBeNull();
  });

  test("Enter saves, Escape cancels without reaching other handlers, and Cancel goes back to the current name", async () => {
    const saved: string[] = [];
    let reachedWindow = 0;
    window.addEventListener("keydown", () => void reachedWindow++);
    const host = await mount(<NameEditor username="Alice" onRename={async (n) => void saved.push(n)} />);
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "Bob");
    await pressKey(nameInput(host), "a"); // other keys do nothing special
    expect(saved).toEqual([]);
    await pressKey(nameInput(host), "Escape");
    expect(nameInput(host)).toBeNull();
    expect(host.textContent).toContain("Playing as Alice");
    expect(reachedWindow).toBe(1); // the "a", not the Escape

    await click(button(host, "Change name"));
    expect(nameInput(host).value).toBe("Alice"); // the abandoned draft is gone
    await typeInto(nameInput(host), "Carol");
    await click(button(host, "Cancel"));
    expect(nameInput(host)).toBeNull();

    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "Dave");
    await pressKey(nameInput(host), "Enter");
    expect(saved).toEqual(["Dave"]);
  });

  test("saving the name it already has does nothing", async () => {
    const saved: string[] = [];
    const host = await mount(<NameEditor username="Alice" onRename={async (n) => void saved.push(n)} />);
    await click(button(host, "Change name"));
    await typeInto(nameInput(host), "  Alice ");
    expect(button(host, "Save name").disabled).toBe(true);
    await pressKey(nameInput(host), "Enter");
    expect(saved).toEqual([]);
  });
});

describe("StatChoiceScreen name", () => {
  test("offers the name editor when given a name and a way to save it, and not otherwise", async () => {
    const withName = await mount(
      <StatChoiceScreen onChoose={async () => {}} onSignOut={() => {}} username="Alice" onRename={async () => {}} />,
    );
    expect(withName.textContent).toContain("Playing as Alice");
    document.body.innerHTML = "";
    const without = await mount(<StatChoiceScreen onChoose={async () => {}} onSignOut={() => {}} />);
    expect(without.textContent).not.toContain("Playing as");
  });
});
describe("StatChoiceScreen", () => {
  test("4/4/4 is preselected so Join works right away", async () => {
    const chosen: unknown[] = [];
    const host = await mount(<StatChoiceScreen onChoose={async (b) => void chosen.push(b)} onSignOut={() => {}} />);
    const checked = [...host.querySelectorAll('[role="radio"][aria-checked="true"]')];
    expect(checked).toHaveLength(1);
    expect(checked[0].textContent).toContain("ATK 4 · DEF 4 · STA 4");
    expect(button(host, "Join lobby").disabled).toBe(false);
    await click(button(host, "Join lobby"));
    expect(chosen).toEqual([{ attack: 4, defense: 4, stamina: 4 }]);
  });

  test("picking another build sends that build instead", async () => {
    const chosen: unknown[] = [];
    const host = await mount(<StatChoiceScreen onChoose={async (b) => void chosen.push(b)} onSignOut={() => {}} />);
    const radios = [...host.querySelectorAll('[role="radio"]')] as HTMLElement[];
    const other = radios.find((r) => !r.textContent?.includes("ATK 4 · DEF 4 · STA 4")) as HTMLElement;
    await click(other);
    expect(other.getAttribute("aria-checked")).toBe("true");
    await click(button(host, "Join lobby"));
    const b = chosen[0] as { attack: number; defense: number; stamina: number };
    expect(b).not.toEqual({ attack: 4, defense: 4, stamina: 4 });
    expect(b.attack + b.defense + b.stamina).toBe(12);
  });

  test("shows the server's message when joining fails and allows another try", async () => {
    let calls = 0;
    const host = await mount(
      <StatChoiceScreen
        onChoose={async () => {
          calls++;
          throw new Error("Lobby is full");
        }}
        onSignOut={() => {}}
      />,
    );
    await click([...host.querySelectorAll('[role="radio"]')][0] as HTMLElement);
    await click(button(host, "Join lobby"));
    expect(alertText(host)).toBe("Lobby is full");
    expect(button(host, "Join lobby").disabled).toBe(false);
    await click(button(host, "Join lobby"));
    expect(calls).toBe(2);
  });

  test("while sending, the button is busy and a second click is ignored", async () => {
    const d = deferred();
    let calls = 0;
    const host = await mount(<StatChoiceScreen onChoose={() => (calls++, d.promise)} onSignOut={() => {}} />);
    await click([...host.querySelectorAll('[role="radio"]')][0] as HTMLElement);
    await click(button(host, "Join lobby"));
    expect(button(host, "Joining...").disabled).toBe(true);
    await click(button(host, "Joining..."));
    expect(calls).toBe(1);
    await act(async () => d.resolve());
  });

  test("changing a build preselects the current one and offers Back to lobby", async () => {
    let back = 0;
    const host = await mount(
      <StatChoiceScreen
        onChoose={async () => {}}
        onSignOut={() => {}}
        onCancel={() => back++}
        current={{ attack: 4, defense: 4, stamina: 4 }}
      />,
    );
    const checked = [...host.querySelectorAll('[role="radio"][aria-checked="true"]')];
    expect(checked).toHaveLength(1);
    expect(checked[0].textContent).toContain("ATK 4 · DEF 4 · STA 4");
    expect(button(host, "Save build").disabled).toBe(false);
    await click(button(host, "Back to lobby"));
    expect(back).toBe(1);
  });

  test("Sign out is offered when joining fresh", async () => {
    let out = 0;
    const host = await mount(<StatChoiceScreen onChoose={async () => {}} onSignOut={() => out++} />);
    await click(button(host, "Sign out"));
    expect(out).toBe(1);
  });
});

describe("LobbyScreen", () => {
  const lobby = { queued: 2, minPlayers: 2, maxPlayers: 20, startsAt: null, serverNow: 0 };
  const props = { lobby, receivedAt: Date.now(), build: null, onSignOut: () => {}, onChangeBuild: () => {} };

  test("Leave queue calls back; a failure shows its message and re-enables the buttons", async () => {
    let calls = 0;
    const host = await mount(
      <LobbyScreen
        {...props}
        onLeave={async () => {
          calls++;
          throw new Error("Could not reach the server");
        }}
      />,
    );
    await click(button(host, "Leave queue"));
    expect(calls).toBe(1);
    expect(alertText(host)).toBe("Could not reach the server");
    expect(button(host, "Leave queue").disabled).toBe(false);
  });

  test("while leaving, the buttons are disabled and repeat clicks are ignored", async () => {
    const d = deferred();
    let calls = 0;
    const host = await mount(<LobbyScreen {...props} onLeave={() => (calls++, d.promise)} />);
    await click(button(host, "Leave queue"));
    expect(button(host, "Leaving...").disabled).toBe(true);
    expect(button(host, "Change build").disabled).toBe(true);
    await click(button(host, "Leaving..."));
    expect(calls).toBe(1);
    await act(async () => d.resolve());
  });

  test("Change build and Sign out call back", async () => {
    let change = 0;
    let out = 0;
    const host = await mount(
      <LobbyScreen {...props} onChangeBuild={() => change++} onSignOut={() => out++} onLeave={async () => {}} />,
    );
    await click(button(host, "Change build"));
    await click(button(host, "Sign out"));
    expect([change, out]).toEqual([1, 1]);
  });

  test("the countdown ticks down while the screen is open", async () => {
    const realNow = Date.now;
    let t = 1_000_000;
    Date.now = () => t;
    try {
      const host = await mount(
        <LobbyScreen
          {...props}
          lobby={{ ...lobby, startsAt: 1_010_000, serverNow: 1_000_000 }}
          receivedAt={t}
          onLeave={async () => {}}
        />,
      );
      expect(host.textContent).toContain("Game starts in 10s");
      t += 4_000;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300));
      });
      expect(host.textContent).toContain("Game starts in 6s");
    } finally {
      Date.now = realNow;
    }
  });
});

describe("MatchEndScreen", () => {
  test("Back to lobby calls back, shows a busy label, and a failure shows its message", async () => {
    const d = deferred();
    let calls = 0;
    const host = await mount(
      <MatchEndScreen myId="me" results={null} eliminated={null} onBack={() => (calls++, d.promise)} />,
    );
    await click(button(host, "Back to lobby"));
    expect(button(host, "Leaving...").disabled).toBe(true);
    await act(async () => d.reject(new Error("Match is gone")));
    expect(alertText(host)).toBe("Match is gone");
    expect(button(host, "Back to lobby").disabled).toBe(false);
    expect(calls).toBe(1);
  });

  test("a non-Error rejection uses the default message", async () => {
    const host = await mount(
      <MatchEndScreen myId="me" results={null} eliminated={null} onBack={() => Promise.reject("boom")} />,
    );
    await click(button(host, "Back to lobby"));
    expect(alertText(host)).toBe("Could not leave the match");
  });
});

describe("BattleModal countdown", () => {
  const realNow = Date.now;
  afterEach(() => {
    Date.now = realNow;
  });

  const fighters = [
    {
      id: "me",
      username: "Me",
      attack: 5,
      defense: 4,
      stamina: 3,
      weaponBonus: 0,
      armorBonus: 0,
      maxHpHalf: 20,
      startHpHalf: 20,
      drHalf: 0,
    },
    {
      id: "bob",
      username: "Bob",
      attack: 5,
      defense: 4,
      stamina: 3,
      weaponBonus: 0,
      armorBonus: 0,
      maxHpHalf: 20,
      startHpHalf: 20,
      drHalf: 0,
    },
  ];
  const battle = (t0: number, over: Partial<BattleState> = {}): BattleState => ({
    id: "b1",
    buildingId: 3,
    player1Id: "me",
    player2Id: "bob",
    fighters: fighters as never,
    rounds: [],
    round: 1,
    roundStartedAt: t0,
    roundEndsAt: t0 + 2750,
    roundMs: 2750,
    status: "ACTIVE",
    myAction: null,
    ...over,
  });

  test("the bar drains frame by frame and the buttons lock when it reaches zero", async () => {
    let t = 1_000_000;
    Date.now = () => t;
    {
      const host = await mount(
        <BattleModal myId="me" where="D1" battle={battle(t)} clockOffsetMs={0} latencyMs={0} onAction={() => {}} />,
      );
      const bar = () => Number(host.querySelector('[data-testid="round-timer"]')!.getAttribute("aria-valuenow"));
      expect(bar()).toBe(100);
      expect(button(host, "Attack").disabled).toBe(false);

      t += 1375; // half the round
      await act(async () => frames.splice(0).forEach((f) => f()));
      expect(bar()).toBe(50);

      t += 2000; // past the end
      await act(async () => frames.splice(0).forEach((f) => f()));
      expect(bar()).toBe(0);
      expect(button(host, "Attack").disabled).toBe(true);
      expect(host.textContent).toContain("Locked in: you will attack this round.");
    }
  });

  test("the log scrolls to the newest round when one is added", async () => {
    const t = Date.now();
    const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
    const savedScroll = proto.scrollIntoView;
    let scrolls = 0;
    proto.scrollIntoView = () => void scrolls++;
    try {
      const round = { round: 1, firstAttackerId: "me", actions: {}, attacks: [], fledIds: [] };
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      const el = (b: BattleState) => (
        <BattleModal myId="me" where="D1" battle={b} clockOffsetMs={0} latencyMs={0} onAction={() => {}} />
      );
      await act(async () => root.render(el(battle(t))));
      const first = scrolls;
      await act(async () => root.render(el(battle(t, { rounds: [round], round: 2 }))));
      expect(scrolls).toBe(first + 1);
    } finally {
      proto.scrollIntoView = savedScroll;
    }
  });
});

describe("BattleModal buttons", () => {
  test("Attack and Flee report the player's choice", async () => {
    const t = Date.now();
    const f = (id: string) => ({
      id,
      username: id,
      attack: 5,
      defense: 4,
      stamina: 3,
      weaponBonus: 0,
      armorBonus: 0,
      maxHpHalf: 20,
      startHpHalf: 20,
      drHalf: 0,
    });
    const battle = {
      id: "b1",
      buildingId: 3,
      player1Id: "me",
      player2Id: "bob",
      fighters: [f("me"), f("bob")],
      rounds: [],
      round: 1,
      roundStartedAt: t,
      roundEndsAt: t + 2750,
      roundMs: 2750,
      status: "ACTIVE",
      myAction: null,
    } as unknown as BattleState;
    const chosen: string[] = [];
    const host = await mount(
      <BattleModal
        myId="me"
        where="D1"
        battle={battle}
        clockOffsetMs={0}
        latencyMs={0}
        onAction={(a) => chosen.push(a)}
      />,
    );
    await click(button(host, "Flee"));
    await click(button(host, "Attack"));
    expect(chosen).toEqual(["FLEE", "ATTACK"]);
  });
});

describe("ErrorPanel buttons", () => {
  test("Try again calls back and Reload page reloads the page", async () => {
    let retried = 0;
    let reloaded = 0;
    const loc = window.location as unknown as { reload: () => void };
    const saved = loc.reload;
    loc.reload = () => void reloaded++;
    try {
      const host = await mount(<ErrorPanel title="Oops" message="Broke" onRetry={() => retried++} />);
      await click(button(host, "Try again"));
      await click(button(host, "Reload page"));
      expect([retried, reloaded]).toEqual([1, 1]);
    } finally {
      loc.reload = saved;
    }
  });
});

describe("JoinErrorScreen", () => {
  test("with a session it offers Try again and Sign out", async () => {
    let retried = 0;
    let left = 0;
    const host = await mount(
      <JoinErrorScreen message="Failed to join" signedIn onRetry={() => retried++} onLeave={() => left++} />,
    );
    expect(host.textContent).toContain("Something went wrong");
    expect(alertText(host)).toContain("Failed to join");
    expect(host.textContent).not.toMatch(/Matchmaking|World Join|Google Sign-In/);
    await click(button(host, "Try again"));
    await click(button(host, "Sign out"));
    expect([retried, left]).toEqual([1, 1]);
  });

  test("without a session there is nothing to retry, only a way back to sign-in", async () => {
    let left = 0;
    const host = await mount(
      <JoinErrorScreen message="Session expired." signedIn={false} onRetry={() => {}} onLeave={() => left++} />,
    );
    expect(host.textContent).not.toContain("Try again");
    expect(host.textContent).not.toContain("Sign out");
    await click(button(host, "Back to sign-in"));
    expect(left).toBe(1);
  });
});

describe("SignOutConfirm", () => {
  test("warns about the forfeit, focuses Stay, and Sign out confirms", async () => {
    let confirmed = 0;
    let cancelled = 0;
    const host = await mount(<SignOutConfirm onConfirm={() => confirmed++} onCancel={() => cancelled++} />);
    expect(host.textContent).toContain("forfeit your match");
    expect(document.activeElement).toBe(button(host, "Stay"));
    await click(button(host, "Sign out"));
    expect([confirmed, cancelled]).toEqual([1, 0]);
  });

  test("Stay and Escape both keep the player in the match, and other keys do nothing", async () => {
    let confirmed = 0;
    let cancelled = 0;
    const host = await mount(<SignOutConfirm onConfirm={() => confirmed++} onCancel={() => cancelled++} />);
    await click(button(host, "Stay"));
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" })));
    expect([confirmed, cancelled]).toEqual([0, 2]);
  });
});

describe("the build screen's notice and the lobby's warning", () => {
  test("a notice is shown above the builds when given, and not otherwise", async () => {
    const host = await mount(
      <StatChoiceScreen onChoose={async () => {}} onSignOut={() => {}} notice="You were removed from the queue." />,
    );
    expect(host.querySelector('[role="status"]')?.textContent).toBe("You were removed from the queue.");
    document.body.innerHTML = "";
    const plain = await mount(<StatChoiceScreen onChoose={async () => {}} onSignOut={() => {}} />);
    expect(plain.querySelector('[role="status"]')).toBeNull();
  });

  test("the lobby tells players to keep the tab open and visible", async () => {
    const lobby = { queued: 1, minPlayers: 2, maxPlayers: 8, startsAt: null, serverNow: Date.now() };
    const host = await mount(
      <LobbyScreen
        lobby={lobby}
        receivedAt={Date.now()}
        onSignOut={() => {}}
        build={null}
        onChangeBuild={() => {}}
        onLeave={async () => {}}
      />,
    );
    expect(host.textContent).toContain("Keep this tab open and visible");
  });
});

describe("useLobbyPoll", () => {
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  function Harness(props: { enabled: boolean; resetKey: number; poll: () => void }) {
    useLobbyPoll(props.enabled, props.resetKey, 40, props.poll);
    return null;
  }
  const render = async (props: { enabled: boolean; resetKey: number; poll: () => void }) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(<Harness {...props} />));
    return (next: Partial<{ enabled: boolean; resetKey: number }>) =>
      act(async () => root.render(<Harness {...props} {...next} />));
  };

  test("polls once after the interval, again after each reset, and never while disabled", async () => {
    let polls = 0;
    const poll = () => void polls++;
    const rerender = await render({ enabled: true, resetKey: 0, poll });
    await wait(15);
    expect(polls).toBe(0);
    await wait(60);
    expect(polls).toBe(1);
    await wait(60);
    expect(polls).toBe(1); // one poll per reset: the parent resets when the answer arrives
    await rerender({ resetKey: 1 });
    await wait(80);
    expect(polls).toBe(2);
    await rerender({ enabled: false, resetKey: 2 });
    await wait(80);
    expect(polls).toBe(2);
  });

  test("a tab that becomes visible is polled at once, without a second poll from the timer", async () => {
    let polls = 0;
    await render({ enabled: true, resetKey: 0, poll: () => void polls++ });
    await act(async () => setVisibility("hidden"));
    expect(polls).toBe(0);
    await act(async () => setVisibility("visible"));
    expect(polls).toBe(1);
    await wait(80);
    expect(polls).toBe(1);
  });

  test("nothing listens for visibility while disabled or after unmounting", async () => {
    let polls = 0;
    const rerender = await render({ enabled: false, resetKey: 0, poll: () => void polls++ });
    await act(async () => setVisibility("visible"));
    expect(polls).toBe(0);
    await rerender({ enabled: true });
    for (const r of roots) await act(async () => r.unmount());
    roots = [];
    await act(async () => setVisibility("visible"));
    expect(polls).toBe(0);
  });
});

describe("BuildingMap", () => {
  const map = buildingMapFor(2); // 8 buildings: A1 A2 A3 / B1 B2 B3 / C1 C2
  const noTrips: Trip[] = [];
  const props = {
    map,
    selfId: "me",
    here: 4 as number | null,
    ownTrip: null as Trip | null,
    trips: noTrips,
    clockOffsetMs: 0,
    canTravel: true,
    onTravel: (_to: number) => {},
  };
  const trip = (playerId: string, over: Partial<Trip> = {}): Trip => ({
    playerId,
    username: playerId.toUpperCase(),
    from: 0,
    to: 2,
    departedAt: Date.now() - 1_000_000,
    arrivesAt: Date.now() + 1_000_000,
    ...over,
  });
  const cells = (host: HTMLElement) => [
    ...host.querySelectorAll("button[aria-label^='Travel'], button[aria-label^='Building']"),
  ];

  test("draws a button for every building, marks the player's own and says how long each trip takes", async () => {
    const host = await mount(<BuildingMap {...props} />);
    expect(cells(host)).toHaveLength(8);
    expect(host.querySelector("button[aria-label='Building B2, you are here']")).not.toBeNull();
    expect(host.querySelector("button[aria-label='Travel to building B3, 5 seconds']")).not.toBeNull(); // next door
    expect(host.querySelector("button[aria-label='Travel to building B1, 5 seconds']")).not.toBeNull();
    expect(host.querySelector("button[aria-label='Travel to building C1, 5 seconds']")).not.toBeNull(); // diagonal
    expect(host.querySelector("button[aria-label='Travel to building A1, 5 seconds']")).not.toBeNull();
    expect((host.querySelector("button[aria-label='Building B2, you are here']") as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("a trip across the map takes five seconds for every building passed", async () => {
    const big = buildingMapFor(20); // 9 × 9
    const host = await mount(<BuildingMap {...props} map={big} here={0} />);
    expect(host.querySelector("button[aria-label='Travel to building A3, 10 seconds']")).not.toBeNull();
    expect(host.querySelector("button[aria-label='Travel to building I8, 40 seconds']")).not.toBeNull();
  });

  test("clicking a building asks to travel there", async () => {
    const asked: number[] = [];
    const host = await mount(<BuildingMap {...props} onTravel={(to) => asked.push(to)} />);
    await click(host.querySelector("button[aria-label='Travel to building C2, 5 seconds']") as HTMLElement);
    expect(asked).toEqual([7]);
  });

  test("nothing can be clicked when travel is not possible (in a duel, on a trip or disconnected)", async () => {
    const asked: number[] = [];
    const host = await mount(<BuildingMap {...props} canTravel={false} onTravel={(to) => asked.push(to)} />);
    for (const b of cells(host)) expect((b as HTMLButtonElement).disabled).toBe(true);
    await click(host.querySelector("button[aria-label='Travel to building C2, 5 seconds']") as HTMLElement);
    expect(asked).toEqual([]);
    expect((host.querySelector("#travel-to") as HTMLSelectElement).disabled).toBe(true);
  });

  test("the list offers every other building and Go sends the chosen one", async () => {
    const asked: number[] = [];
    const host = await mount(<BuildingMap {...props} onTravel={(to) => asked.push(to)} />);
    const select = host.querySelector("#travel-to") as HTMLSelectElement;
    const options = [...select.options].map((o) => o.textContent);
    expect(options).toHaveLength(8); // the prompt and the seven other buildings
    expect(options).not.toContain("B2 · 0 s");
    expect(button(host, "Go").disabled).toBe(true);
    await act(async () => {
      select.value = "6";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(button(host, "Go").disabled).toBe(false);
    await act(
      async () =>
        void host.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(asked).toEqual([6]);
  });

  test("while travelling the list shows buildings by name only and the destination is marked", async () => {
    const own = trip("me", { to: 5 });
    const host = await mount(<BuildingMap {...props} here={null} ownTrip={own} canTravel={false} trips={[own]} />);
    expect(host.querySelector("button[aria-label='Building B3']")).not.toBeNull();
    expect(host.querySelector("button[aria-label='Building B2, you are here']")).toBeNull();
    expect([...(host.querySelector("#travel-to") as HTMLSelectElement).options].map((o) => o.textContent)).toContain(
      "A1",
    );
  });

  test("travellers are drawn between their buildings, by name, and nobody else is shown", async () => {
    const host = await mount(<BuildingMap {...props} trips={[trip("bob"), trip("me", { from: 3, to: 5 })]} />);
    const bob = host.querySelector("[data-testid='traveller-bob']") as HTMLElement;
    expect(bob.textContent).toBe("BOB");
    // Halfway from the first column to the third is the middle of the grid: (1 + 0.5) / 3 across, 0.5 / 3 down.
    expect(Number.parseFloat(bob.style.left)).toBeCloseTo(50, 0);
    expect(Number.parseFloat(bob.style.top)).toBeCloseTo((0.5 / 3) * 100, 0);
    expect(host.querySelectorAll("[data-testid^='traveller-']")).toHaveLength(2);
    // The player's own dot has its own colour.
    expect(host.querySelector("[data-testid='traveller-me'] span")?.className).toContain("bg-sky-400");
    expect(bob.querySelector("span")?.className).toContain("bg-rose-500");
  });

  test("a trip that has finished is no longer drawn", async () => {
    const host = await mount(<BuildingMap {...props} trips={[trip("bob", { departedAt: 1, arrivesAt: 2 })]} />);
    expect(host.querySelector("[data-testid='traveller-bob']")).toBeNull();
  });

  test("travellers move along with the animation frames", async () => {
    const t = trip("bob", { departedAt: Date.now() - 5_000, arrivesAt: Date.now() + 5_000 });
    const host = await mount(<BuildingMap {...props} trips={[t]} />);
    const before = Number.parseFloat((host.querySelector("[data-testid='traveller-bob']") as HTMLElement).style.left);
    const realNow = Date.now;
    Date.now = () => realNow() + 4_000;
    try {
      await act(async () => frames.splice(0).forEach((f) => f()));
    } finally {
      Date.now = realNow;
    }
    const after = Number.parseFloat((host.querySelector("[data-testid='traveller-bob']") as HTMLElement).style.left);
    expect(after).toBeGreaterThan(before + 10);
  });

  test("the server's clock, not the browser's, decides where a traveller is", async () => {
    const t = trip("bob", { departedAt: Date.now() - 1_000_000, arrivesAt: Date.now() + 1_000_000 });
    const host = await mount(<BuildingMap {...props} trips={[t]} clockOffsetMs={900_000} />);
    // The server is 900 s ahead: the trip is 95% done.
    expect(
      Number.parseFloat((host.querySelector("[data-testid='traveller-bob']") as HTMLElement).style.left),
    ).toBeGreaterThan(75);
  });

  test("a full 20-player map (80 buildings) shows every name", async () => {
    const host = await mount(<BuildingMap {...props} map={buildingMapFor(20)} here={10} />);
    expect(cells(host)).toHaveLength(80);
    expect(cells(host).every((b) => b.textContent !== "")).toBe(true);
  });

  test("on a map too large for names the buildings carry none except the player's own", async () => {
    const big = buildingMapFor(30);
    const host = await mount(<BuildingMap {...props} map={big} here={10} />);
    const printed = cells(host).filter((b) => b.textContent !== "");
    expect(printed.map((b) => b.textContent)).toEqual(["A11"]);
  });

  test("on a small map every building shows its name", async () => {
    const host = await mount(<BuildingMap {...props} />);
    expect(cells(host).map((b) => b.textContent)).toEqual(["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2"]);
  });
});

describe("PlaceLine", () => {
  const map = buildingMapFor(2);
  const me = (over: Partial<SelfState> = {}): SelfState => ({
    username: "Me",
    buildingId: 4,
    trip: null,
    hpHalf: 30,
    maxHpHalf: 38,
    ...over,
  });

  test("names the building the player is in", async () => {
    const host = await mount(<PlaceLine self={me()} map={map} clockOffsetMs={0} />);
    expect(host.textContent).toBe("You are in building B2");
  });

  test("shows the destination and the seconds left while travelling", async () => {
    const trip: Trip = { playerId: "me", username: "Me", from: 4, to: 7, departedAt: 0, arrivesAt: Date.now() + 8_200 };
    const host = await mount(<PlaceLine self={me({ buildingId: null, trip })} map={map} clockOffsetMs={0} />);
    expect(host.textContent).toBe("On the road to C2 · arrives in 9 s");
  });

  test("counts the seconds down while the trip goes on", async () => {
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const trip: Trip = { playerId: "me", username: "Me", from: 4, to: 7, departedAt: 0, arrivesAt: fakeNow + 9_000 };
      const host = await mount(<PlaceLine self={me({ buildingId: null, trip })} map={map} clockOffsetMs={0} />);
      expect(host.textContent).toBe("On the road to C2 · arrives in 9 s");
      fakeNow += 4_000;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600)); // at least two ticks of the 250 ms timer
      });
      expect(host.textContent).toBe("On the road to C2 · arrives in 5 s");
    } finally {
      Date.now = realNow;
    }
  });

  test("says it is still finding the building before the first sync", async () => {
    const host = await mount(<PlaceLine self={null} map={null} clockOffsetMs={0} />);
    expect(host.textContent).toBe("Finding your building…");
  });
});
