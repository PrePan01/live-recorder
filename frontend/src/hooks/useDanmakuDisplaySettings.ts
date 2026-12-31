import { useDanmakuPrefsStore } from "../stores/danmakuPrefsStore";

export function useDanmakuDisplaySettings(mode: "preview" | "playback") {
  const prefs = useDanmakuPrefsStore();
  const preview = mode === "preview";
  const display = {
    visible: preview ? prefs.previewVisible : prefs.visible,
    fontScale: preview ? prefs.previewFontScale : prefs.fontScale,
    speedMultiplier: preview
      ? prefs.previewSpeedMultiplier
      : prefs.speedMultiplier,
    opacity: prefs.opacity,
  };

  return {
    settingsProps: {
      ...display,
      density: prefs.density,
      onVisibleChange: preview ? prefs.setPreviewVisible : prefs.setVisible,
      onFontScaleChange: preview
        ? prefs.setPreviewFontScale
        : prefs.setFontScale,
      onSpeedMultiplierChange: preview
        ? prefs.setPreviewSpeedMultiplier
        : prefs.setSpeedMultiplier,
      onOpacityChange: prefs.setOpacity,
      onDensityChange: prefs.setDensity,
    },
    layerProps: { ...display, maxBullets: prefs.density },
  };
}
