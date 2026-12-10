/**
 * Tests for `GameSceneController` with PixiJS replaced by light fakes (no GPU or canvas) in a small DOM:
 * keyboard input to movement vectors, per-frame movement and interpolation, and clean-up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

// ---- Fake PixiJS ----------------------------------------------------------------------------------------------
class FakeContainer {
  children: FakeContainer[] = [];
  x = 0;
  y = 0;
  destroyed = false;
  cached = false;
  addChild(...c: FakeContainer[]) {
    this.children.push(...c);
  }
  addChildAt(c: FakeContainer, i: number) {
    this.children.splice(i, 0, c);
  }
  removeChild(c: FakeContainer) {
    this.children = this.children.filter((x) => x !== c);
  }
  destroy() {
    this.destroyed = true;
  }
  cacheAsTexture(v: boolean) {
    this.cached = v;
  }
}
class FakeGraphics extends FakeContainer {
  circle() {
    return this;
  }
  rect() {
    return this;
  }
  fill() {
    return this;
  }
  stroke() {
    return this;
  }
}
class FakeText extends FakeContainer {
  anchor = { set() {} };
  constructor(public opts: { text: string }) {
    super();
  }
}
type Tick = (t: { deltaMS: number }) => void;
const apps: FakeApplication[] = [];
let failTickerAdd = false;
let initGate: Promise<void> | null = null;
class FakeApplication {
  canvas = document.createElement("canvas");
  stage = new FakeContainer();
  screen = { width: 800, height: 600 };
  ticks: Tick[] = [];
  ticker = {
    add: (cb: Tick) => {
      if (failTickerAdd) throw new Error("ticker broke");
      this.ticks.push(cb);
    },
  };
  destroyedWith: unknown[] | null = null;
  constructor() {
    apps.push(this);
  }
  async init() {
    if (initGate) await initGate;
  }
  destroy(...args: unknown[]) {
    this.destroyedWith = args;
  }
}
mock.module("pixi.js", () => ({
  Application: FakeApplication,
  Container: FakeContainer,
  Graphics: FakeGraphics,
  Text: FakeText,
}));

// ---- DOM globals ----------------------------------------------------------------------------------------------
const GLOBALS = ["window", "document", "KeyboardEvent", "Event"];
const saved: Record<string, unknown> = {};
beforeAll(() => {
  const win = new Window({ url: "https://game.test/" });
  for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    KeyboardEvent: win.KeyboardEvent,
    Event: win.Event,
  });
});
afterAll(() => {
  for (const k of GLOBALS) {
    if (saved[k] === undefined) delete (globalThis as Record<string, unknown>)[k];
    else (globalThis as Record<string, unknown>)[k] = saved[k];
  }
});

const { GameSceneController } = await import("../components/GameSceneController");

import type { EntityPos } from "../hooks/useGameRoom";

const pos = (id: string, x: number, y: number, over: Partial<EntityPos> = {}): EntityPos => ({
  id,
  username: id.toUpperCase(),
  x,
  y,
  targetX: x,
  targetY: y,
  currentZoneId: null,
  ...over,
});

type Sent = [number, number];
let sent: Sent[];
let locked: boolean;
let positions: Map<string, EntityPos>;
let controllers: InstanceType<typeof GameSceneController>[];

beforeEach(() => {
  apps.length = 0;
  sent = [];
  locked = false;
  failTickerAdd = false;
  initGate = null;
  positions = new Map();
  controllers = [];
});

afterEach(() => controllers.forEach((c) => c.destroy()));

async function start() {
  const host = document.createElement("div");
  const c = new GameSceneController(
    host as unknown as HTMLElement,
    "me",
    positions,
    () => locked,
    (dx, dy) => sent.push([dx, dy]),
  );
  controllers.push(c);
  await c.init();
  return { c, host, app: apps[apps.length - 1] };
}
const key = (type: "keydown" | "keyup", code: string) => {
  const e = new KeyboardEvent(type, { code, cancelable: true });
  window.dispatchEvent(e);
  return e;
};
const frame = (app: FakeApplication, ms = 16) => app.ticks.forEach((t) => t({ deltaMS: ms }));
const worldOf = (c: object) => (c as unknown as { world: FakeContainer }).world;

describe("GameSceneController input", () => {
  test("init mounts the canvas and a baked map", async () => {
    const { c, host, app } = await start();
    expect(host.contains(app.canvas as unknown as Node)).toBe(true);
    expect(worldOf(c).children[0]?.cached).toBe(true);
    c.destroy();
  });

  test("keys become movement vectors, sent only when the direction changes", async () => {
    const { c } = await start();
    key("keydown", "KeyD");
    key("keydown", "KeyD");
    expect(sent).toEqual([[1, 0]]);
    key("keydown", "KeyW");
    expect(sent.at(-1)).toEqual([1, -1]);
    key("keyup", "KeyD");
    expect(sent.at(-1)).toEqual([0, -1]);
    key("keyup", "KeyW");
    expect(sent.at(-1)).toEqual([0, 0]);
    expect(sent).toHaveLength(4);
    c.destroy();
  });

  test("arrow keys work like WASD and are kept from scrolling the page", async () => {
    const { c } = await start();
    const e = key("keydown", "ArrowLeft");
    expect(e.defaultPrevented).toBe(true);
    expect(sent.at(-1)).toEqual([-1, 0]);
    key("keydown", "ArrowDown");
    expect(sent.at(-1)).toEqual([-1, 1]);
    c.destroy();
  });

  test("opposite keys cancel out", async () => {
    const { c } = await start();
    key("keydown", "KeyA");
    key("keydown", "KeyD");
    expect(sent.at(-1)).toEqual([0, 0]);
    c.destroy();
  });

  test("typing in a form field does not move the player", async () => {
    const { c } = await start();
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    key("keydown", "KeyD");
    expect(sent).toEqual([]);
    input.remove();
    c.destroy();
  });

  test("losing focus or hiding the tab stops held movement", async () => {
    const { c } = await start();
    key("keydown", "KeyD");
    window.dispatchEvent(new Event("blur"));
    expect(sent.at(-1)).toEqual([0, 0]);
    key("keydown", "KeyS");
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sent.at(-1)).toEqual([0, 0]);
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    c.destroy();
  });

  test("a movement lock stops the player now and ignores keys while it lasts", async () => {
    const { c } = await start();
    key("keydown", "KeyD");
    locked = true;
    c.setMovementLocked(true);
    expect(sent.at(-1)).toEqual([0, 0]);
    const count = sent.length;
    key("keydown", "KeyW");
    expect(sent).toHaveLength(count);
    locked = false;
    c.setMovementLocked(false);
    // KeyD was dropped by the lock; KeyW, still physically held when it lifts, takes effect.
    expect(sent.at(-1)).toEqual([0, -1]);
    key("keyup", "KeyW");
    key("keydown", "KeyA");
    expect(sent.at(-1)).toEqual([-1, 0]);
    c.destroy();
  });

  test("destroy removes the listeners", async () => {
    const { c } = await start();
    c.destroy();
    key("keydown", "KeyD");
    expect(sent).toEqual([]);
  });
});

describe("GameSceneController frames", () => {
  test("creates a sprite for each player and removes those who left", async () => {
    positions.set("me", pos("me", 100, 100));
    positions.set("bob", pos("bob", 300, 200));
    const { c, app } = await start();
    frame(app);
    const world = worldOf(c);
    // The map layer plus one sprite per player.
    expect(world.children).toHaveLength(3);
    positions.delete("bob");
    frame(app);
    expect(world.children).toHaveLength(2);
    c.destroy();
  });

  test("the camera centres on the local player", async () => {
    positions.set("me", pos("me", 100, 150));
    const { c, app } = await start();
    frame(app);
    expect(worldOf(c).x).toBe(400 - 100);
    expect(worldOf(c).y).toBe(300 - 150);
    c.destroy();
  });

  test("the local player moves ahead of the server while a key is held", async () => {
    positions.set("me", pos("me", 400, 400));
    const { c, app } = await start();
    key("keydown", "KeyD");
    frame(app, 100);
    const me = positions.get("me")!;
    expect(me.x).toBeGreaterThan(400);
    expect(me.targetX).toBe(400);
    expect(me.y).toBe(400);
    c.destroy();
  });

  test("a local player far from the server position snaps back to it", async () => {
    positions.set("me", pos("me", 400, 400, { targetX: 700, targetY: 400 }));
    const { c, app } = await start();
    frame(app);
    expect(positions.get("me")!.x).toBe(700);
    c.destroy();
  });

  test("a still local player drifts toward the server position", async () => {
    positions.set("me", pos("me", 400, 400, { targetX: 440, targetY: 400 }));
    const { c, app } = await start();
    frame(app, 50);
    const x = positions.get("me")!.x;
    expect(x).toBeGreaterThan(400);
    expect(x).toBeLessThan(440);
    c.destroy();
  });

  test("a locked local player is moved only by the server, like a remote one", async () => {
    positions.set("me", pos("me", 400, 400, { targetX: 420, targetY: 400 }));
    locked = true;
    const { c, app } = await start();
    frame(app, 100);
    const x = positions.get("me")!.x;
    expect(x).toBeGreaterThan(400);
    expect(x).toBeLessThanOrEqual(420);
    c.destroy();
  });

  test("remote players glide toward their target", async () => {
    positions.set("me", pos("me", 100, 100));
    positions.set("bob", pos("bob", 300, 200, { targetX: 400, targetY: 200 }));
    const { c, app } = await start();
    frame(app, 50);
    const first = positions.get("bob")!.x;
    expect(first).toBeGreaterThan(300);
    expect(first).toBeLessThan(400);
    frame(app, 50);
    expect(positions.get("bob")!.x).toBeGreaterThan(first);
    c.destroy();
  });

  test("a long pause (a hidden tab) is clamped so nobody jumps", async () => {
    positions.set("me", pos("me", 400, 400));
    const { c, app } = await start();
    key("keydown", "KeyD");
    frame(app, 10_000);
    // At most 100 ms of movement is simulated (18 px at 180 px/s).
    expect(positions.get("me")!.x).toBeLessThanOrEqual(400 + 18.5);
    c.destroy();
  });
});

describe("GameSceneController lifecycle", () => {
  test("destroying while the renderer is still starting releases it and mounts nothing", async () => {
    let release!: () => void;
    initGate = new Promise<void>((r) => (release = r));
    const host = document.createElement("div");
    const c = new GameSceneController(
      host as unknown as HTMLElement,
      "me",
      positions,
      () => false,
      () => {},
    );
    const pending = c.init();
    c.destroy();
    release();
    await pending;
    expect(host.children).toHaveLength(0);
    expect(apps[0].destroyedWith).not.toBeNull();
    key("keydown", "KeyD");
    expect(sent).toEqual([]);
  });

  test("a failure while building the scene cleans up and is rethrown", async () => {
    failTickerAdd = true;
    const host = document.createElement("div");
    const c = new GameSceneController(
      host as unknown as HTMLElement,
      "me",
      positions,
      () => false,
      (dx, dy) => sent.push([dx, dy]),
    );
    await expect(c.init()).rejects.toThrow("ticker broke");
    expect(apps[0].destroyedWith).not.toBeNull();
    key("keydown", "KeyD");
    expect(sent).toEqual([]);
  });

  test("destroy releases the map layer and the renderer", async () => {
    const { c, app } = await start();
    const map = worldOf(c).children[0];
    c.destroy();
    expect(map.destroyed).toBe(true);
    expect(app.destroyedWith).not.toBeNull();
  });
});
