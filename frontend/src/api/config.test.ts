import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { http } from './client';
import type { ExportConfig } from '../types/config';

let useAppearanceStore: typeof import('../stores/appearanceStore').useAppearanceStore;
let usePreviewShortcutStore: typeof import('../stores/previewShortcutStore').usePreviewShortcutStore;
let exportConfig: typeof import('./config').exportConfig;
let exportConfigToFile: typeof import('./config').exportConfigToFile;
let importConfig: typeof import('./config').importConfig;

vi.mock('./client', () => ({ http: { get: vi.fn(), post: vi.fn() } }));

beforeEach(async () => {
  vi.resetModules();
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  vi.stubGlobal('window', { localStorage });
  ({ useAppearanceStore } = await import('../stores/appearanceStore'));
  ({ usePreviewShortcutStore } = await import('../stores/previewShortcutStore'));
  ({ exportConfig, exportConfigToFile, importConfig } = await import('./config'));
  useAppearanceStore.setState({ showGlobalSearch: true, showStatusBarAlerts: false, showLiveRoomCover: true });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])('round-trips the alert preference through a JSON backup (%s)', async (enabled) => {
  const serviceConfig = { version: 1, settings: { theme: 'light' }, rooms: [] } as unknown as ExportConfig;
  vi.mocked(http.get).mockResolvedValue({ data: { config: serviceConfig } });
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true } });
  useAppearanceStore.getState().setShowStatusBarAlerts(enabled);
  const backup = JSON.parse(JSON.stringify(await exportConfig()));
  expect(backup.appearance).toEqual({ showGlobalSearch: true, showStatusBarAlerts: enabled, showLiveRoomCover: true });
  expect(backup.settings).toEqual(serviceConfig.settings);

  useAppearanceStore.getState().setShowStatusBarAlerts(!enabled);
  await importConfig(backup);
  expect(useAppearanceStore.getState().showStatusBarAlerts).toBe(enabled);
  expect(useAppearanceStore.getState().showGlobalSearch).toBe(true);
  // The imported value is also saved for the next client launch.
  const stored = JSON.parse(localStorage.getItem('live-recorder-appearance')!);
  expect(stored.state.showStatusBarAlerts).toBe(enabled);
});

it.each([true, false])('includes the preference in native file exports (%s)', async (enabled) => {
  useAppearanceStore.getState().setShowStatusBarAlerts(enabled);
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, saved: true } });
  await exportConfigToFile();
  expect(http.post).toHaveBeenCalledWith('/config/export-file', {
    mode: 'full', preferences: expect.any(Object),
    appearance: { showGlobalSearch: true, showStatusBarAlerts: enabled, showLiveRoomCover: true },
    previewShortcuts: {},
  }, { timeout: 0 });
});

it('preserves the current preference for old backups and invalid values', async () => {
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true } });
  useAppearanceStore.getState().setShowStatusBarAlerts(true);
  for (const backup of [{ version: 1 }, { appearance: {} }, { appearance: { showStatusBarAlerts: 'false' } }]) {
    await importConfig(backup as never);
    expect(useAppearanceStore.getState().showStatusBarAlerts).toBe(true);
  }
});

it('preserves the preference when the service rejects an import', async () => {
  vi.mocked(http.post).mockRejectedValue(new Error('导入失败'));
  await expect(importConfig({ appearance: { showStatusBarAlerts: true } })).rejects.toThrow('导入失败');
  expect(useAppearanceStore.getState().showStatusBarAlerts).toBe(false);
});

it.each([true, false])('round-trips cover visibility through both export paths (%s)', async (enabled) => {
  vi.mocked(http.get).mockResolvedValue({ data: { config: { version: 1 } } });
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, saved: true } });
  useAppearanceStore.getState().setShowLiveRoomCover(enabled);
  const backup = JSON.parse(JSON.stringify(await exportConfig()));
  expect(backup.appearance.showLiveRoomCover).toBe(enabled);
  await exportConfigToFile();
  expect(http.post).toHaveBeenCalledWith('/config/export-file', {
    mode: 'full', preferences: expect.any(Object),
    appearance: { showGlobalSearch: true, showStatusBarAlerts: false, showLiveRoomCover: enabled },
    previewShortcuts: {},
  }, { timeout: 0 });
  useAppearanceStore.getState().setShowLiveRoomCover(!enabled);
  await importConfig(backup);
  expect(useAppearanceStore.getState().showLiveRoomCover).toBe(enabled);
  expect(JSON.parse(localStorage.getItem('live-recorder-appearance')!).state.showLiveRoomCover).toBe(enabled);
});

