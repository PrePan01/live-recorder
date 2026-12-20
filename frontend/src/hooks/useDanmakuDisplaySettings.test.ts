import { expect, it, vi } from "vitest";
import { useDanmakuDisplaySettings } from "./useDanmakuDisplaySettings";

const prefs = {
  visible: false,
  previewVisible: true,
  fontScale: 0.8,
  previewFontScale: 1.2,
  speedMultiplier: 1.5,
  previewSpeedMultiplier: 0.7,
  opacity: 0.6,
  density: 80,
  setVisible: vi.fn(),
  setPreviewVisible: vi.fn(),
  setFontScale: vi.fn(),
  setPreviewFontScale: vi.fn(),
  setSpeedMultiplier: vi.fn(),
  setPreviewSpeedMultiplier: vi.fn(),
  setOpacity: vi.fn(),
  setDensity: vi.fn(),
};

vi.mock("../stores/danmakuPrefsStore", () => ({
  useDanmakuPrefsStore: () => prefs,
}));

it.each(["preview", "playback"] as const)(
  "%s uses the same display values in the settings and renderer",
  (mode) => {
    const { settingsProps, layerProps } = useDanmakuDisplaySettings(mode);
    const preview = mode === "preview";
    const display = {
      visible: preview,
      fontScale: preview ? 1.2 : 0.8,
      speedMultiplier: preview ? 0.7 : 1.5,
      opacity: 0.6,
    };
    expect(layerProps).toEqual({ ...display, maxBullets: 80 });
    expect(settingsProps).toEqual({
      ...display,
      density: 80,
      onOpacityChange: prefs.setOpacity,
      onDensityChange: prefs.setDensity,
      onVisibleChange: preview ? prefs.setPreviewVisible : prefs.setVisible,
      onFontScaleChange: preview ? prefs.setPreviewFontScale : prefs.setFontScale,
      onSpeedMultiplierChange: preview
        ? prefs.setPreviewSpeedMultiplier
        : prefs.setSpeedMultiplier,
    });
  },
);
