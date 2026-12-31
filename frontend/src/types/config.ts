import type { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import type { WallGrid } from "../stores/wallStore";
import type { VideoAudioSettings } from "../components/video/types";
import type { Settings } from "./settings";
import type { Room } from "./room";
import type { Alert } from "./alert";
import type { Tag } from "./tag";
import type { ShortcutOverrides } from "../utils/previewShortcuts";

export type BackupMode = "full" | "config";

export interface ClientPreferences {
  wall?: { grid: WallGrid; roomIds: (string | null)[]; roomAudio: Record<string, VideoAudioSettings> };
  danmaku?: Partial<Record<keyof typeof LOCAL_STORAGE_KEYS.danmaku, number | boolean>>;
  recordingAudio?: VideoAudioSettings;
  previewAudio?: VideoAudioSettings;
  previewPortraitHeight?: number;
  previewLandscapeWidth?: number;
  sidebarCollapsed?: boolean;
  monitorView?: string;
  monitorFilters?: { tagIds?: string[]; filter?: string; platformFilter?: string; sort?: string };
}

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface BrowseDirectoriesResult {
  ok: boolean;
  path: string;
  parent: string | null;
  directories: DirectoryEntry[];
}

export interface PredictionArchiveRoom {
  platform: string;
  url: string;
  events: Array<{
    id: string;
    detectedAt: string;
    source: string;
    lowerBoundAt: string | null;
    platformStartedAt: string | null;
  }>;
  forecasts: Array<{
    targetDate: string;
    probability: string;
    generatedAt: string;
    outcome: string | null;
    resolvedAt: string | null;
    rawProbability: string | null;
    windowStartAt: string | null;
    windowEndAt: string | null;
  }>;
  coverage: Array<{
    targetDate: string;
    firstCheckedAt: string;
    lastCheckedAt: string;
    checks: number;
  }>;
  intervals: Array<{ startAt: string; endAt: string }>;
  recordingSessions: Array<{
    startedAt: string;
    streamSessionId: string | null;
  }>;
}

export interface PredictionImportSummary {
  matchedRooms: number;
  skippedRooms: number;
  events: number;
  forecasts: number;
  coverage: number;
  intervals: number;
  recordingSessions: number;
}

export interface RecordingArchiveEntry {
  id: string;
  startedAt: string;
  endedAt: string | null;
  streamSessionId: string | null;
  streamTitle: string;
  roomName: string;
  state: "completed" | "failed";
  fileSizeBytes: number;
  retryCount: number;
  quality: string | null;
  integrity: string | null;
  createdAt: string;
}

export interface RecordingArchive {
  rooms: Array<{
    platform: string;
    url: string;
    recordings: RecordingArchiveEntry[];
  }>;
}

export interface ClientAppearanceConfig {
  showGlobalSearch?: boolean;
  showStatusBarAlerts?: boolean;
  showLiveRoomCover?: boolean;
}

export interface ExportConfig {
  version: 1;
  exportedAt: string;
  preferences?: ClientPreferences;
  appearance?: ClientAppearanceConfig;
  previewShortcuts?: ShortcutOverrides;
  settings: Settings;
  rooms: Room[];
  tags: Tag[];
  alerts: Alert[];
  recordings: RecordingArchive;
  prediction: { rooms: PredictionArchiveRoom[] };
}

export interface ExportConfigFileResult {
  ok: boolean;
  saved: boolean;
  path: string | null;
  reason: "cancelled" | "no-dialog" | null;
}

export interface ImportConfigInput {
  version?: number;
  preferences?: ClientPreferences;
  appearance?: ClientAppearanceConfig;
  previewShortcuts?: ShortcutOverrides;
  settings?: Partial<Settings>;
  rooms?: Array<{
    platform: string;
    url: string;
    displayName?: string;
    enabled?: boolean;
    tags?: Array<{ name: string; color?: string }>;
  }>;
  tags?: Array<{ name: string; color?: string }>;
  alerts?: Array<{
    level: string;
    source: string;
    message: string;
    occurredAt: string;
    resolved?: boolean;
  }>;
  recordings?: RecordingArchive;
}

export interface ImportResult {
  importId?: string;
  repeated?: boolean;
  warnings?: string[];
  preferencesFailed?: boolean;
  rollbackIncomplete?: boolean;
  preservedPlans?: number;
  unmatchedProtections?: number;
  mail?: "preserved" | "disabled";
  appearance?: ClientAppearanceConfig;
  previewShortcuts?: ShortcutOverrides;
  preferences?: ClientPreferences;
  roomIds?: Record<string, string>;
  tagIds?: Record<string, string>;
  storage?: "preserved" | "disabled";
  openlist?: "preserved" | "disabled";
  ok: boolean;
  appliedSettings: boolean;
  importedRooms: number;
  skippedRooms: number;
  importedAlerts: number;
  recordings: {
    matchedRooms: number;
    skippedRooms: number;
    recordings: number;
  } | null;
  prediction: PredictionImportSummary | null;
}