it.each([true, false])('leaves cover visibility unchanged for legacy or invalid backups (%s)', async (enabled) => {
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true } });
  useAppearanceStore.getState().setShowLiveRoomCover(enabled);
  for (const backup of [{ version: 1 }, { appearance: { showStatusBarAlerts: true } }, { appearance: { showLiveRoomCover: 'false' } }]) {
    await importConfig(backup as never);
    expect(useAppearanceStore.getState().showLiveRoomCover).toBe(enabled);
  }
  vi.mocked(http.post).mockRejectedValue(new Error('导入失败'));
  await expect(importConfig({ appearance: { showLiveRoomCover: !enabled } })).rejects.toThrow('导入失败');
  expect(useAppearanceStore.getState().showLiveRoomCover).toBe(enabled);
});

it('restores custom shortcuts and cleared bindings from either export path', async () => {
  vi.mocked(http.get).mockResolvedValue({ data: { config: { version: 1 } } });
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, saved: true } });
  const { setBinding, resetAll } = usePreviewShortcutStore.getState();
  setBinding('closePreview', null);
  setBinding('screenshot', { code: 'Escape' });

  const backup = JSON.parse(JSON.stringify(await exportConfig()));
  expect(backup.previewShortcuts).toEqual({ closePreview: null, screenshot: { code: 'Escape' } });
  await exportConfigToFile();
  expect(http.post).toHaveBeenCalledWith('/config/export-file', expect.objectContaining({
    previewShortcuts: backup.previewShortcuts,
  }), { timeout: 0 });

  resetAll();
  setBinding('mark', { code: 'KeyK' });
  await importConfig(backup);
  expect(usePreviewShortcutStore.getState().overrides).toEqual(backup.previewShortcuts);
  expect(JSON.parse(localStorage.getItem('lr-preview-shortcuts')!)).toEqual(backup.previewShortcuts);
});

it('preserves local shortcuts for old, malformed, and rejected imports', async () => {
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true } });
  usePreviewShortcutStore.getState().setBinding('closePreview', null);
  for (const backup of [{ version: 1 }, { previewShortcuts: null }, { previewShortcuts: [] }, { previewShortcuts: 'invalid' }]) {
    await importConfig(backup as never);
    expect(usePreviewShortcutStore.getState().overrides).toEqual({ closePreview: null });
  }
  vi.mocked(http.post).mockRejectedValueOnce(new Error('导入失败'));
  await expect(importConfig({ previewShortcuts: {} })).rejects.toThrow('导入失败');
  expect(usePreviewShortcutStore.getState().overrides).toEqual({ closePreview: null });
});

it('uses the target platform to validate restored shortcuts and supports restoring defaults', async () => {
  vi.stubGlobal('navigator', { platform: 'Win32' });
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true } });
  await importConfig({
    previewShortcuts: {
      screenshot: { code: 'KeyK', meta: true },
      mark: { code: 'KeyG', alt: true },
      closePreview: null,
    },
  });
  expect(usePreviewShortcutStore.getState().overrides).toEqual({
    mark: { code: 'KeyG', alt: true },
    closePreview: null,
  });
  await importConfig({ previewShortcuts: {} });
  expect(usePreviewShortcutStore.getState().overrides).toEqual({});
});

it('uploads files directly and restores local preferences using the destination IDs', async () => {
  const { useWallStore } = await import('../stores/wallStore');
  const { useDanmakuPrefsStore } = await import('../stores/danmakuPrefsStore');
  const { downloadBackup } = await import('./config');
  const audio = { muted: true, volume: 0 };
  useWallStore.setState({ grid: '3x1', roomIds: ['r', null, 'r'], roomAudio: { r: audio } });
  useDanmakuPrefsStore.getState().setDensity(80);
  localStorage.setItem('lr-monitor-filters', JSON.stringify({ tagIds: ['t'], filter: '收藏' }));
  localStorage.setItem('lr-monitor-view', '列表');
  localStorage.setItem('live-recorder.recording-audio', JSON.stringify(audio));
  localStorage.setItem('lr-preview-portrait-height', '550');
  localStorage.setItem('lr-sidebar-collapsed', 'false');
  localStorage.setItem('live-recorder.recording-resume-position', 'not-portable');
  vi.mocked(http.post).mockResolvedValue({ data: new Blob() });
  await downloadBackup('config');
  const payload = vi.mocked(http.post).mock.calls[0][1] as ExportConfig;
  expect(http.post).toHaveBeenCalledWith('/config/download', expect.objectContaining({ mode: 'config' }), { responseType: 'blob', timeout: 0 });
  expect(JSON.stringify(payload)).not.toContain('not-portable');
  useAppearanceStore.getState().setShowGlobalSearch(false);
  useWallStore.setState({ grid: '2x2', roomIds: [], roomAudio: {} });
  useDanmakuPrefsStore.getState().setDensity(40);
  localStorage.removeItem('lr-monitor-view');
  localStorage.removeItem('live-recorder.recording-audio');
  localStorage.removeItem('lr-preview-portrait-height');
  localStorage.removeItem('lr-sidebar-collapsed');
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, ...payload, roomIds: { r: 'new' }, tagIds: { t: 'newTag' } } });
  const file = new File(['test'], 'backup.json.gz');
  await importConfig(file);
  expect(http.post).toHaveBeenLastCalledWith('/config/import', file, { headers: { 'Content-Type': 'application/octet-stream' }, timeout: 0 });
  expect(useAppearanceStore.getState().showGlobalSearch).toBe(true);
  expect(useWallStore.getState()).toMatchObject({ grid: '3x1', roomIds: ['new', null, 'new'], roomAudio: { new: audio } });
  expect(useDanmakuPrefsStore.getState().density).toBe(80);
  expect(JSON.parse(localStorage.getItem('lr-monitor-filters')!)).toEqual({ tagIds: ['newTag'], filter: '收藏' });
  expect(localStorage.getItem('lr-monitor-view')).toBe('列表');
  expect(localStorage.getItem('lr-preview-portrait-height')).toBe('550');
  expect(localStorage.getItem('lr-sidebar-collapsed')).toBe('false');
  expect(JSON.parse(localStorage.getItem('live-recorder.recording-audio')!)).toEqual(audio);
});

