import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { VideoPlayerProps } from "./types";

const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => void)[],
  ready: null as (() => void) | null,
  frame: null as (() => void) | null,
  players: [] as { load: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; attachMediaElement: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }[],
}));
vi.mock("react", () => {
  const changed = (a: unknown[] | undefined, b: unknown[]) => !a || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  return {
    useRef: (value: unknown) => h.slots[h.cursor++] ??= { current: value },
    useState: (value: unknown) => {
      const i = h.cursor++;
      if (!(i in h.slots)) h.slots[i] = value;
      return [h.slots[i], (next: unknown) => { h.slots[i] = typeof next === 'function' ? next(h.slots[i]) : next; }];
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const i = h.cursor++;
      const old = h.slots[i] as { fn: unknown; deps: unknown[] } | undefined;
      if (!old || changed(old.deps, deps)) h.slots[i] = { fn, deps };
      return (h.slots[i] as { fn: unknown }).fn;
    },
    useEffect: (fn: () => (() => void) | undefined, deps: unknown[]) => {
      const i = h.cursor++;
      const old = h.slots[i] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (changed(old?.deps, deps)) h.effects.push(() => {
        old?.cleanup?.();
        h.slots[i] = { deps, cleanup: fn() };
      });
    },
  };
});
vi.mock("mpegts.js", () => ({ default: {
  isSupported: () => true,
  Events: { ERROR: "error", LOADING_COMPLETE: "complete" },
  createPlayer: vi.fn(() => {
    const player = { load: vi.fn(), play: vi.fn().mockResolvedValue(undefined), destroy: vi.fn(), attachMediaElement: vi.fn(), on: vi.fn() };
    h.players.push(player);
    return player;
  }),
} }));
vi.mock("../../api/client", () => ({ previewWsUrl: vi.fn() }));
vi.mock("../../api/rooms", () => ({ checkPreviewEnded: vi.fn().mockResolvedValue(false) }));
vi.mock("../../utils/error/errorDiagnostics", () => ({ reportError: vi.fn() }));
vi.mock("../../utils/player/livePreviewConfig", () => ({ livePreviewConfig: vi.fn() }));
vi.mock("../../utils/player/previewMediaClock", () => ({ resetPreviewMediaClock: vi.fn(), setLiveMediaOrigin: vi.fn(), readPreviewElapsed: () => 1.25 }));
vi.mock("../../utils/player/prepareSeekPlayback", () => ({ prepareSeekPlayback: (_video: unknown, _offset: unknown, ready: () => void) => {
  h.ready = ready;
  return vi.fn();
} }));
vi.mock("../../utils/player/seekPlaybackHealth", () => ({ watchSeekPlayback: () => ({ stop: vi.fn(), presented: vi.fn() }) }));
vi.mock("../../utils/player/videoFrameTransition", () => ({ holdVideoFrame: vi.fn(), releaseVideoFrame: vi.fn(), waitForVideoFrame: (_video: unknown, frame: () => void) => {
  h.frame = frame;
  return vi.fn();
} }));
import { useVideoPlayback } from "./useVideoPlayback";
import { livePreviewConfig } from "../../utils/player/livePreviewConfig";
import { checkPreviewEnded } from "../../api/rooms";

