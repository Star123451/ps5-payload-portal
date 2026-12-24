import { describe, expect, test } from "bun:test";
import {
  arrowDirection,
  createActivationGrace,
  createKeyGate,
  keyAction,
  pickNext,
  type Box,
} from "./input";

describe("createKeyGate", () => {
  test("ignores auto-repeat even for a key never seen before", () => {
    expect(createKeyGate().press("Enter", true)).toBe(false);
  });

  test("ignores a second press until the key is released", () => {
    const gate = createKeyGate();
    expect(gate.press("Enter", false)).toBe(true);
    expect(gate.press("Enter", false)).toBe(false);
    gate.release("Enter");
    expect(gate.press("Enter", false)).toBe(true);
  });

  test("tracks keys independently", () => {
    const gate = createKeyGate();
    expect(gate.press("Enter", false)).toBe(true);
    expect(gate.press("Escape", false)).toBe(true);
  });

  test("clear forgets held keys, so a key released while the window was blurred cannot stick", () => {
    const gate = createKeyGate();
    gate.press("Enter", false);
    gate.clear();
    expect(gate.press("Enter", false)).toBe(true);
  });
});

describe("createActivationGrace", () => {
  test("blocks activation for 500 ms after arm, then lets it through", () => {
    let t = 1000;
    const grace = createActivationGrace({ now: () => t });
    expect(grace.blocks()).toBe(false);
    grace.arm();
    t = 1499;
    expect(grace.blocks()).toBe(true);
    // Each blocked press extends the window to 200 ms after it, so a held key keeps it closed.
    t = 1600;
    expect(grace.blocks()).toBe(true);
    t = 1799;
    expect(grace.blocks()).toBe(true);
    t = 1999;
    expect(grace.blocks()).toBe(false);
  });

  test("release ends the window early", () => {
    let t = 0;
    const grace = createActivationGrace({ now: () => t });
    grace.arm();
    grace.release();
    expect(grace.blocks()).toBe(false);
  });

  test("honours a custom window length", () => {
    let t = 0;
    const grace = createActivationGrace({ now: () => t, graceMs: 100 });
    grace.arm();
    t = 100;
    expect(grace.blocks()).toBe(false);
  });
});

const box = (x: number, y: number): Box => ({ x, y, width: 100, height: 100 });

describe("pickNext", () => {
  test("prefers the aligned neighbour over a nearer but off-axis one", () => {
    const from = box(0, 0);
    const candidates = [box(200, 150), box(120, 0)];
    expect(pickNext(from, candidates, "right")).toBe(1);
  });

  test("moves up to the box above", () => {
    const from = box(0, 200);
    const candidates = [box(0, 0), box(0, 400)];
    expect(pickNext(from, candidates, "up")).toBe(0);
  });

  test("returns -1 when nothing lies in the requested direction", () => {
    const from = box(0, 0);
    const candidates = [box(200, 0), box(0, 200)];
    expect(pickNext(from, candidates, "left")).toBe(-1);
  });
});

describe("arrowDirection", () => {
  test("maps the four arrow keys", () => {
    expect(arrowDirection("ArrowUp")).toBe("up");
    expect(arrowDirection("ArrowDown")).toBe("down");
    expect(arrowDirection("ArrowLeft")).toBe("left");
    expect(arrowDirection("ArrowRight")).toBe("right");
  });

  test("returns null for other keys", () => {
    expect(arrowDirection("Enter")).toBeNull();
  });
});

describe("keyAction", () => {
  test("Escape goes back", () => {
    expect(keyAction("Escape", 27)).toBe("back");
  });

  test("F1 or key code 112 is secondary", () => {
    expect(keyAction("F1", 0)).toBe("secondary");
    expect(keyAction("Unidentified", 112)).toBe("secondary");
  });

  test("F2 or key code 113 is tertiary", () => {
    expect(keyAction("F2", 0)).toBe("tertiary");
    expect(keyAction("Unidentified", 113)).toBe("tertiary");
  });

  test("other keys map to nothing", () => {
    expect(keyAction("Enter", 13)).toBeNull();
  });
});
