import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import {
  resetPreviewMediaClock,
  setLiveMediaOrigin,
  readPreviewElapsed,
} from "../../utils/player/previewMediaClock";
import mpegts from "mpegts.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { previewWsUrl } from "../../api/client";
import { checkPreviewEnded } from "../../api/rooms";
import { reportError } from "../../utils/error/errorDiagnostics";
import { livePreviewConfig } from "../../utils/player/livePreviewConfig";
import { liveBufferGapTarget } from "../../utils/player/liveBufferGap";
import { prepareSeekPlayback } from "../../utils/player/prepareSeekPlayback";
import { isPlausibleSeekOffset } from "../../utils/timeline/recordingTimeline";
import { seekPlaybackConfig } from "../../utils/player/seekPlaybackConfig";
import { watchSeekPlayback } from "../../utils/player/seekPlaybackHealth";
import {
  holdVideoFrame,
  releaseVideoFrame,
  waitForVideoFrame,
} from "../../utils/player/videoFrameTransition";

import type { VideoPlayerProps } from "./types";
import {
  advancePreviewLoadProgress,
  initialPreviewLoadProgress,
} from "../../utils/player/previewLoadProgress";
import { readPref, writePref } from "../../utils/prefStorage";
type AudioPreference = { muted: boolean; volume: number };

function readAudioPreference(fallback: AudioPreference): AudioPreference {
  const saved = readPref<unknown>(LOCAL_STORAGE_KEYS.previewAudio, null);
  if (typeof saved !== "object" || saved === null) return fallback;
  const { muted, volume } = saved as Partial<AudioPreference>;
  return typeof muted === "boolean" &&
    typeof volume === "number" &&
    Number.isFinite(volume) &&
    volume >= 0 &&
    volume <= 1
    ? { muted, volume }
    : fallback;
}
const RETRY_DELAYS_MS = [1_000, 3_000, 5_000];
const STALL_TIMEOUT_MS = 12_000;
// YouTube resolves formats and starts a separate media downloader before the first
// frame. Keep that connection alive; the backend already bounds source startup.
const YOUTUBE_STARTUP_TIMEOUT_MS = 90_000;
const EVENTS = mpegts.Events as unknown as Record<
  "ERROR" | "LOADING_COMPLETE",
  Parameters<mpegts.Player["on"]>[0]
>;

