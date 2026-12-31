import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0, effects: [] as Array<() => void>,
  players: [] as Array<{ destroy: ReturnType<typeof vi.fn>; error?: () => void }>,
  message: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  confirm: vi.fn(),
  markSegment: vi.fn(),
  submitSegments: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: unknown) => {
    const i = h.cursor++;
    if (!(i in h.slots)) h.slots[i] = typeof value === 'function' ? value() : value;
    return [h.slots[i], (next: unknown) => { h.slots[i] = typeof next === 'function' ? next(h.slots[i]) : next; }];
  },
  useRef: (value: unknown) => h.slots[h.cursor++] ??= { current: value },
  useLayoutEffect: (fn: () => void) => fn(),
  useCallback: (fn: unknown, deps: unknown[]) => {
    const i = h.cursor++;
    const old = h.slots[i] as { fn: unknown; deps: unknown[] } | undefined;
    if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) h.slots[i] = { fn, deps };
    return (h.slots[i] as { fn: unknown }).fn;
  },
  useEffect: (fn: () => (() => void) | undefined, deps: unknown[]) => {
    const i = h.cursor++;
    const old = h.slots[i] as { deps: unknown[]; cleanup?: () => void } | undefined;
    if (!old || deps.some((v, n) => !Object.is(v, old.deps[n]))) h.effects.push(() => {
      old?.cleanup?.(); h.slots[i] = { deps, cleanup: fn() };
    });
  },
}));
vi.mock('antd', () => ({ App: { useApp: () => ({ message: h.message, modal: { confirm: h.confirm } }) }, Button: 'button', Modal: 'modal', Popover: 'popover', Select: 'select', Space: 'space', Typography: { Text: 'text' } }));
vi.mock('@ant-design/icons', () => ({ PauseOutlined: 'pause', CaretRightOutlined: 'play', CloseOutlined: 'close', ExportOutlined: 'export', SoundOutlined: 'sound', MutedOutlined: 'mute' }));
vi.mock('mpegts.js', () => ({ default: {
  Events: { ERROR: 'error' },
  createPlayer: () => {
    const player = { destroy: vi.fn(), error: undefined as undefined | (() => void),
      attachMediaElement: vi.fn(), load: vi.fn(), on: (_event: string, error: () => void) => { player.error = error; } };
    h.players.push(player); return player;
  },
} }));
vi.mock('../../api/recordings', () => ({
  recordingFileUrl: () => '/file', fetchRecordingPosition: vi.fn(),
  fetchRecordingMarkers: vi.fn(async () => []), fetchRecordingGaps: async () => [],
  createRecordingMarker: vi.fn(), deleteRecordingMarker: vi.fn(), updateRecordingMarker: vi.fn(),
}));
vi.mock('../../api/danmakuWindow', () => ({ fetchDanmakuWindow: vi.fn(async () => ({ messages: [], gaps: [] })) }));
vi.mock('../../api/danmaku', async original => ({
  ...await original<typeof import('../../api/danmaku')>(),
  exportDanmaku: vi.fn(),
}));
vi.mock('../../api/screenshots', () => ({ saveRecordingScreenshot: vi.fn() }));
vi.mock('../../utils/player/captureVideoFrame', async original => ({
  ...await original<typeof import('../../utils/player/captureVideoFrame')>(),
  captureVideoFrame: vi.fn(),
}));
vi.mock('../DirectoryPicker', () => ({ default: 'directory-picker' }));
vi.mock('../../utils/timeline/promptRangeExport', () => ({ promptRangeExport: vi.fn() }));
vi.mock('../../hooks/useSegmentMarking', () => ({ useSegmentMarking: () => ({ start: null, mark: h.markSegment }) }));
vi.mock('../../hooks/useSegmentExport', () => ({ useSegmentExport: () => ({ submit: h.submitSegments }) }));
vi.mock('../../stores/danmakuPrefsStore', () => ({ useDanmakuPrefsStore: () => ({ visible: true, opacity: 1, density: 100, fontScale: 1, speedMultiplier: 1 }) }));
vi.mock('../SegmentExportActions', () => ({ SegmentExportActions: 'export-actions' }));
vi.mock('../SegmentMarkActions', () => ({ SegmentMarkActions: 'mark-actions' }));
vi.mock('./DanmakuLayer', () => ({ DanmakuLayer: 'danmaku' }));
vi.mock('./DanmakuListModalLayout', () => ({
  useDanmakuListVisibility: () => ({}),
  useDanmakuListModal: ({ playerWidth }: { playerWidth: number }) => ({ width: playerWidth }),
}));
vi.mock('../RecordingTrack', () => ({ default: 'track' }));
vi.mock('../MarkerNavPanel', () => ({ MarkerNavPanel: 'markers' }));
vi.mock('./DanmakuSettings', () => ({ default: 'settings' }));
vi.mock('../VideoScreenshotButton', () => ({ VideoScreenshotButton: 'screenshot' }));
import { DanmakuPlayerModal } from './DanmakuPlayerModal';
import { DanmakuExportButton } from './DanmakuExportButton';
import { createRecordingMarker, fetchRecordingMarkers, fetchRecordingPosition, updateRecordingMarker } from '../../api/recordings';
import { saveRecordingScreenshot } from '../../api/screenshots';
import { captureVideoFrame } from '../../utils/player/captureVideoFrame';
import { readRecordingResumePosition, removeRecordingResumePosition } from '../../utils/player/recordingResumePosition';
import { fetchDanmakuWindow } from '../../api/danmakuWindow';
import { exportDanmaku } from '../../api/danmaku';
import { ApiError } from '../../types/error';
import { usePreviewShortcutStore } from '../../stores/previewShortcutStore';
import type { RecordingMarker } from '../../types/recording';

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap(child => isValidElement<Record<string, unknown>>(child)
    ? [child, ...elements(child.props.children as ReactNode)] : []);
}
const props = { recordingId: 'rec', platform: 'youtube', filePath: 'original.mkv', title: 'Live', durationSeconds: 999, onClose: vi.fn() };
function render(overrides: Partial<Parameters<typeof DanmakuPlayerModal>[0]> = {}) {
  h.cursor = 0; h.effects = [];
  const tree = elements(DanmakuPlayerModal({ ...props, ...overrides }));
  const header = elements(tree[0].props.title as ReactNode);
  const exportButton = header.find(el => el.type === 'settings')?.props.actions;
  const exportControls = isValidElement<Parameters<typeof DanmakuExportButton>[0]>(exportButton)
    && exportButton.type === DanmakuExportButton
    ? elements(DanmakuExportButton(exportButton.props))
    : [];
  h.effects.splice(0).forEach(effect => effect());
  return {
    video: tree.find(el => el.type === 'video')!,
    shortcutAnchor: tree.find(el => el.props.className === 'lr-danmaku-player__video')!.props.ref as { current: HTMLElement },
    close: header.find(el => el.props['aria-label'] === '关闭录像回放')!.props.onClick as () => void,
    mute: tree.find(el => el.type === 'button' && typeof el.props['aria-pressed'] === 'boolean' &&
      (el.props['aria-label'] === '静音' || el.props['aria-label'] === '取消静音'))!.props as unknown as {
      'aria-pressed': boolean;
      onClick: () => void;
    },
    volume: tree.find(el => el.props['aria-label'] === '视频音量')!.props as unknown as {
      value: number;
      onChange: (event: { currentTarget: { value: string } }) => void;
    },
    screenshot: header.find(el => el.type === 'screenshot')!.props as unknown as {
      enabled: boolean; takeScreenshot: () => Promise<void>;
    },
    track: tree.find(el => el.type === 'track')!.props as unknown as {
      heatmapId?: string;
      elapsedSeconds: number; previewSecond: number; previewLoading: boolean; quickAddDisabled: boolean;
      onSeekCommit: (second: number) => void; getMarkerPosition: () => Promise<number>;
      rangeSelection: [number, number] | null; busy: boolean;
      onSaveRange: (start: number, end: number) => Promise<void>;
      markers: RecordingMarker[];
      onAdd: (text: string, second: number) => Promise<void>;
    },
    danmaku: tree.find(el => el.type === 'danmaku')!.props as unknown as { getTimeMs: () => number },
    markers: tree.find(el => el.type === 'markers')!.props as unknown as {
      onPreview: (marker: { positionSeconds: number; endPositionSeconds: number }) => void;
      onAdjustRange: (marker: RecordingMarker) => void;
      onExport: (marker: RecordingMarker) => Promise<void>;
    },
    failed: tree.some(el => el.props.role === 'alert'),
    errorText: tree.find(el => el.props.role === 'alert')?.props.children,
    formatMenu: exportControls.find(el => el.type === 'popover'),
    picker: exportControls.find(el => el.type === 'directory-picker'),
  };
}
const video = () => Object.assign(new EventTarget(), {
  readyState: 2, videoWidth: 640, videoHeight: 360,
  seeking: false, currentTime: 1, paused: true, ended: false, duration: 20,
  buffered: { length: 1, start: () => 1 }, volume: 1, muted: false, playbackRate: 1,
  play: vi.fn().mockResolvedValue(undefined), pause: vi.fn(),
}) as unknown as HTMLVideoElement;
function mount(tree: ReturnType<typeof render>, element: HTMLVideoElement) {
  (tree.video.props.ref as (element: HTMLVideoElement) => void)(element);
  return render();
}
function event(tree: ReturnType<typeof render>, name: string, element: HTMLVideoElement) {
  (tree.video.props[name] as (event: { currentTarget: HTMLVideoElement }) => void)({ currentTarget: element });
}
beforeEach(() => {
  h.slots = []; h.players = []; vi.clearAllMocks();
  vi.useFakeTimers(); vi.stubGlobal('window', { setInterval, clearInterval, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.mocked(fetchRecordingPosition).mockResolvedValue({ durationSeconds: 300, positionSeconds: 300, previewOffsetSeconds: null });
});
afterEach(() => {
  unmount();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

function unmount() {
  for (const slot of h.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
  h.slots = [];
}

describe('recording resume', () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    Object.assign(window, { localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
  });

  it('restores the last committed native seek even if it was queued when the player closed', () => {
    const overrides = { platform: 'bilibili', filePath: 'recording.mp4' };
    const element = video();
    const tree = render(overrides);
    (tree.video.props.ref as (element: HTMLVideoElement) => void)(element);
    const attached = render(overrides);
    event(attached, 'onLoadedMetadata', element);
    element.dispatchEvent(new Event('seeked'));
    render(overrides).track.onSeekCommit(4);
    render(overrides).track.onSeekCommit(16);
    expect(element.currentTime).toBe(4);
    event(attached, 'onTimeUpdate', element);
    tree.close();
    (tree.video.props.ref as (element: null) => void)(null);
    unmount();

    const reopenedVideo = video();
    const reopened = render(overrides);
    (reopened.video.props.ref as (element: HTMLVideoElement) => void)(reopenedVideo);
    event(render(overrides), 'onLoadedMetadata', reopenedVideo);
    expect(reopenedVideo.currentTime).toBe(16);
  });

  it('saves subsequent playback on close and gives explicit markers precedence over it', () => {
    const element = video();
    const tree = mount(render(), element);
    event(tree, 'onCanPlay', element);
    event(tree, 'onTimeUpdate', element);
    element.currentTime = 14.5;
    event(tree, 'onTimeUpdate', element);
    tree.close();
    expect(props.onClose).toHaveBeenCalledOnce();
    unmount();

    expect(render().track.previewSecond).toBe(13.5);
    unmount();
    expect(render({ recordingId: 'other' }).track.previewSecond).toBe(0);
    for (const initialSecond of [0, 5]) {
      unmount();
      expect(render({ initialSecond }).track.previewSecond).toBe(initialSecond);
    }
    unmount();
    expect(render().track.previewSecond).toBe(13.5);
  });

  it('does not recreate deleted progress while the player is still open', () => {
    const element = video();
    const tree = mount(render(), element);
    event(tree, 'onCanPlay', element);
    element.currentTime = 12;
    event(tree, 'onTimeUpdate', element);
    expect(readRecordingResumePosition(props.recordingId)).toBe(11);
    element.currentTime = 14;
    event(tree, 'onTimeUpdate', element);

    removeRecordingResumePosition(props.recordingId);
    element.currentTime = 16;
    event(tree, 'onTimeUpdate', element);
    tree.track.onSeekCommit(70);
    tree.close();
    unmount();

    expect(readRecordingResumePosition(props.recordingId)).toBe(0);
  });
});

it('persists mute button clicks across reopen and keeps the previous volume', () => {
  const storage = new Map([['live-recorder.recording-volume', '0.35']]);
  Object.assign(window, { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  for (const muted of [false, true, false]) {
    const player = render();
    const element = video();
    (player.video.props.ref as (element: HTMLVideoElement) => void)(element);
    expect(player.mute['aria-pressed']).toBe(muted);
    expect(player.volume.value).toBe(muted ? 0 : 35);
    expect(element.muted).toBe(muted);
    expect(element.volume).toBe(0.35);
    player.mute.onClick();
    expect(element.muted).toBe(!muted);
    unmount();
  }
});

it.each([35, 0])('restores %i%% volume when opening another recording', (percent) => {
  const storage = new Map<string, string>();
  Object.assign(window, { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  const firstVideo = video();
  const player = mount(render(), firstVideo);
  expect(player.volume.value).toBe(100);
  player.volume.onChange({ currentTarget: { value: String(percent) } });
  expect(firstVideo.volume).toBe(percent / 100);

  unmount();
  const nextPlayer = render({ recordingId: 'other', platform: 'bilibili', filePath: 'next.mp4' });
  const nextVideo = video();
  (nextPlayer.video.props.ref as (element: HTMLVideoElement) => void)(nextVideo);
  expect(nextPlayer.volume.value).toBe(percent);
  expect(nextVideo.volume).toBe(percent / 100);
});

it('submits only the segment exported from the recording history list', async () => {
  const marker: RecordingMarker = {
    id: 'segment', recordingId: props.recordingId, text: '片段 1',
    positionSeconds: 10, endPositionSeconds: 20, createdAt: '', updatedAt: '',
  };

  await render().markers.onExport(marker);

  expect(h.submitSegments).toHaveBeenCalledExactlyOnceWith([marker.id]);
});

it('keeps the range open after a failed save and closes it after a successful retry', async () => {
  const marker: RecordingMarker = {
    id: 'segment', recordingId: props.recordingId, text: '片段 1',
    positionSeconds: 10, endPositionSeconds: 20, createdAt: '', updatedAt: '',
  };
  const patch = { positionSeconds: 12, endPositionSeconds: 18 };
  vi.mocked(updateRecordingMarker)
    .mockRejectedValueOnce(new Error('save failed'))
    .mockResolvedValueOnce({ ...marker, ...patch });

  render().markers.onAdjustRange(marker);
  const { track } = render();
  const firstSave = track.onSaveRange(12, 18);
  expect(render().track.busy).toBe(true);
  await track.onSaveRange(12, 18);
  expect(updateRecordingMarker).toHaveBeenCalledTimes(1);
  await firstSave;

  const retry = render().track;
  expect(retry.busy).toBe(false);
  expect(retry.rangeSelection).toEqual([10, 20]);
  expect(h.message.error).toHaveBeenCalledWith('标记保存失败');
  await retry.onSaveRange(12, 18);
  expect(updateRecordingMarker).toHaveBeenLastCalledWith(props.recordingId, marker.id, patch);
  expect(render().track.rangeSelection).toBeNull();
});

it('keeps marker loads and saves scoped to the recording that started them', async () => {
  const oldMarker: RecordingMarker = {
    id: 'old', recordingId: props.recordingId, text: '旧录像', positionSeconds: 5,
    createdAt: '', updatedAt: '',
  };
  const currentMarker = { ...oldMarker, id: 'new', recordingId: 'other' };
  let finishOldLoad!: (items: RecordingMarker[]) => void;
  let finishOldSave!: (marker: RecordingMarker) => void;
  vi.mocked(fetchRecordingMarkers)
    .mockImplementationOnce(() => new Promise((resolve) => { finishOldLoad = resolve; }))
    .mockResolvedValueOnce([currentMarker]);
  vi.mocked(createRecordingMarker)
    .mockImplementationOnce(() => new Promise((resolve) => { finishOldSave = resolve; }));
  const oldSave = render().track.onAdd(oldMarker.text, oldMarker.positionSeconds);
  render({ recordingId: currentMarker.recordingId });
  finishOldLoad([oldMarker]);
  finishOldSave(oldMarker);
  await oldSave;

  expect(createRecordingMarker).toHaveBeenCalledWith(props.recordingId, oldMarker.text, 5);
  expect(render({ recordingId: currentMarker.recordingId }).track.markers).toEqual([currentMarker]);
  expect(fetchRecordingMarkers).toHaveBeenCalledTimes(2);
});

it('dispatches both fixed replay shortcuts with Shift through one listener', async () => {
  const contains = vi.fn(() => true);
  const dialog = {
    closest: () => null,
    getClientRects: () => [{}],
    classList: { contains },
  };
  vi.stubGlobal('document', { querySelectorAll: () => [dialog] });
  const overrides = { platform: 'bilibili', filePath: 'recording.mp4' };
  const element = video();
  const initial = render(overrides);
  (initial.video.props.ref as (element: HTMLVideoElement) => void)(element);
  const attached = render(overrides);
  event(attached, 'onTimeUpdate', element);
  render(overrides);
  vi.mocked(createRecordingMarker).mockResolvedValue({
    id: 'mark', recordingId: 'rec', positionSeconds: 1, text: '标记 1', createdAt: '', updatedAt: '',
  });

  const listeners = vi.mocked(window.addEventListener).mock.calls.filter(([type, , capture]) => type === 'keydown' && !capture);
  const removedListeners = vi.mocked(window.removeEventListener).mock.calls.filter(([type, , capture]) => type === 'keydown' && !capture);
  expect(listeners.length - removedListeners.length).toBe(1);
  const keydown = listeners.at(-1)?.[1] as (event: KeyboardEvent) => void;
  const press = (code: string, isComposing = false) => keydown({
    code, isComposing, altKey: true, shiftKey: true, target: null,
    getModifierState: () => false, preventDefault: vi.fn(),
  } as unknown as KeyboardEvent);
  press('KeyP');
  press('KeyP', true);
  contains.mockReturnValueOnce(false);
  press('KeyP');
  press('KeyM');
  await Promise.resolve();
  expect(h.markSegment).toHaveBeenCalledOnce();
  expect(createRecordingMarker).toHaveBeenCalledExactlyOnceWith('rec', '标记 1', 1);
});

it('seeks the replay playhead with the default and customized bindings', () => {
  class Target {
    closest() { return null; }
  }
  const dialog = { closest: () => null, getClientRects: () => [{}], contains: () => true };
  vi.stubGlobal('Element', Target);
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelectorAll: (selector: string) => selector.includes('aria-modal') ? [dialog] : [],
  });
  const overrides = { platform: 'bilibili', filePath: 'recording.mp4', durationSeconds: 20 };
  const element = video();
  element.currentTime = 10;
  const initial = render(overrides);
  initial.shortcutAnchor.current = { closest: () => dialog } as unknown as HTMLElement;
  (initial.video.props.ref as (element: HTMLVideoElement) => void)(element);
  event(render(overrides), 'onTimeUpdate', element);
  render(overrides);

  const keydown = vi.mocked(window.addEventListener).mock.calls
    .find(([type, , capture]) => type === 'keydown' && capture)?.[1] as EventListener;
  const press = (code: string, shiftKey = false) => {
    const event = {
      code, shiftKey, target: new Target(), getModifierState: () => false,
      preventDefault: vi.fn(), stopPropagation: vi.fn(),
    };
    keydown(event as unknown as KeyboardEvent);
    element.dispatchEvent(new Event('seeked'));
    render(overrides);
    return event.preventDefault.mock.calls.length > 0;
  };
  expect(press('ArrowRight')).toBe(true);
  expect(element.currentTime).toBe(11);
  expect(press('ArrowLeft')).toBe(true);
  expect(element.currentTime).toBe(10);
  expect(press('ArrowRight', true)).toBe(true);
  expect(element.currentTime).toBe(15);
  expect(press('ArrowLeft', true)).toBe(true);
  expect(element.currentTime).toBe(10);

  const store = usePreviewShortcutStore.getState();
  try {
    expect(store.setBinding('seekForward', { code: 'KeyK' })).toBeUndefined();
    expect(press('ArrowRight')).toBe(false);
    expect(press('KeyK')).toBe(true);
    expect(element.currentTime).toBe(11);
  } finally {
    store.resetAll();
  }
});

it.each([true, false])('preselects the recording folder and filename and handles replacement choice %s', async (replace) => {
  const overrides = { platform: 'bilibili', filePath: 'D:\\录像\\直播.第1段.mp4', hasDanmaku: true };
  const element = video();
  const initial = render(overrides);
  (initial.video.props.ref as (element: HTMLVideoElement) => void)(element);
  const attached = render(overrides);
  event(attached, 'onTimeUpdate', element);
  const menu = render(overrides).formatMenu!;
  const choices = elements(menu.props.content as ReactNode).filter(el => el.type === 'button');
  expect(choices.map(choice => choice.props.children)).toEqual(['ASS', 'SRT', 'XML']);
  (choices[2].props.onClick as () => void)();
  const picker = render(overrides).picker!;
  expect(picker.props.initialPath).toBe('D:\\录像\\');
  expect(picker.props.saveFile).toEqual({ defaultName: '直播.第1段', extension: 'xml' });
  expect(exportDanmaku).not.toHaveBeenCalled();

  vi.mocked(exportDanmaku).mockRejectedValueOnce(new ApiError({
    code: 'DANMAKU_EXPORT_FILE_EXISTS', message: '文件已存在', occurredAt: '', retryable: false,
  }));
  vi.mocked(exportDanmaku).mockResolvedValue({ path: 'D:\\共享\\弹幕.xml', count: 1 });
  h.confirm.mockResolvedValueOnce(replace);
  const onPick = picker.props.onPick as (directory: string, fileName: string) => void;
  onPick('D:\\共享', '弹幕');
  await vi.advanceTimersByTimeAsync(0);
  const expected = { directory: 'D:\\共享', fileName: '弹幕', format: 'xml' };
  expect(exportDanmaku).toHaveBeenNthCalledWith(1, 'rec', expect.objectContaining(expected));
  expect(h.confirm).toHaveBeenCalledOnce();
  expect(exportDanmaku).toHaveBeenCalledTimes(replace ? 2 : 1);
  if (replace) {
    expect(exportDanmaku).toHaveBeenNthCalledWith(2, 'rec', expect.objectContaining({ ...expected, overwrite: true }));
  }
});

describe('history playback errors', () => {
  it.each([
    ['recording.mp4', 404, '录像文件已被删除'],
    ['recording.flv', 404, '录像文件已被删除'],
    ['recording.mp4', 200, '视频加载失败，请关闭后重试'],
    ['recording.mp4', 500, '视频加载失败，请关闭后重试'],
  ])('shows the appropriate playback error for %s after HEAD returns %s', async (filePath, status, errorText) => {
    const fetchFile = vi.fn().mockResolvedValue({ status });
    vi.stubGlobal('fetch', fetchFile);
    const overrides = { platform: 'bilibili', filePath };
    const element = video();
    const tree = render(overrides);
    (tree.video.props.ref as (element: HTMLVideoElement) => void)(element);
    const attached = render(overrides);
    if (filePath.endsWith('.mp4')) event(attached, 'onError', element);
    else h.players[0].error?.();
    render(overrides);
    await Promise.resolve();
    expect(render(overrides).errorText).toBe(errorText);
    const url = filePath.endsWith('.mp4') ? '/file?playback=mp4' : '/file';
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: 'HEAD' }));
  });
});

describe('history playback screenshots', () => {
  it('loads native MP4 with CORS so its frames can be exported from canvas', () => {
    const tree = render({ platform: 'bilibili', filePath: 'recording.mp4' });
    expect(tree.video.props.crossOrigin).toBe('anonymous');
    expect(tree.video.props.src).toBe('/file?playback=mp4');
  });

  it('keeps only the last queued native seek and loads danmaku at the final position', async () => {
    const overrides = { platform: 'bilibili', filePath: 'recording.mp4' };
    const element = video();
    const initial = render(overrides);
    (initial.video.props.ref as (element: HTMLVideoElement) => void)(element);
    const attached = render(overrides);
    event(attached, 'onLoadedMetadata', element);
    element.dispatchEvent(new Event('seeked'));
    await Promise.resolve();
    const tree = render(overrides);
    tree.track.onSeekCommit(4);
    tree.track.onSeekCommit(16);
    tree.track.onSeekCommit(8);

    expect(element.currentTime).toBe(4);
    expect(render(overrides).track.previewSecond).toBe(8);
    await expect(tree.track.getMarkerPosition()).rejects.toThrow('画面尚未就绪');
    element.dispatchEvent(new Event('seeked'));
    vi.advanceTimersByTime(80);
    expect(element.currentTime).toBe(8);

    // The intermediate landing has no effect on the timeline or overlays.
    element.currentTime = 4;
    element.dispatchEvent(new Event('seeked'));
    expect(render(overrides).track.previewLoading).toBe(true);
    element.currentTime = 8;
    element.dispatchEvent(new Event('seeked'));
    await expect(tree.track.getMarkerPosition()).resolves.toBe(8);
    expect(render(overrides).track.previewLoading).toBe(false);
    expect(vi.mocked(fetchDanmakuWindow).mock.calls.map((call) => call[2])).toEqual([30_000, 38_000]);
    expect(element.play).not.toHaveBeenCalled();
    expect(element.pause).not.toHaveBeenCalled();
  });

  it('releases a stalled native seek and allows a new target', () => {
    const overrides = { platform: 'bilibili', filePath: 'recording.mp4' };
    const element = video();
    const tree = render(overrides);
    (tree.video.props.ref as (element: HTMLVideoElement) => void)(element);
    render(overrides).track.onSeekCommit(4);
    vi.advanceTimersByTime(3000);
    expect(h.message.warning).toHaveBeenCalledOnce();
    expect(render(overrides).track.previewLoading).toBe(false);
    render(overrides).track.onSeekCommit(8);
    expect(element.currentTime).toBe(8);
    (tree.video.props.ref as (element: HTMLVideoElement | null) => void)(null);
    vi.advanceTimersByTime(3000);
    expect(h.message.warning).toHaveBeenCalledOnce();
  });

  it('captures the displayed frame from the new source and saves it to the current recording', async () => {
    const png = new Blob(['png'], { type: 'image/png' });
    vi.mocked(captureVideoFrame).mockResolvedValue(png);
    vi.mocked(saveRecordingScreenshot).mockResolvedValue({ filePath: '/recordings/截图/frame.png' });
    const oldVideo = video();
    let tree = mount(render(), oldVideo);
    expect(tree.screenshot.enabled).toBe(false);
    event(tree, 'onCanPlay', oldVideo);
    tree = render();
    expect(tree.screenshot.enabled).toBe(true);
    tree.track.onSeekCommit(120);
    tree = render();
    expect(tree.screenshot.enabled).toBe(false);
    await tree.screenshot.takeScreenshot();
    expect(captureVideoFrame).not.toHaveBeenCalled();

    const newVideo = video();
    tree = mount(tree, newVideo);
    event(tree, 'onCanPlay', newVideo);
    tree = render();
    expect(tree.screenshot.enabled).toBe(true);
    await tree.screenshot.takeScreenshot();
    expect(captureVideoFrame).toHaveBeenCalledExactlyOnceWith(newVideo);
    expect(saveRecordingScreenshot).toHaveBeenCalledExactlyOnceWith(props.recordingId, png);
  });
});

describe('YouTube history playback source transitions', () => {
  it('uses file duration and rejects retired frames/errors/marker positions across a seek', async () => {
    const oldVideo = video();
    let tree = mount(render(), oldVideo);
    const oldPlayer = h.players[0];
    await Promise.resolve();
    event(tree, 'onCanPlay', oldVideo);
    tree = render();
    expect(tree.track.elapsedSeconds).toBe(300); // neither wall-time hint 999 nor stream duration 20
    expect(await tree.track.getMarkerPosition()).toBe(0);
    oldVideo.volume = 0.4; oldVideo.muted = true; oldVideo.playbackRate = 1.5;
    event(tree, 'onVolumeChange', oldVideo);
    event(tree, 'onRateChange', oldVideo);
    tree = render();
    const oldTree = tree;
    tree.track.onSeekCommit(120);
    await expect(oldTree.track.getMarkerPosition()).rejects.toThrow('画面尚未就绪');
    oldPlayer.error?.(); // The old element is still mounted while React switches sources.
    event(oldTree, 'onError', oldVideo);
    tree = render();
    expect(tree.track.quickAddDisabled).toBe(true);
    expect(tree.failed).toBe(false);
    const newVideo = video();
    tree = mount(tree, newVideo);
    expect([newVideo.volume, newVideo.muted, newVideo.playbackRate]).toEqual([0.4, true, 1.5]);
    oldPlayer.error?.();
    event(oldTree, 'onCanPlay', oldVideo);
    event(tree, 'onCanPlay', newVideo);
    newVideo.currentTime = 3;
    event(tree, 'onTimeUpdate', newVideo);
    tree = render();
    expect(tree.failed).toBe(false);
    expect(tree.track.quickAddDisabled).toBe(false);
    expect(tree.track.previewSecond).toBe(122);
    expect(await tree.track.getMarkerPosition()).toBe(122);
    expect(tree.danmaku.getTimeMs()).toBe(122000);
    expect(newVideo.play).not.toHaveBeenCalled(); // manual seek preserves pause
  });
  it('starts a selected segment on the new source even when the previous video was paused', () => {
    const oldVideo = video();
    let tree = mount(render(), oldVideo);
    event(tree, 'onCanPlay', oldVideo);
    tree = render();
    tree.markers.onPreview({ positionSeconds: 60, endPositionSeconds: 65 });
    tree = render();
    const newVideo = video();
    tree = mount(tree, newVideo);
    event(tree, 'onCanPlay', newVideo);
    expect(newVideo.play).toHaveBeenCalledOnce();
    newVideo.currentTime = 7;
    event(tree, 'onTimeUpdate', newVideo);
    expect(newVideo.pause).toHaveBeenCalledOnce();
    expect(render().track.previewSecond).toBe(65);
  });
});

it('uses saved history for heat even after the current room policy changes', () => {
  expect(render({ hasDanmaku: true, savesDanmaku: false }).track.heatmapId).toBe(props.recordingId);
  expect(render({ hasDanmaku: false, savesDanmaku: true }).track.heatmapId).toBeUndefined();
});