function render(props: VideoPlayerProps, video: HTMLVideoElement) {
  h.cursor = 0;
  // React is mocked above; this helper drives the simulated hook lifecycle.
  // oxlint-disable-next-line react-hooks/rules-of-hooks
  const result = useVideoPlayback(props);
  result.attachVideoRef(video);
  h.effects.splice(0).forEach((effect) => effect());
  return result;
}
beforeEach(() => {
  h.slots = [];
  h.effects = [];
  h.players = [];
  h.ready = h.frame = null;
  vi.mocked(checkPreviewEnded).mockReset().mockResolvedValue(false);
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { fn(); return 1; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});
afterEach(() => {
  for (const slot of h.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("live startup watchdog", () => {
  const liveVideo = () => Object.assign(new EventTarget(), {
    pause: vi.fn(), currentTime: 0, paused: false, muted: true, volume: 1,
  }) as unknown as HTMLVideoElement;

  it('reports real loading stages and completes only after the first frame is presented', () => {
    const video = liveVideo();
    const frameReady = vi.fn();
    const props = { roomId: 'progress-room', platform: 'youtube' as const, onFrameReadyChange: frameReady };
    render(props, video);
    expect(frameReady).toHaveBeenLastCalledWith(false);
    const progress = vi.mocked(livePreviewConfig).mock.calls.at(-1)![3]!;
    progress('stream_url_ready');
    expect(render(props, video).loadProgress.percent).toBe(45);
    progress('receiving_media'); progress('youtube_manifests_ready');
    expect(render(props, video).loadProgress.percent).toBe(90);
    video.dispatchEvent(new Event('loadeddata'));
    let result = render(props, video);
    expect(result.state).toBe('loading');
    expect(result.loadProgress.percent).toBe(95);
    expect(result.hasEverPlayedRef.current).toBe(false);
    expect(frameReady).toHaveBeenLastCalledWith(false);
    h.frame?.();
    result = render(props, video);
    expect(result.state).toBe('playing');
    expect(result.loadProgress.percent).toBe(100);
    expect(result.hasEverPlayedRef.current).toBe(true);
    expect(frameReady).toHaveBeenLastCalledWith(true);
  });

  it('resets progress for a retry and ignores callbacks from the retired player', async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    render({ roomId: 'retry-progress', platform: 'youtube' }, video);
    const progress = vi.mocked(livePreviewConfig).mock.calls.at(-1)![3]!;
    progress('receiving_media');
    const error = h.players[0].on.mock.calls.find(args => args[0] === 'error')![1] as () => void;
    error();
    await vi.advanceTimersByTimeAsync(0);
    progress('decoded');
    let result = render({ roomId: 'retry-progress', platform: 'youtube' }, video);
    expect(result.loadProgress.percent).toBe(5);
    expect(result.loadProgress.label).toContain('重试');
    await vi.advanceTimersByTimeAsync(1000);
    progress('presented');
    result = render({ roomId: 'retry-progress', platform: 'youtube' }, video);
    expect(result.loadProgress.percent).toBe(5);
    expect(result.state).toBe('loading');
  });

  it("ends without a status request or a retry after a definitive stream message", async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    const props = { roomId: "offline-room", platform: "douyin" as const };
    render(props, video);
    vi.mocked(livePreviewConfig).mock.calls.at(-1)![5]!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render(props, video).state).toBe("ended");
    expect(h.players).toHaveLength(1);
    expect(checkPreviewEnded).not.toHaveBeenCalled();
  });

  it("rechecks once when playback times out and skips retries if the room has ended", async () => {
    vi.useFakeTimers();
    vi.mocked(checkPreviewEnded).mockResolvedValue(true);
    const video = liveVideo();
    const props = { roomId: "stale-live", platform: "bilibili" as const };
    render(props, video);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkPreviewEnded).toHaveBeenCalledOnce();
    expect(render(props, video).state).toBe("ended");
    expect(h.players).toHaveLength(1);
  });

  it.each([false, true])("keeps the retry responsive during a slow check (recovered=%s)", async (recovered) => {
    vi.useFakeTimers();
    let confirm!: (ended: boolean) => void;
    vi.mocked(checkPreviewEnded).mockReturnValue(new Promise(resolve => { confirm = resolve; }));
    const video = liveVideo();
    const props = { roomId: "slow-check", platform: "bilibili" as const };
    render(props, video);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(h.players).toHaveLength(2);
    if (recovered) {
      video.dispatchEvent(new Event("loadeddata"));
      h.frame?.();
    }
    confirm(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(render(props, video).state).toBe(recovered ? "playing" : "ended");
    expect(checkPreviewEnded).toHaveBeenCalledOnce();
  });

  it('immediately joins a prepared stream once and backs off if it switches again before a frame', async () => {
    vi.useFakeTimers();
    render({ roomId: 'switch', platform: 'bilibili' }, liveVideo());
    const replace = () => vi.mocked(livePreviewConfig).mock.calls.at(-1)![4]!;
    const first = replace();
    first();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.players).toHaveLength(2);
    first();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.players).toHaveLength(2);
    replace()();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.players).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.players).toHaveLength(3);
  });

  it.each([false, true])("keeps YouTube startup connected beyond 12 seconds (thumbnail=%s), then bounds it", async (thumbnail) => {
    vi.useFakeTimers();
    render({ roomId: "youtube-room", platform: "youtube", thumbnail }, liveVideo());
    expect(livePreviewConfig).toHaveBeenLastCalledWith(thumbnail, thumbnail ? undefined : expect.any(Function), 'youtube', thumbnail ? undefined : expect.any(Function), expect.any(Function), expect.any(Function));
    const first = h.players[0];
    await vi.advanceTimersByTimeAsync(28_000);
    expect(first.destroy).not.toHaveBeenCalled();
    expect(h.players).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(62_000);
    expect(first.destroy).toHaveBeenCalledOnce();
  });

  it("still reconnects a stalled YouTube stream 12 seconds after playback", async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    render({ roomId: "youtube-room", platform: "youtube" }, video);
    await vi.advanceTimersByTimeAsync(28_000);
    video.dispatchEvent(new Event("playing"));
    h.frame?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.players[0].destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.players[0].destroy).toHaveBeenCalledOnce();
  });

  it("preserves the 12 second startup watchdog for existing platforms", async () => {
    vi.useFakeTimers();
    render({ roomId: "douyin-room", platform: "douyin" }, liveVideo());
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.players[0].destroy).toHaveBeenCalledOnce();
  });

  it.each(['bilibili', 'douyin', 'xiaohongshu', 'youtube'] as const)(
    '%s reconnects when the clock advances but no frame is presented, and bounds retries', async (platform) => {
      vi.useFakeTimers();
      const video = liveVideo();
      const props = { roomId: 'no-video-frame', platform };
      render(props, video);
      // Repeated playing events and an advancing audio clock used to reset both
      // the timeout and retry count forever, while the loading overlay stayed up.
      const clock = setInterval(() => {
        video.currentTime += 1;
        video.dispatchEvent(new Event('playing'));
      }, 1000);
      await vi.advanceTimersByTimeAsync(60_000);
      clearInterval(clock);
      expect(h.players).toHaveLength(4);
      expect(checkPreviewEnded).toHaveBeenCalledOnce();
      expect(h.players.every(player => player.destroy.mock.calls.length === 1)).toBe(true);
      expect(render(props, video).state).toBe('error');
    },
  );

  it('does not treat a paused startup attempt as a user pause', async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    render({ roomId: 'paused-startup', platform: 'bilibili' }, video);
    video.dispatchEvent(new Event('playing'));
    Object.assign(video, { paused: true });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.players[0].destroy).toHaveBeenCalledOnce();
  });

  it('respects a user pause after a frame has been presented', async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    render({ roomId: 'paused-playback', platform: 'bilibili' }, video);
    video.dispatchEvent(new Event('playing'));
    h.frame?.();
    Object.assign(video, { paused: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.players[0].destroy).not.toHaveBeenCalled();
  });

  it('bridges a small buffered gap before reconnecting, but keeps the first-frame deadline', async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    Object.assign(video, { readyState: 2, seeking: false, ended: false,
      buffered: { length: 1, start: () => 0.1, end: () => 3 },
    });
    render({ roomId: 'buffer-gap', platform: 'bilibili' }, video);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(video.currentTime).toBeCloseTo(0.15);
    expect(h.players[0].destroy).not.toHaveBeenCalled();
    // A seek itself is not evidence of a decoded/presented frame.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.players[0].destroy).toHaveBeenCalledOnce();
  });

  it('does not skip a buffer gap while the viewer has paused', async () => {
    vi.useFakeTimers();
    const video = liveVideo();
    Object.assign(video, { readyState: 2, seeking: false, ended: false,
      buffered: { length: 1, start: () => 0.1, end: () => 3 },
    });
    render({ roomId: 'paused-buffer-gap', platform: 'bilibili' }, video);
    video.dispatchEvent(new Event('playing'));
    h.frame?.();
    Object.assign(video, { paused: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(video.currentTime).toBe(0);
    expect(h.players[0].destroy).not.toHaveBeenCalled();
  });
});
describe("seek player lifecycle", () => {
  it("does not restart during parent clock refreshes and reports the first frame to the latest callback", () => {
    const video = Object.assign(new EventTarget(), { pause: vi.fn(), currentTime: 0, muted: true, volume: 1 }) as unknown as HTMLVideoElement;
    const seek = { recordingId: "r", url: "/seek", generation: 1, second: 10, startSecond: 9 };
    const oldFrame = vi.fn();
    render({ roomId: "room", seek, onSeekTail: vi.fn(), onSeekFirstFrame: oldFrame, onSeekError: vi.fn() }, video);
    const firstPlayer = h.players[0];
    const frameReady = vi.fn();
    const latestFrame = vi.fn();
    const latestTail = vi.fn();
    for (let i = 0; i < 5; i++) render({ roomId: "room", seek, onFrameReadyChange: frameReady, onSeekTail: latestTail, onSeekFirstFrame: latestFrame, onSeekError: vi.fn() }, video);
    expect(h.players).toHaveLength(1);
    expect(firstPlayer.destroy).not.toHaveBeenCalled();
    h.ready?.();
    video.dispatchEvent(new Event("playing"));
    expect(frameReady).not.toHaveBeenCalledWith(true);
    h.frame?.();
    expect(frameReady).toHaveBeenLastCalledWith(true);
    expect(latestFrame).toHaveBeenCalledWith(1, 1.25);
    expect(oldFrame).not.toHaveBeenCalled();
    video.dispatchEvent(new Event("ended"));
    expect(latestTail).toHaveBeenCalledOnce();
    render({ roomId: "room", onFrameReadyChange: frameReady, seek: { ...seek, generation: 2, url: "/seek2" } }, video);
    expect(firstPlayer.destroy).toHaveBeenCalledOnce();
    expect(frameReady).toHaveBeenLastCalledWith(false);
    expect(h.players).toHaveLength(2);
  });
});


