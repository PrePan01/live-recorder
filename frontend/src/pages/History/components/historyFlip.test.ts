import { expect, it } from "vitest";
import { flipAt, flipFrames } from "./historyFlip";

const from = { left: 120, top: 200, width: 48, height: 48 };
const to = { left: 96, top: 162, width: 72, height: 30 };

it("skips stationary content and subpixel rounding noise", () => {
  expect(flipFrames({ from, to: { ...from, top: 200.25 } })).toEqual([]);
  expect(flipFrames({ from, to: { ...from, width: 72 } })).toEqual([]);
});

it("moves and resizes the button without distorting its contents", () => {
  const button = { from, to, resizeX: true, resizeY: true };
  const icon = {
    from: { ...from, left: 136, top: 216, width: 16, height: 16 },
    to: { ...to, left: 105, top: 169, width: 16, height: 16 },
  };
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const outer = flipAt(button, undefined, t);
    const inner = flipAt(icon, button, t);
    expect(outer.sx * inner.sx).toBeCloseTo(1);
    expect(outer.sy * inner.sy).toBeCloseTo(1);
    expect(
      to.left + outer.x + (icon.to.left - to.left + inner.x) * outer.sx,
    ).toBeCloseTo(136 - 31 * t);
    expect(
      to.top + outer.y + (icon.to.top - to.top + inner.y) * outer.sy,
    ).toBeCloseTo(216 - 47 * t);
  }
});

it("does not apply the row translation twice", () => {
  const row = { from, to };
  expect(flipFrames(row)).toHaveLength(2);
  expect(flipFrames(row, row)).toEqual([]);
  expect(flipAt(row, undefined, 1)).toEqual({ x: 0, y: 0, sx: 1, sy: 1 });
});
