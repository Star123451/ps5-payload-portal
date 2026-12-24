import { expect, test } from "bun:test";
import { draftFor, mirror, weaveEstimate } from "./cloth";

const A = "136da378b5660e8c5a5a6702e45234adb386a88827a6911c43d77bdc5e981ded";
const B = "256cea35bffa7e3135561af3dab61e6aa258e91ecd6b6b41348e9a5f382cd9f8";

function pattern(sha256: string): string {
  const draft = draftFor(sha256);
  let cells = "";
  for (let y = 0; y < draft.weft.length; y++) {
    for (let x = 0; x < draft.warp.length; x++) cells += draft.warpOnTop(x, y) ? draft.warp[x] : draft.weft[y];
  }
  return cells;
}

test("different files give different cloths", () => {
  expect(pattern(A)).not.toBe(pattern(B));
});

test("a checksum that can't be read falls back to undyed cloth", () => {
  const colours = new Set([...draftFor("").warp, ...draftFor("").weft]);
  expect(colours.size).toBe(2);
});

test("every thread is held by the cloth, so no pattern has a thread floating its full length", () => {
  for (let i = 0; i < 200; i++) {
    const draft = draftFor(new Bun.CryptoHasher("sha256").update(String(i)).digest("hex"));
    for (let y = 0; y < draft.weft.length; y++) {
      const tops = draft.warp.filter((_, x) => draft.warpOnTop(x, y)).length;
      expect(tops).toBeGreaterThan(0);
      expect(tops).toBeLessThan(draft.warp.length);
    }
  }
});

test("the pattern is symmetric around the centre and across repeats", () => {
  for (let i = 0; i < 64; i++) expect(mirror(i, 16)).toBe(mirror(-1 - i, 16));
});

test("an estimated weave keeps slowing down and never looks finished", () => {
  let last = weaveEstimate(0);
  let lastStep = Infinity;
  expect(last).toBe(0);
  for (let seconds = 5; seconds <= 180; seconds += 5) {
    const woven = weaveEstimate(seconds * 1000);
    expect(woven - last).toBeLessThan(lastStep);
    expect(woven - last).toBeGreaterThan(0);
    lastStep = woven - last;
    last = woven;
  }
  expect(weaveEstimate(3_600_000)).toBeLessThan(0.95);
});
