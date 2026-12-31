import { LOCAL_STORAGE_KEYS as keys } from "../constant/storageKeys";
import { useDanmakuPrefsStore } from "../stores/danmakuPrefsStore";
import { applyGridLayout, useWallStore } from "../stores/wallStore";
import { DANMUKU_DENSITY_OPTIONS } from "../utils/danmaku/danmakuPrefs";
import { readPref } from "../utils/prefStorage";
import type { ClientPreferences, ImportResult } from "../types/config";

import { useAppearanceStore } from "../stores/appearanceStore";
import { usePreviewShortcutStore } from "../stores/previewShortcutStore";
import { readShortcutOverrides } from "../utils/previewShortcuts";
import type { ImportConfigInput } from "../types/config";

function writePref(key: string, value: unknown) {
  localStorage.setItem(key, JSON.stringify(value));
}

type Audio = { volume: number; muted: boolean };
type DanmakuKey = keyof typeof keys.danmaku;
const danmakuKeys = Object.keys(keys.danmaku) as DanmakuKey[];

function validAudio(value: Audio | undefined): value is Audio {
  return typeof value?.muted === "boolean" && typeof value.volume === "number"
    && value.volume >= 0 && value.volume <= 1;
}

export function exportPreferences(): ClientPreferences {
  const { grid, roomIds, roomAudio } = useWallStore.getState();
  const danmaku = useDanmakuPrefsStore.getState();
  const legacy = readPref<unknown>(keys.legacyRecordingVolume, null);
  return {
    wall: { grid, roomIds, roomAudio },
    danmaku: Object.fromEntries(danmakuKeys.map(key => [key, danmaku[key]])),
    recordingAudio: readPref(keys.recordingAudio, typeof legacy === "number"
      ? { volume: legacy, muted: legacy === 0 } : undefined),
    previewAudio: readPref(keys.previewAudio, undefined),
    previewPortraitHeight: readPref(keys.previewPortraitHeight, undefined),
    previewLandscapeWidth: readPref(keys.previewLandscapeWidth, undefined),
    sidebarCollapsed: readPref(keys.sidebarCollapsed, undefined),
    monitorView: readPref(keys.monitorView, undefined, { read: raw => raw, write: String }),
    monitorFilters: readPref(keys.monitorFilters, undefined),
  };
}

function restoreWall(wall: ClientPreferences["wall"], ids: Record<string, string>) {
  if (!wall || !["2x2", "3x3", "3x1"].includes(wall.grid) || !Array.isArray(wall.roomIds)) return;
  const roomAudio: Record<string, Audio> = {};
  const mapped = wall.roomIds.map(id => {
    if (id === null) return null;
    if (typeof id !== "string" || !Object.hasOwn(ids, id)) throw new Error("直播墙房间无法匹配");
    const audio = wall.roomAudio?.[id];
    if (validAudio(audio)) roomAudio[ids[id]] = audio;
    return ids[id];
  });
  useWallStore.setState({ grid: wall.grid, roomIds: applyGridLayout(mapped, wall.grid), roomAudio });
}

function restoreDanmaku(input: ClientPreferences["danmaku"]) {
  if (!input) return;
  const prefs = useDanmakuPrefsStore.getState();
  for (const key of danmakuKeys) {
    const value = input[key];
    const valid = typeof prefs[key] === "boolean" ? typeof value === "boolean"
      : typeof value === "number" && (key === "density" ? DANMUKU_DENSITY_OPTIONS.includes(value)
        : key === "opacity" ? value >= 0.2 && value <= 1 : value >= 0.5 && value <= 2);
    if (!valid) continue;
    writePref(keys.danmaku[key], value);
    useDanmakuPrefsStore.setState({ [key]: value });
  }
}

function restorePreferences(input: ClientPreferences | undefined, result: ImportResult) {
  if (!input) return;
  restoreDanmaku(input.danmaku);
  if (result.roomIds) restoreWall(input.wall, result.roomIds);
  for (const key of ["recordingAudio", "previewAudio"] as const) {
    if (validAudio(input[key])) writePref(keys[key], input[key]);
  }
  for (const key of ["previewPortraitHeight", "previewLandscapeWidth"] as const) {
    const size = input[key];
    if (typeof size === "number" && Number.isFinite(size) && size > 0) writePref(keys[key], size);
  }
  if (typeof input.sidebarCollapsed === "boolean") {
    writePref(keys.sidebarCollapsed, input.sidebarCollapsed);
  }
  if (input.monitorView === "列表" || input.monitorView === "卡片") {
    localStorage.setItem(keys.monitorView, input.monitorView);
  }
  const filters = input.monitorFilters;
  if (filters && Array.isArray(filters.tagIds) && result.tagIds) {
    const ids = result.tagIds;
    const tagIds = filters.tagIds.filter(id => Object.hasOwn(ids, id)).map(id => ids[id]);
    if (tagIds.length !== filters.tagIds.length) throw new Error("筛选标签无法匹配");
    writePref(keys.monitorFilters, { ...filters, tagIds });
  }
}

// 服务端已提交后单独恢复客户端偏好。失败时还原本次可能改动的键和内存状态。
export function applyClientBackup(input: ImportConfigInput | ImportResult, result: ImportResult) {
  const receipt = result.importId && keys.backupReceipt + result.importId;
  if (receipt && localStorage.getItem(receipt)) return;
  const previous = new Map([
    keys.appearance, keys.previewShortcuts, keys.wall, ...Object.values(keys.danmaku),
    keys.recordingAudio, keys.previewAudio, keys.previewPortraitHeight, keys.previewLandscapeWidth,
    keys.sidebarCollapsed, keys.monitorView, keys.monitorFilters,
  ].map(key => [key, localStorage.getItem(key)] as const));
  function snapshotOf<T>(store: { getState(): T; setState(state: T): unknown }) {
    const snapshot = store.getState();
    return () => {
      if (store.getState() !== snapshot) store.setState(snapshot);
    };
  }
  const rollback = [
    snapshotOf(useAppearanceStore), snapshotOf(useWallStore),
    snapshotOf(useDanmakuPrefsStore), snapshotOf(usePreviewShortcutStore),
  ];
  try {
    const appearance = input.appearance;
    for (const key of ["showGlobalSearch", "showStatusBarAlerts", "showLiveRoomCover"] as const) {
      if (typeof appearance?.[key] === "boolean") useAppearanceStore.setState({ [key]: appearance[key] });
    }
    restorePreferences(input.preferences, result);
    const shortcuts = input.previewShortcuts;
    if (shortcuts && typeof shortcuts === "object" && !Array.isArray(shortcuts)) {
      const overrides = readShortcutOverrides(shortcuts);
      writePref(keys.previewShortcuts, overrides);
      usePreviewShortcutStore.setState({ overrides });
    }
    if (receipt) localStorage.setItem(receipt, "1");
  } catch (error) {
    for (const undo of rollback) {
      try { undo(); } catch { /* 持久化中间件可能在恢复内存后仍抛出配额异常 */ }
    }
    for (const [key, value] of previous) {
      try {
        if (localStorage.getItem(key) === value) continue;
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch { result.rollbackIncomplete = true; }
    }
    throw error;
  }
  if (typeof input.preferences?.sidebarCollapsed === "boolean") {
    window.dispatchEvent?.(new Event("lr-sidebar-restored"));
  }
}