describe("preview audio preference", () => {
  const key = "live-recorder.preview-audio";
  const videoElement = () => Object.assign(new EventTarget(), {
    pause: vi.fn(), currentTime: 0, paused: false, muted: true, volume: 1,
  }) as unknown as HTMLVideoElement;
  const unmount = () => {
    for (const slot of h.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
    h.slots = [];
  };
  let storage: Map<string, string>;
  let setItem: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    storage = new Map();
    setItem = vi.fn((name: string, value: string) => storage.set(name, value));
    vi.stubGlobal("window", { localStorage: {
      getItem: (name: string) => storage.get(name) ?? null, setItem,
    } });
  });

  it.each([false, true])("restores volume and muted=%s after closing and reopening", (muted) => {
    const first = videoElement();
    render({ roomId: "first", rememberAudio: true }, first);
    first.dispatchEvent(new Event("playing"));
    first.volume = 0.37;
    first.muted = muted;
    first.dispatchEvent(new Event("volumechange"));
    unmount();
    const reopened = videoElement();
    render({ roomId: "second", rememberAudio: true }, reopened);
    expect(reopened.muted).toBe(true); // Temporary autoplay mute.
    reopened.dispatchEvent(new Event("volumechange"));
    expect(JSON.parse(storage.get(key)!)).toEqual({ volume: 0.37, muted });
    reopened.dispatchEvent(new Event("playing"));
    expect(reopened.volume).toBe(0.37);
    expect(reopened.muted).toBe(muted);
  });

  it.each([true, false])("saves a mute button change to %s even if the preview closes before volumechange", (muted) => {
    storage.set(key, JSON.stringify({ volume: 0.37, muted: !muted }));
    const first = videoElement();
    render({ roomId: "first", rememberAudio: true }, first);
    first.dispatchEvent(new Event("playing"));
    expect(first.muted).toBe(!muted);
    first.muted = muted;
    unmount();

    const reopened = videoElement();
    render({ roomId: "second", rememberAudio: true }, reopened);
    reopened.dispatchEvent(new Event("playing"));
    expect(reopened.muted).toBe(muted);
    expect(reopened.volume).toBe(0.37);
  });

  it("keeps native unmute and mute clicks during autoplay startup", () => {
    storage.set(key, JSON.stringify({ volume: 0.37, muted: false }));
    const video = videoElement();
    render({ roomId: "room", rememberAudio: true }, video);
    expect(video.muted).toBe(true);

    video.muted = false;
    video.dispatchEvent(new Event("volumechange"));
    video.muted = true;
    video.dispatchEvent(new Event("volumechange"));
    video.dispatchEvent(new Event("playing"));

    expect(video.muted).toBe(true);
    expect(JSON.parse(storage.get(key)!)).toEqual({ volume: 0.37, muted: true });
  });

  it("saves a volume change during startup without persisting the autoplay mute", () => {
    storage.set(key, JSON.stringify({ volume: 0.37, muted: false }));
    const video = videoElement();
    render({ roomId: "room", rememberAudio: true }, video);
    video.volume = 0.2;
    video.dispatchEvent(new Event("volumechange"));
    video.dispatchEvent(new Event("playing"));

    expect(video.muted).toBe(false);
    expect(video.volume).toBe(0.2);
    expect(JSON.parse(storage.get(key)!)).toEqual({ volume: 0.2, muted: false });
  });

  it("ignores thumbnail and wall audio changes", () => {
    storage.set(key, JSON.stringify({ volume: 0.4, muted: false }));
    for (const props of [{ thumbnail: true, rememberAudio: true }, {}]) {
      const video = videoElement();
      render({ roomId: "room", ...props }, video);
      video.dispatchEvent(new Event("playing"));
      expect(video.muted).toBe(true);
      video.dispatchEvent(new Event("volumechange"));
      unmount();
    }
    expect(setItem).not.toHaveBeenCalled();
  });

  it("reports wall playback changes without reporting the temporary autoplay mute", () => {
    const video = videoElement();
    const onAudioSettingsChange = vi.fn();
    const props = { roomId: "wall", wall: true, onAudioSettingsChange };
    render({ ...props, audioSettings: { muted: false, volume: 1 } }, video);
    expect(video.muted).toBe(true);
    video.dispatchEvent(new Event("volumechange"));
    expect(onAudioSettingsChange).not.toHaveBeenCalled();

    video.dispatchEvent(new Event("playing"));
    expect(video.muted).toBe(false);
    video.volume = 0.25;
    video.dispatchEvent(new Event("volumechange"));
    expect(onAudioSettingsChange).toHaveBeenLastCalledWith({ muted: false, volume: 0.25 });

    render({ ...props, audioSettings: { muted: true, volume: 0.25 } }, video);
    expect(video.muted).toBe(true);
    expect(h.players).toHaveLength(1);
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each(["invalid json", '{"volume":2,"muted":false}', '{"volume":0.4}'])
    ("uses the initial default for invalid storage: %s", (saved) => {
      storage.set(key, saved);
      const video = videoElement();
      render({ roomId: "room", rememberAudio: true }, video);
      video.dispatchEvent(new Event("playing"));
      expect(video.volume).toBe(1);
      expect(video.muted).toBe(true);
    });

  it("keeps playback working when storage is unavailable", () => {
    vi.stubGlobal("window", { get localStorage() { throw new Error("unavailable"); } });
    const video = videoElement();
    expect(() => render({ roomId: "room", rememberAudio: true }, video)).not.toThrow();
    video.dispatchEvent(new Event("playing"));
    video.volume = 0;
    expect(() => video.dispatchEvent(new Event("volumechange"))).not.toThrow();
  });
});
