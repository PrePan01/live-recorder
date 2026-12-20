import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import DanmakuSettingsPopover, { DanmakuSettings } from "./DanmakuSettings";

const props = {
  visible: true,
  opacity: 0.9,
  density: 40,
  fontScale: 1,
  speedMultiplier: 1,
  onVisibleChange: vi.fn(),
  onOpacityChange: vi.fn(),
  onDensityChange: vi.fn(),
  onFontScaleChange: vi.fn(),
  onSpeedMultiplierChange: vi.fn(),
};

it("hides only the heatmap switch before recording and keeps it in playback", () => {
  const render = (showHeatmapSwitch?: boolean) =>
    renderToStaticMarkup(createElement(DanmakuSettings, { ...props, showHeatmapSwitch }));
  const idle = render(false);
  expect(idle).not.toContain("弹幕热力图");
  expect(idle).toContain("显示弹幕");
  expect(render(true)).toContain("弹幕热力图");
  expect(render()).toContain("弹幕热力图");
});

it("shows only the settings trigger until the popover opens", () => {
  const html = renderToStaticMarkup(createElement(DanmakuSettingsPopover, props));
  expect(html).toContain('aria-label="弹幕设置"');
  expect(html).not.toContain("显示弹幕");
});

it("keeps the export action beside the title before playback status", () => {
  const html = renderToStaticMarkup(createElement(DanmakuSettings, {
    ...props,
    actions: createElement("button", null, "导出弹幕"),
    statusText: "弹幕加载中",
  }));
  expect(html).toMatch(/弹幕设置<\/span><div class="lr-danmaku-settings__actions"><button>导出弹幕<\/button><\/div><span[^>]*>弹幕加载中/);
});