export function useVideoPlayback({
  roomId,
  wall = false,
  muted = true,
  audioSettings,
  onAudioSettingsChange,
  rememberAudio = false,
  thumbnail = false,
  onPreviewError,
  platform,
  onVideoElementChange,
  onStreamAspectRatio,
  preserveFrameOnSwitch = false,
  seek = null,
  onSeekTail,
  onSeekFirstFrame,
  onSeekError,
  onLiveFirstFrame,
  onFrameReadyChange,
}: VideoPlayerProps) {
  const frameReadyRef = useRef(onFrameReadyChange);
  frameReadyRef.current = onFrameReadyChange;
  const liveFirstFrameRef = useRef(onLiveFirstFrame);
  liveFirstFrameRef.current = onLiveFirstFrame;
  // 回调随父组件刷新而变化，不代表回看源变化，不能触发销毁/重新加载。
  const seekCallbacksRef = useRef({
    onSeekTail,
    onSeekFirstFrame,
    onSeekError,
  });
  seekCallbacksRef.current = { onSeekTail, onSeekFirstFrame, onSeekError };
  const isSeeking = Boolean(seek);
  const videoRef = useRef<HTMLVideoElement>(null);
  const previewErrorRef = useRef(onPreviewError);
  previewErrorRef.current = onPreviewError;
  const transitionRef = useRef<HTMLCanvasElement>(null);
  const holdFrame = useCallback(() => {
    if (preserveFrameOnSwitch && videoRef.current && transitionRef.current)
      holdVideoFrame(videoRef.current, transitionRef.current);
  }, [preserveFrameOnSwitch]);
  const releaseFrame = useCallback(() => {
    if (transitionRef.current) releaseVideoFrame(transitionRef.current);
  }, []);
  const attachVideoRef = useCallback(
    (element: HTMLVideoElement | null) => {
      videoRef.current = element;
      onVideoElementChange?.(element);
    },
    [onVideoElementChange],
  );
  // 重连时保留同一个 video 元素，避免清空用户已调整的音量和当前画面。
  const hasEverPlayedRef = useRef(false);
  const currentRoomIdRef = useRef(roomId);
  const audioPreferenceRef = useRef({ muted, volume: 1 });
  const audioSettingsChangeRef = useRef(onAudioSettingsChange);
  audioSettingsChangeRef.current = onAudioSettingsChange;
  const temporarilyMutedRef = useRef(false);
  const [state, setState] = useState<"loading" | "playing" | "ended" | "error">(
    "loading",
  );
  const [errorMsg, setErrorMsg] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [loadProgress, setLoadProgress] = useState(initialPreviewLoadProgress);

  const syncAudioPreference = useCallback(
    (video: HTMLVideoElement) => {
      if (thumbnail) return;
      const previous = audioPreferenceRef.current;
      // Native controls can change the volume or unmute while autoplay is pending.
      if (!video.muted) temporarilyMutedRef.current = false;
      const muted = temporarilyMutedRef.current ? previous.muted : video.muted;
      const volume = video.volume;
      if (muted === previous.muted && volume === previous.volume) return;
      const preference = { muted, volume };
      audioPreferenceRef.current = preference;
      if (rememberAudio) writePref(LOCAL_STORAGE_KEYS.previewAudio, preference);
      audioSettingsChangeRef.current?.(preference);
    },
    [rememberAudio, thumbnail],
  );

  const restoreAudioPreference = useCallback(
    (video: HTMLVideoElement) => {
      if (!temporarilyMutedRef.current) return;
      syncAudioPreference(video);
      temporarilyMutedRef.current = false;
      video.muted = audioPreferenceRef.current.muted;
    },
    [syncAudioPreference],
  );

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !audioSettings || thumbnail) return;
    audioPreferenceRef.current = audioSettings;
    if (video.volume !== audioSettings.volume)
      video.volume = audioSettings.volume;
    if (!temporarilyMutedRef.current && video.muted !== audioSettings.muted)
      video.muted = audioSettings.muted;
  }, [audioSettings, thumbnail]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (rememberAudio && !thumbnail) {
      audioPreferenceRef.current = readAudioPreference(
        audioPreferenceRef.current,
      );
      video.volume = audioPreferenceRef.current.volume;
      video.muted = audioPreferenceRef.current.muted;
    }
    const rememberAudioPreference = () => syncAudioPreference(video);
    video.addEventListener("volumechange", rememberAudioPreference);
    return () => {
      video.removeEventListener("volumechange", rememberAudioPreference);
      // The media element queues volumechange and the dialog may close first.
      if (rememberAudio) syncAudioPreference(video);
    };
  }, [rememberAudio, thumbnail, syncAudioPreference]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !onStreamAspectRatio) return;
    const report = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        onStreamAspectRatio(video.videoWidth / video.videoHeight);
      }
    };
    report();
    video.addEventListener("loadedmetadata", report);
    video.addEventListener("resize", report);
    return () => {
      video.removeEventListener("loadedmetadata", report);
      video.removeEventListener("resize", report);
    };
  }, [onStreamAspectRatio]);

  useEffect(() => {
    if (isSeeking) return;
    if (currentRoomIdRef.current !== roomId) {
      currentRoomIdRef.current = roomId;
      hasEverPlayedRef.current = false;
      releaseFrame();
    }
    frameReadyRef.current?.(false);
    setState("loading");
    setErrorMsg("");
    if (!mpegts.isSupported()) {
      setState("error");
      setErrorMsg("当前环境暂时无法播放直播，请更新应用或浏览器后重试");
      if (thumbnail) previewErrorRef.current?.();
      return;
    }
    let player: mpegts.Player | null = null;
    let retry = 0;
    let switchedBeforeFrame = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let checking: AbortController | null = null;
    let checkedSinceFrame = false;
    let lastMediaTime = -1;
    let lastProgressAt = Date.now();
    let hasPlayed = false;
    let hasPresentedFrame = false;
    let startedAt = Date.now();
    let gapRecoveries = 0;
    let gapRecoveryTarget: number | null = null;
    let playingListener: (() => void) | null = null;
    let frameReadyListener: (() => void) | null = null;
    let stopWaitingForFrame: (() => void) | null = null;

    const video = videoRef.current;
    const startMutedForAutoplay = () => {
      if (!video) return;
      syncAudioPreference(video);
      temporarilyMutedRef.current = true;
      video.muted = true;
    };
    const destroyPlayer = (deferred = false) => {
      frameReadyRef.current?.(false);
      stopWaitingForFrame?.();
      stopWaitingForFrame = null;
      if (playingListener && video)
        video.removeEventListener("playing", playingListener);
      playingListener = null;
      if (frameReadyListener && video)
        video.removeEventListener("loadeddata", frameReadyListener);
      frameReadyListener = null;
      const current = player;
      if (current) holdFrame();
      player = null;
      if (video) resetPreviewMediaClock(video);
      if (deferred) queueMicrotask(() => current?.destroy());
      else current?.destroy();
    };

    const scheduleReconnect = (replacementReady = false) => {
      if (disposed || timer) return;
      destroyPlayer(true);
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      // A prepared replacement can reconnect now. Repeated switches before
      // a frame still use the normal failure budget (or stop a hover preview).
      const immediate = replacementReady && !switchedBeforeFrame;
      if (thumbnail && !immediate) {
        setState("error");
        previewErrorRef.current?.();
        return;
      }
      if (!immediate && retry >= RETRY_DELAYS_MS.length) {
        setState("error");
        setErrorMsg("预览连接连续失败，请单独重试播放器。后台录制不受影响。");
        return;
      }
      frameReadyRef.current?.(false);
      setState("loading");
      const delay = immediate ? 0 : RETRY_DELAYS_MS[retry++]!;
      if (immediate) {
        switchedBeforeFrame = true;
        setLoadProgress(initialPreviewLoadProgress);
      } else {
        setLoadProgress({
          percent: 5,
          label: `连接中断，准备重试（${retry}/${RETRY_DELAYS_MS.length}）…`,
        });
      }
      timer = setTimeout(() => {
        timer = null;
        create();
      }, delay);
    };

    const endLivePlayback = () => {
      checking?.abort();
      checking = null;
      if (timer) clearTimeout(timer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      timer = watchdogTimer = null;
      destroyPlayer(true);
      releaseFrame();
      setState("ended");
      if (thumbnail) previewErrorRef.current?.();
    };

    const handleLiveFailure = () => {
      if (disposed || timer) return;
      if (!thumbnail && !checkedSinceFrame) {
        const check = new AbortController();
        checking = check;
        checkedSinceFrame = true;
        void checkPreviewEnded(roomId, check.signal)
          .catch(() => false)
          .then((ended) => {
            if (disposed || checking !== check) return;
            checking = null;
            if (ended) endLivePlayback();
          });
      }
      // The normal retry backoff runs while the room status is being checked.
      scheduleReconnect();
    };

    function create() {
      if (disposed || !videoRef.current) return;
      destroyPlayer();
      const clockVideo = videoRef.current;
      resetPreviewMediaClock(clockVideo);
      lastMediaTime = videoRef.current.currentTime;
      lastProgressAt = Date.now();
      hasPlayed = false;
      hasPresentedFrame = false;
      startedAt = Date.now();
      gapRecoveries = 0;
      gapRecoveryTarget = null;
      setLoadProgress(initialPreviewLoadProgress);
      const reportProgress = (stage: string) => {
        if (disposed || player !== instance) return;
        setLoadProgress((current) =>
          advancePreviewLoadProgress(current, stage),
        );
      };
      const instance: mpegts.Player = mpegts.createPlayer(
        {
          type: "flv",
          url: previewWsUrl(roomId, wall),
          isLive: true,
          ...(thumbnail ? { hasAudio: false } : {}),
        },
        livePreviewConfig(
          thumbnail,
          thumbnail
            ? undefined
            : (origin) => setLiveMediaOrigin(clockVideo, origin),
          platform,
          thumbnail ? undefined : reportProgress,
          () => {
            if (player === instance && !disposed) scheduleReconnect(true);
          },
          () => {
            if (player === instance && !disposed) endLivePlayback();
          },
        ),
      );
      player = instance;
      instance.attachMediaElement(videoRef.current);
      frameReadyListener = () => {
        if (disposed || player !== instance) return;
        reportProgress("decoded");
        if (!stopWaitingForFrame) {
          stopWaitingForFrame = waitForVideoFrame(
            videoRef.current!,
            () => {
              if (disposed || player !== instance) return;
              hasPresentedFrame = true;
              lastProgressAt = Date.now();
              checking?.abort();
              checking = null;
              retry = 0;
              checkedSinceFrame = false;
              switchedBeforeFrame = false;
              hasEverPlayedRef.current = true;
              reportProgress("presented");
              setState("playing");
              releaseFrame();
              frameReadyRef.current?.(true);
              liveFirstFrameRef.current?.();
            },
            () => !disposed && player === instance,
          );
        }
      };
      playingListener = () => {
        hasPlayed = true;
        if (video) restoreAudioPreference(video);
        lastProgressAt = Date.now();
        frameReadyListener?.();
      };
      videoRef.current.addEventListener("loadeddata", frameReadyListener);
      videoRef.current.addEventListener("playing", playingListener);
      instance.on(EVENTS.ERROR, (_t, _detail) => {
        if (player !== instance || disposed) return;
        reportError(
          "live-preview",
          new Error(`播放器错误 type=${String(_t)} detail=${String(_detail)}`),
        );
        handleLiveFailure();
      });
      instance.on(EVENTS.LOADING_COMPLETE, () => {
        if (player !== instance || disposed) return;
        handleLiveFailure();
      });
      startMutedForAutoplay();
      instance.load();
      if (player !== instance || disposed) return;
      void Promise.resolve(instance.play()).catch(() => undefined);
      watchdogTimer = setInterval(() => {
        const video = videoRef.current;
        if (!video || player !== instance) return;
        // Audio/initial timestamp seeks can move the clock without a video frame.
        // Neither clock movement nor a paused autoplay attempt may mask startup failure.
        if (video.paused && hasPresentedFrame) return;
        if (hasPresentedFrame && video.currentTime > lastMediaTime + 0.01) {
          hasPlayed = true;
          lastMediaTime = video.currentTime;
          lastProgressAt = Date.now();
          retry = 0;
          if (
            gapRecoveryTarget !== null &&
            video.currentTime > gapRecoveryTarget + 0.25
          ) {
            gapRecoveries = 0;
            gapRecoveryTarget = null;
          }
          return;
        }
        const waitingMs =
          Date.now() - (hasPresentedFrame ? lastProgressAt : startedAt);
        if (waitingMs >= 2_000 && gapRecoveries < 2) {
          const target = liveBufferGapTarget(video);
          if (target !== null) {
            try {
              video.currentTime = target;
              gapRecoveryTarget = target;
              gapRecoveries += 1;
            } catch {
              // Keep the original deadline if the media element rejects a seek.
              gapRecoveries = 2;
            }
          }
        }
        const timeout =
          !hasPlayed && platform === "youtube"
            ? YOUTUBE_STARTUP_TIMEOUT_MS
            : STALL_TIMEOUT_MS;
        if (waitingMs >= timeout) {
          reportError(
            "live-preview-stall",
            new Error(
              `无帧超时 platform=${platform ?? "unknown"} played=${hasPlayed} presented=${hasPresentedFrame} readyState=${video.readyState} paused=${video.paused} currentTime=${video.currentTime} retry=${retry}`,
            ),
          );
          handleLiveFailure();
        }
      }, 2_000);
    }

    create();
    return () => {
      disposed = true;
      checking?.abort();
      if (timer) clearTimeout(timer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      destroyPlayer();
    };
  }, [
    roomId,
    wall,
    platform,
    reloadToken,
    isSeeking,
    thumbnail,
    holdFrame,
    releaseFrame,
    restoreAudioPreference,
    syncAudioPreference,
  ]);

  const seekGenRef = useRef(0);
  useEffect(() => {
    const video = videoRef.current;
    if (!seek || !video) return;
    resetPreviewMediaClock(video);
    const gen = seek.generation;
    seekGenRef.current = gen;
    let disposed = false;
    let failed = false;
    const stale = () => disposed || failed || seekGenRef.current !== gen;
    frameReadyRef.current?.(false);
    setState("loading");
    setErrorMsg("");
    const instance = mpegts.createPlayer(
      { type: "flv", url: seek.url, isLive: false },
      seekPlaybackConfig,
    );
    instance.attachMediaElement(video);
    let destroyed = false;
    const destroySeekPlayer = () => {
      if (destroyed) return;
      destroyed = true;
      try {
        instance.destroy();
      } catch (error) {
        reportError("jump-seek-destroy", error);
      }
    };
    let positioned = false;
    let stopWaitingForFrame: (() => void) | null = null;
    const elapsed = () => readPreviewElapsed(video) ?? 0;
    const fail = (reason: string) => {
      if (stale()) return;
      const second =
        positioned && hasFrame ? seek.startSecond + elapsed() : seek.second;
      failed = true;
      frameReadyRef.current?.(false);
      health.stop();
      stopPreparing();
      stopWaitingForFrame?.();
      reportError(
        "jump-seek",
        new Error(
          `${reason} gen=${gen} second=${seek.second} start=${seek.startSecond}`,
        ),
      );
      destroySeekPlayer();
      releaseFrame();
      setState("error");
      setErrorMsg("回看加载失败，请重试");
      seekCallbacksRef.current.onSeekError?.(gen, second);
    };
    let hasFrame = false;
    const health = watchSeekPlayback(video, fail, () => !stale());
    const onPlaying = () => {
      if (stale() || !positioned) return;
      restoreAudioPreference(video);
      hasEverPlayedRef.current = true;
      if (!stopWaitingForFrame) {
        stopWaitingForFrame = waitForVideoFrame(
          video,
          () => {
            hasFrame = true;
            health.presented();
            releaseFrame();
            setState("playing");
            frameReadyRef.current?.(true);
            seekCallbacksRef.current.onSeekFirstFrame?.(gen, elapsed());
          },
          () => !stale(),
        );
      }
    };
    const onEnded = () => {
      if (stale() || !positioned) return;
      seekCallbacksRef.current.onSeekTail?.();
    };
    video.addEventListener("playing", onPlaying);
    video.addEventListener("ended", onEnded);
    instance.on(EVENTS.ERROR, (_type, detail) =>
      fail(`player error: ${String(detail)}`),
    );
    const offsetPlausible = isPlausibleSeekOffset(
      seek.second,
      seek.startSecond,
    );
    if (!offsetPlausible)
      reportError(
        "jump-seek-index",
        new Error(
          `index skew gen=${gen} second=${seek.second} start=${seek.startSecond}`,
        ),
      );
    const stopPreparing = prepareSeekPlayback(
      video,
      offsetPlausible ? seek.second - seek.startSecond : 0,
      () => {
        if (stale()) return;
        elapsed();
        positioned = true;
        // 定位完成后才播放；自动播放被拦时保留原有静音重试。
        void Promise.resolve(instance.play()).catch(() => {
          if (stale()) return;
          syncAudioPreference(video);
          temporarilyMutedRef.current = true;
          video.muted = true;
          void Promise.resolve(instance.play()).catch(() =>
            fail("autoplay failed"),
          );
        });
      },
      () => !stale(),
      () => {
        reportError(
          "jump-seek-watchdog",
          new Error(`seek fallback gen=${gen} second=${seek.second}`),
        );
      },
    );
    const loadFrame = requestAnimationFrame(() => {
      if (stale()) return;
      try {
        instance.load();
      } catch (error) {
        fail(`load failed: ${String(error)}`);
      }
    });
    return () => {
      disposed = true;
      frameReadyRef.current?.(false);
      health.stop();
      cancelAnimationFrame(loadFrame);
      stopWaitingForFrame?.();
      holdFrame();
      stopPreparing();
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("ended", onEnded);
      try {
        video.pause();
      } catch {
        /* 忽略 */
      }
      destroySeekPlayer();
    };
  }, [
    seek,
    holdFrame,
    releaseFrame,
    reloadToken,
    restoreAudioPreference,
    syncAudioPreference,
  ]);

  return {
    attachVideoRef,
    transitionRef,
    state,
    setState,
    errorMsg,
    setReloadToken,
    hasEverPlayedRef,
    loadProgress,
  };
}
