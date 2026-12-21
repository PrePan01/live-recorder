import { afterEach, expect, it, vi } from "vitest";
import { historyMotion } from "./historyMotion";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("window", { matchMedia: () => media });
  vi.stubGlobal("document", { body: { style: { cursor: "" } } });
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  let top = 0;
  const batch = {
    animate,
    getBoundingClientRect: () => ({ top, left: 0, width: 380, height: 36 }),
  };
  const bar = {
    querySelector: (selector: string) =>
      selector === ".lr-history-batch" ? batch : null,
    getBoundingClientRect: () => ({ bottom: 100 }),
  };
  const root = Object.assign(new EventTarget(), {
    animate,
    querySelector: vi.fn((selector: string) =>
      selector === ".lr-history-filters" ? bar : null,
    ),
  });
  const motion = historyMotion(root as unknown as HTMLElement);
  const commit = vi.fn(() => {
    top += 44;
  });
  return { root, media, motion, animate, cancel, commit };
}

it("respects reduced motion before measuring anything and still changes layout", () => {
  const { media, root, motion, commit } = setup();
  media.matches = true;
  motion.change(true, false, commit);
  expect(commit).toHaveBeenCalledOnce();
  expect(root.querySelector).not.toHaveBeenCalled();
  motion.destroy();
});

it.each(["scroll", "reduced", "destroy"])(
  "cancels pending effects on %s",
  (reason) => {
    const { media, root, motion, commit, animate, cancel } = setup();
    motion.change(true, false, commit);
    expect(animate).toHaveBeenCalledOnce();
    if (reason === "scroll") root.dispatchEvent(new Event("scroll"));
    if (reason === "reduced") {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    }
    if (reason === "destroy") motion.destroy();
    expect(cancel).toHaveBeenCalledOnce();
    motion.destroy();
    expect(cancel).toHaveBeenCalledOnce();
  },
);
