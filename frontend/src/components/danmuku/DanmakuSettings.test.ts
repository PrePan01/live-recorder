import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import DanmakuSettings from "./DanmakuSettings";

it("hides only the heatmap switch before recording and keeps it in playback", () => {
  const render = (compact: boolean, showHeatmapSwitch?: boolean) =>
    renderToStaticMarkup(createElement(DanmakuSettings, {
      compact, showHeatmapSwitch, visible: true, opacity: 0.9, density: 40,
      fontScale: 1, speedMultiplier: 1, onVisibleChange: vi.fn(),
      onOpacityChange: vi.fn(), onDensityChange: vi.fn(),
      onFontScaleChange: vi.fn(), onSpeedMultiplierChange: vi.fn(),
    }));
  const idle = render(true, false);
  expect(idle).not.toContain("弹幕热力图");
  expect(idle).toContain("显示弹幕");
  expect(render(true, true)).toContain("弹幕热力图");
  expect(render(false)).toContain("弹幕热力图");
});
