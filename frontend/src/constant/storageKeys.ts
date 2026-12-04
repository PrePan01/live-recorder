export const LOCAL_STORAGE_KEYS = {
  theme: "live-recorder-theme",
  appearance: "live-recorder-appearance",
  sidebarCollapsed: "lr-sidebar-collapsed",
  monitorView: "lr-monitor-view",
  monitorFilters: "lr-monitor-filters",
  wall: "lr-wall-store",
  wallMirrorDebug: "lr-wall-mirror-debug",
  recordingAudio: "live-recorder.recording-audio",
  legacyRecordingVolume: "live-recorder.recording-volume",
  previewAudio: "live-recorder.preview-audio",
  previewLandscapeWidth: "lr-preview-landscape-width",
  previewPortraitHeight: "lr-preview-portrait-height",
  previewShortcuts: "lr-preview-shortcuts",
  recordingTrackCollapsed: "lr-recording-track-collapsed",
  errorDiagnostics: "lr-error-diagnostics",
  reactMounted: "lr-react-mounted",
  danmaku: {
    visible: "lr-danmaku-player:visible",
    previewVisible: "lr-danmaku-player:previewVisible",
    opacity: "lr-danmaku-player:opacity",
    density: "lr-danmaku-player:density",
    listExpanded: "lr-danmaku-player:listExpanded",
    fontScale: "lr-danmaku-player:fontScale",
    speedMultiplier: "lr-danmaku-player:speedMultiplier",
    previewFontScale: "lr-danmaku-player:previewFontScale",
    previewSpeedMultiplier: "lr-danmaku-player:previewSpeedMultiplier",
  },
} as const;

export const SESSION_STORAGE_KEYS = {
  setupCelebration: "lr-setup-celebration",
} as const;
