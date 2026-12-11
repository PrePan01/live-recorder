import type { Shortcut } from "../utils/keyboardShortcuts";

export const playheadShortcutSteps = {
  seekBack: -1,
  seekForward: 1,
  seekBackFive: -5,
  seekForwardFive: 5,
} as const;

export const previewShortcutDefinitions = [
  {
    id: "startRecording",
    label: "开始录制",
    binding: { code: "KeyR", alt: true },
  },
  {
    id: "stopRecording",
    label: "停止录制",
    binding: { code: "KeyR", alt: true, shift: true },
  },
  { id: "screenshot", label: "截图", binding: { code: "KeyS", alt: true } },
  {
    id: "toggleDanmaku",
    label: "打开或关闭弹幕列表",
    binding: { code: "KeyD", alt: true },
  },
  {
    id: "pictureInPicture",
    label: "启用画中画",
    binding: { code: "KeyV", alt: true },
  },
  { id: "closePreview", label: "关闭预览弹窗", binding: { code: "Escape" } },
  { id: "mark", label: "标记当前位置", binding: { code: "KeyM", alt: true } },
  {
    id: "markSegment",
    label: "标记片段起点或终点",
    binding: { code: "KeyP", alt: true },
  },
  {
    id: "returnToLive",
    label: "返回直播",
    binding: { code: "KeyL", alt: true },
  },
  { id: "seekBack", label: "播放头后退 1 秒", binding: { code: "ArrowLeft" } },
  {
    id: "seekForward",
    label: "播放头前进 1 秒",
    binding: { code: "ArrowRight" },
  },
  {
    id: "seekBackFive",
    label: "播放头后退 5 秒",
    binding: { code: "ArrowLeft", shift: true },
  },
  {
    id: "seekForwardFive",
    label: "播放头前进 5 秒",
    binding: { code: "ArrowRight", shift: true },
  },
] as const satisfies readonly {
  id: string;
  label: string;
  binding: Shortcut;
}[];
