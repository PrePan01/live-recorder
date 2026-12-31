import { exportPreferences, applyClientBackup } from "./configPreferences";
import { http } from "./client";
import { useAppearanceStore } from "../stores/appearanceStore";
import { usePreviewShortcutStore } from "../stores/previewShortcutStore";
import type {
  BackupMode,
  BrowseDirectoriesResult,
  ExportConfig,
  ExportConfigFileResult,
  ImportConfigInput,
  ImportResult,
} from "../types/config";

function clientBackupPreferences() {
  const { showGlobalSearch, showStatusBarAlerts, showLiveRoomCover } = useAppearanceStore.getState();
  return {
    preferences: exportPreferences(),
    appearance: { showGlobalSearch, showStatusBarAlerts, showLiveRoomCover },
    previewShortcuts: usePreviewShortcutStore.getState().overrides,
  };
}

export async function browseDirectories(
  path?: string,
): Promise<BrowseDirectoriesResult> {
  const { data } = await http.get<BrowseDirectoriesResult>(
    "/settings/browse-directories",
    {
      params: path ? { path } : undefined,
    },
  );
  return data;
}

export async function pickDirectory(): Promise<string | null> {
  const { data } = await http.post<{ ok: boolean; directory: string | null }>(
    "/settings/pick-directory",
    undefined,
    { timeout: 0 },
  );
  return data.directory;
}

export async function exportConfig(): Promise<ExportConfig> {
  const { data } = await http.get<{ config: ExportConfig }>("/config/export");
  return {
    ...data.config,
    ...clientBackupPreferences(),
  };
}

export async function downloadBackup(mode: BackupMode) {
  const { data } = await http.post<Blob>("/config/download",
    { mode, ...clientBackupPreferences() }, { responseType: "blob", timeout: 0 });
  return data;
}

export async function exportConfigToFile(mode: BackupMode = "full"): Promise<ExportConfigFileResult> {
  const { data } = await http.post<ExportConfigFileResult>(
    "/config/export-file",
    { mode, ...clientBackupPreferences() },
    { timeout: 0 },
  );
  return data;
}

export async function importConfig(
  source: ImportConfigInput | File,
): Promise<ImportResult> {
  const file = typeof File !== "undefined" && source instanceof File;
  const { data } = file
    ? await http.post<ImportResult>("/config/import", source, {
        headers: { "Content-Type": "application/octet-stream" }, timeout: 0,
      })
    : await http.post<ImportResult>("/config/import", { config: source }, { timeout: 0 });
  if (!data.ok) return data;
  const input = file ? data : source as ImportConfigInput;
  try {
    applyClientBackup(input, data);
  } catch {
    data.preferencesFailed = true;
  }
  return data;
}