it('does not apply missing or invalid preferences or changes from rejected files', async () => {
  const { useDanmakuPrefsStore } = await import('../stores/danmakuPrefsStore');
  const file = new File(['{}'], 'old.json');
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, preferences: { danmaku: { density: -1, visible: 'no' } } } });
  await importConfig(file);
  expect(useDanmakuPrefsStore.getState()).toMatchObject({ density: 40, visible: true });
  vi.mocked(http.post).mockRejectedValueOnce(new Error('bad backup'));
  await expect(importConfig(file)).rejects.toThrow('bad backup');
  expect(useAppearanceStore.getState().showGlobalSearch).toBe(true);
});

it('restores storage and memory on quota failure and retries only the pending preferences', async () => {
  const { useWallStore } = await import('../stores/wallStore');
  const { useDanmakuPrefsStore } = await import('../stores/danmakuPrefsStore');
  useWallStore.setState({ grid: '2x2', roomIds: ['local'] });
  const savedWall = localStorage.getItem('lr-wall-store');
  const priorAppearance = localStorage.getItem('live-recorder-appearance');
  const data = {
    ok: true, importId: 'tx1', roomIds: { old: 'new' }, appearance: { showGlobalSearch: false },
    preferences: { wall: { grid: '3x1', roomIds: ['old'] }, danmaku: { density: 80 }, previewPortraitHeight: 555 },
  };
  const file = new File(['test'], 'old.json');
  vi.mocked(http.post).mockResolvedValueOnce({ data: { ...data } });
  const set = localStorage.setItem.bind(localStorage);
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key === 'lr-preview-portrait-height') throw new Error('quota');
    set(key, value);
  });
  expect(await importConfig(file)).toMatchObject({ ok: true, preferencesFailed: true });
  spy.mockRestore();
  expect(localStorage.getItem('lr-wall-store')).toBe(savedWall);
  expect(localStorage.getItem('live-recorder-appearance')).toBe(priorAppearance);
  expect(useWallStore.getState().roomIds).toEqual(['local']);
  expect(useAppearanceStore.getState().showGlobalSearch).toBe(true);
  expect(useDanmakuPrefsStore.getState().density).toBe(40);
  vi.mocked(http.post).mockResolvedValue({ data: { ...data, repeated: true } });
  await importConfig(file);
  expect(useWallStore.getState().roomIds).toEqual(['new']);
  useAppearanceStore.getState().setShowGlobalSearch(true);
  useWallStore.setState({ roomIds: ['local'] });
  await importConfig(file);
  expect(useWallStore.getState().roomIds).toEqual(['local']);
  expect(useAppearanceStore.getState().showGlobalSearch).toBe(true);
});

it('does not clear the local wall when backup room IDs cannot be resolved', async () => {
  const { useWallStore } = await import('../stores/wallStore');
  useWallStore.setState({ roomIds: ['local'] });
  vi.mocked(http.post).mockResolvedValue({ data: { ok: true, roomIds: {} } });
  const result = await importConfig({ preferences: { wall: { grid: '3x1', roomIds: ['missing'], roomAudio: {} } } });
  expect(result.preferencesFailed).toBe(true);
  expect(useWallStore.getState().roomIds).toEqual(['local']);
});
