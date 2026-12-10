import { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import { App } from "antd";
import mpegts from "mpegts.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactEventHandler,
} from "react";
import { fetchRecordingPosition, recordingFileUrl } from "../api/recordings";
import { FilePlaybackClock } from "../utils/player/filePlaybackClock";
import { NativePlaybackSeek } from "../utils/player/nativePlaybackSeek";
import {
  onRecordingResumePositionRemoved,
  saveRecordingResumePosition,
} from "../utils/player/recordingResumePosition";
import { readPref, writePref } from "../utils/prefStorage";

const RESUME_SAVE_INTERVAL_MS = 5000;

function isVolume(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function readRecordingAudio(): { volume: number; muted: boolean } {
  const saved = readPref<unknown>(LOCAL_STORAGE_KEYS.recordingAudio, null);
  if (
    saved &&
    typeof saved === "object" &&
    "volume" in saved &&
    "muted" in saved &&
    isVolume(saved.volume) &&
    typeof saved.muted === "boolean"
  ) {
    return { volume: saved.volume, muted: saved.muted };
  }
  const legacyVolume = readPref<unknown>(
    LOCAL_STORAGE_KEYS.legacyRecordingVolume,
    1,
  );
  const volume = isVolume(legacyVolume) ? legacyVolume : 1;
  return { volume, muted: volume === 0 };
}

interface RecordingPlaybackOptions {
  recordingId: string;
  platform?: string;
  filePath?: string;
  durationSeconds: number;
  initialSecond: number;
  onSeekStart: () => void;
  /** The requested start for a new source, or the final position after a native seek. */
  onSeekPosition: (second: number) => void;
}

export function useRecordingPlayback({
  recordingId,
  platform,
  filePath,
  durationSeconds,
  initialSecond,
  onSeekStart,
  onSeekPosition,
}: RecordingPlaybackOptions) {
  const { message } = App.useApp();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nativeSeekRef = useRef<NativePlaybackSeek | null>(null);
  const initialSeekApplied = useRef(false);
  const autoplayAttempted = useRef(false);
  const previewEnd = useRef<number | null>(null);
  const pendingResumePosition = useRef<number | undefined>(undefined);
  const resumePositionRemoved = useRef(false);
  const lastResumeSaveAt = useRef(0);
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(
    null,
  );
  const [nativeSeeking, setNativeSeeking] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(initialSecond);
  const [duration, setDuration] = useState(durationSeconds);
  const [rate, setRate] = useState(1);
  const [{ volume, muted }, setAudio] = useState(readRecordingAudio);
  const playbackPrefs = useRef({ volume, muted, rate });
  const [playbackError, setPlaybackError] = useState<
    "checking" | "missing" | "generic" | null
  >(null);
  const failed = playbackError !== null;

  const extension = filePath?.toLowerCase();
  const compatiblePlayback =
    platform === "youtube" && !extension?.endsWith(".flv");
  const isNative = !compatiblePlayback && !!extension?.endsWith(".mp4");
  const [playbackGeneration, setPlaybackGeneration] = useState(0);
  const [playbackStart, setPlaybackStart] = useState(
    compatiblePlayback ? initialSecond : 0,
  );
  const fileClock = useRef(
    new FilePlaybackClock(compatiblePlayback ? initialSecond : 0),
  );
  const [playbackReady, setPlaybackReady] = useState(!compatiblePlayback);
  const fileUrl =
    recordingFileUrl(recordingId) +
    (compatiblePlayback
      ? `?second=${playbackStart}&generation=${playbackGeneration}`
      : isNative
        ? "?playback=mp4"
        : "");
  const positionUnavailable =
    nativeSeeking || (compatiblePlayback && !playbackReady);

  const attachVideo = useCallback((element: HTMLVideoElement | null) => {
    nativeSeekRef.current?.dispose();
    nativeSeekRef.current = null;
    setNativeSeeking(false);
    if (element) {
      element.volume = playbackPrefs.current.volume;
      element.muted = playbackPrefs.current.muted;
      element.playbackRate = playbackPrefs.current.rate;
    }
    videoRef.current = element;
    setVideoElement(element);
  }, []);
  const getVideo = useCallback(() => videoRef.current, []);
  const hasInitialPosition = useCallback(() => initialSeekApplied.current, []);
  const flushResumePosition = useCallback(() => {
    const second = pendingResumePosition.current;
    if (second === undefined || resumePositionRemoved.current) return;
    saveRecordingResumePosition(recordingId, second);
    pendingResumePosition.current = undefined;
    lastResumeSaveAt.current = Date.now();
  }, [recordingId]);

  useEffect(() => {
    resumePositionRemoved.current = false;
    const unsubscribe = onRecordingResumePositionRemoved((removedId) => {
      if (removedId === undefined || removedId === recordingId) {
        resumePositionRemoved.current = true;
        pendingResumePosition.current = undefined;
      }
    });
    window.addEventListener("pagehide", flushResumePosition);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", flushResumePosition);
      flushResumePosition();
    };
  }, [flushResumePosition, recordingId]);

  useEffect(() => {
    playbackPrefs.current.rate = rate;
  }, [rate]);
  useEffect(() => {
    initialSeekApplied.current = false;
    autoplayAttempted.current = false;
  }, [recordingId, initialSecond, compatiblePlayback]);
  useEffect(() => {
    previewEnd.current = null;
  }, [recordingId]);

  const reportPlaybackError = useCallback(() => {
    nativeSeekRef.current?.dispose();
    setNativeSeeking(false);
    setPlaybackError((error) => error ?? "checking");
    setPlaying(false);
  }, []);

  useEffect(() => {
    if (playbackError !== "checking") return;
    const controller = new AbortController();
    const finish = (error: "missing" | "generic") => {
      if (!controller.signal.aborted) {
        setPlaybackError((current) =>
          current === "checking" ? error : current,
        );
      }
    };
    void fetch(fileUrl, {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        finish(response.status === 404 ? "missing" : "generic"),
      )
      .catch(() => finish("generic"));
    return () => controller.abort();
  }, [fileUrl, playbackError]);

  const readPosition = useCallback(() => {
    const video = videoRef.current;
    if (compatiblePlayback) return fileClock.current.read(video);
    return video &&
      video.readyState >= 2 &&
      !nativeSeekRef.current?.busy &&
      !video.seeking &&
      Number.isFinite(video.currentTime)
      ? video.currentTime
      : undefined;
  }, [compatiblePlayback]);
  const acceptsMediaEvent = useCallback(
    (video: HTMLVideoElement) =>
      video === videoRef.current &&
      (!compatiblePlayback ||
        fileClock.current.isCurrent(video, playbackGeneration)),
    [compatiblePlayback, playbackGeneration],
  );

  useEffect(() => {
    if (!compatiblePlayback) return;
    const controller = new AbortController();
    void fetchRecordingPosition(recordingId, 0, controller.signal)
      .then(({ durationSeconds }) => {
        if (
          !controller.signal.aborted &&
          Number.isFinite(durationSeconds) &&
          durationSeconds > 0
        )
          setDuration(durationSeconds);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          message.error("录像时长读取失败，请重新打开回放重试");
      });
    return () => controller.abort();
  }, [compatiblePlayback, recordingId, message]);

  useEffect(() => {
    if (isNative || !videoElement || videoElement !== videoRef.current) return;
    if (
      compatiblePlayback &&
      !fileClock.current.attach(videoElement, playbackGeneration)
    )
      return;
    let disposed = false;
    const player = mpegts.createPlayer(
      {
        type: extension?.endsWith(".ts") ? "mpegts" : "flv",
        url: fileUrl,
        isLive: false,
      },
      { enableStashBuffer: false, accurateSeek: true },
    );
    player.attachMediaElement(videoElement);
    player.on(mpegts.Events.ERROR, () => {
      if (!disposed && acceptsMediaEvent(videoElement)) reportPlaybackError();
    });
    player.load();
    return () => {
      disposed = true;
      player.destroy();
    };
  }, [
    isNative,
    fileUrl,
    extension,
    videoElement,
    compatiblePlayback,
    playbackGeneration,
    acceptsMediaEvent,
    reportPlaybackError,
  ]);

  const seekTo = (
    second: number,
    {
      mediaDuration = duration,
      play,
      remember = true,
    }: {
      mediaDuration?: number;
      play?: boolean;
      remember?: boolean;
    } = {},
  ) => {
    const video = videoRef.current;
    if (
      !video ||
      failed ||
      !Number.isFinite(second) ||
      !Number.isFinite(mediaDuration) ||
      mediaDuration <= 0
    )
      return;

    const target = Math.max(0, Math.min(mediaDuration, second));
    if (remember) {
      // A queued seek may never reach the media element if the window closes.
      initialSeekApplied.current = true;
      pendingResumePosition.current = target;
      flushResumePosition();
    }
    setCurrent(target);
    if (isNative) {
      // Reset consumers once per burst and publish the actual final position.
      if (!nativeSeekRef.current?.busy) onSeekStart();
      nativeSeekRef.current ??= new NativePlaybackSeek(video, (timedOut) => {
        setNativeSeeking(false);
        if (timedOut) message.warning("录像定位超时，可以再次拖动重试");
        if (!video.seeking && video.readyState >= 2) {
          setCurrent(video.currentTime);
          onSeekPosition(video.currentTime);
        }
      });
      setNativeSeeking(true);
      nativeSeekRef.current.request(target);
      return;
    }

    if (compatiblePlayback) {
      setPlaybackStart(target);
      setPlaybackGeneration(fileClock.current.begin(target));
      setPlaybackReady(false);
      autoplayAttempted.current = !(play ?? !video.paused);
    } else {
      video.currentTime = target;
    }
    onSeekStart();
    onSeekPosition(target);
  };

  const seek = (second: number) => {
    previewEnd.current = null;
    seekTo(second);
  };
  const playRange = (start: number, end?: number | null) => {
    seekTo(start, { play: true });
    previewEnd.current = end ?? null;
    if (!compatiblePlayback)
      void videoRef.current?.play().catch(() => undefined);
  };
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || failed) return;
    if (!video.paused) {
      video.pause();
      return;
    }
    if (video.ended || (duration > 0 && (readPosition() ?? 0) >= duration)) {
      seekTo(0, { play: true });
      if (compatiblePlayback) return;
    }
    void video.play().catch(() => undefined);
  };

  const updateDuration = (video: HTMLVideoElement) => {
    if (compatiblePlayback) {
      initialSeekApplied.current = true;
      return;
    }
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    setDuration(video.duration);
    if (!initialSeekApplied.current) {
      initialSeekApplied.current = true;
      seekTo(initialSecond, { mediaDuration: video.duration, remember: false });
    }
  };
  const onDurationChange: ReactEventHandler<HTMLVideoElement> = ({
    currentTarget,
  }) => {
    if (acceptsMediaEvent(currentTarget)) updateDuration(currentTarget);
  };
  const presentFrame = (video: HTMLVideoElement) => {
    if (!acceptsMediaEvent(video)) return false;
    if (!compatiblePlayback) return true;
    if (!fileClock.current.present(video, playbackGeneration)) return false;
    setPlaybackReady(true);
    return true;
  };
  const syncAudio = (video: HTMLVideoElement) => {
    const { volume, muted } = video;
    const previous = playbackPrefs.current;
    if (volume === previous.volume && muted === previous.muted) return;
    const audio = { volume, muted };
    playbackPrefs.current = { ...previous, ...audio };
    writePref(LOCAL_STORAGE_KEYS.recordingAudio, audio);
    setAudio(audio);
  };
  const videoProps: ComponentPropsWithRef<"video"> = {
    ref: attachVideo,
    playsInline: true,
    crossOrigin: isNative ? "anonymous" : undefined,
    src: isNative ? fileUrl : undefined,
    onPlay: ({ currentTarget }) => {
      if (!acceptsMediaEvent(currentTarget)) return;
      setPlaying(true);
      setPlaybackError(null);
    },
    onPause: ({ currentTarget }) => {
      if (acceptsMediaEvent(currentTarget)) setPlaying(false);
    },
    onEnded: ({ currentTarget }) => {
      if (acceptsMediaEvent(currentTarget)) setPlaying(false);
    },
    onTimeUpdate: ({ currentTarget: video }) => {
      if (!acceptsMediaEvent(video)) return;
      const second = readPosition();
      if (second == null) return;
      const end = previewEnd.current;
      const position = end == null ? second : Math.min(second, end);
      if (end != null && second >= end) {
        video.pause();
        video.currentTime = Math.max(0, video.currentTime - (second - end));
        previewEnd.current = null;
      }
      setCurrent(position);
      if (initialSeekApplied.current && !failed) {
        pendingResumePosition.current = position;
        if (Date.now() - lastResumeSaveAt.current >= RESUME_SAVE_INTERVAL_MS)
          flushResumePosition();
      }
    },
    onLoadedData: ({ currentTarget }) => {
      presentFrame(currentTarget);
    },
    onCanPlay: ({ currentTarget }) => {
      if (!presentFrame(currentTarget)) return;
      updateDuration(currentTarget);
      if (autoplayAttempted.current || failed) return;
      autoplayAttempted.current = true;
      void currentTarget.play().catch(() => undefined);
    },
    onLoadedMetadata: onDurationChange,
    onDurationChange,
    onRateChange: ({ currentTarget }) => {
      if (acceptsMediaEvent(currentTarget)) setRate(currentTarget.playbackRate);
    },
    onVolumeChange: ({ currentTarget }) => {
      if (acceptsMediaEvent(currentTarget)) syncAudio(currentTarget);
    },
    onError: ({ currentTarget }) => {
      if (acceptsMediaEvent(currentTarget)) reportPlaybackError();
    },
    onClick: togglePlay,
  };
  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.volume === 0) {
      video.volume = 1;
      video.muted = false;
    } else {
      video.muted = !video.muted;
    }
    syncAudio(video);
  };
  const changeVolume = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = value;
    video.muted = value === 0;
    syncAudio(video);
  };
  const changeRate = (value: number) => {
    setRate(value);
    if (videoRef.current) videoRef.current.playbackRate = value;
  };

  return {
    videoKey: compatiblePlayback ? fileUrl : recordingId,
    videoProps,
    videoElement,
    getVideo,
    hasInitialPosition,
    readPosition,
    flushResumePosition,
    seek,
    playRange,
    togglePlay,
    toggleMute,
    changeVolume,
    changeRate,
    current,
    duration,
    failed,
    playbackError,
    positionUnavailable,
    playing,
    muted,
    volume,
    rate,
  };
}
