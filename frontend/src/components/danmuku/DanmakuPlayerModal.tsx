import { promptRangeExport } from "../../utils/timeline/promptRangeExport";
import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Modal, Select, Typography } from "antd";
import {
  PauseOutlined,
  CaretRightOutlined,
  CloseOutlined,
  SoundOutlined,
  MutedOutlined,
} from "@ant-design/icons";
import { useRecordingPlayback } from "../../hooks/useRecordingPlayback";
import { saveRecordingScreenshot } from "../../api/screenshots";
import { useSegmentMarking } from "../../hooks/useSegmentMarking";
import { useMarkerRangeEditor } from "../../hooks/useMarkerRangeEditor";
import {
  nextRecordingMarkerLabel,
  useRecordingMarkers,
} from "../../hooks/useRecordingMarkers";
import { useSegmentExport } from "../../hooks/useSegmentExport";
import { useVideoScreenshot } from "../../hooks/useVideoScreenshot";
import { SegmentExportActions } from "../SegmentExportActions";
import { SegmentMarkActions } from "../SegmentMarkActions";
import { VideoScreenshotButton } from "../VideoScreenshotButton";
import { fetchDanmakuWindow } from "../../api/danmakuWindow";
import { DanmakuExportButton } from "./DanmakuExportButton";
import { DanmakuLayer } from "./DanmakuLayer";
import {
  useDanmakuListModal,
  useDanmakuListVisibility,
} from "./DanmakuListModalLayout";
import { topModalDialog } from "../../utils/foregroundDialog";
import { isReplayAltShortcut } from "../../utils/keyboardShortcuts";
import RecordingTrack from "../RecordingTrack";
import { MarkerNavPanel } from "../MarkerNavPanel";
import DanmakuSettings from "./DanmakuSettings";
import { fetchRecordingGaps } from "../../api/recordings";
import type { RecordingGap, RecordingMarker } from "../../types/recording";
import { useDanmakuPrefsStore } from "../../stores/danmakuPrefsStore";
import type { DanmakuGap, DanmakuMessage } from "../../types/danmaku";
import { readRecordingResumePosition } from "../../utils/player/recordingResumePosition";
import { usePreviewShortcuts } from "../preview/usePreviewShortcuts";
import { playheadShortcutSteps } from "../../constant/previewShortcutConstants";
import type { PreviewAction } from "../../utils/previewShortcuts";
import { playheadStepTarget } from "../../utils/timeline/recordingTimeline";

const replayKeyboardActive = () =>
  topModalDialog()?.classList.contains("lr-danmaku-player-modal") ?? false;
const seekSteps: Partial<Record<PreviewAction, number>> = playheadShortcutSteps;

const PLAYBACK_RATES = Array.from({ length: 11 }, (_, index) => {
  const value = 0.5 + index * 0.25;
  return { value, label: `${value}×` };
});

interface DanmakuPlayerModalProps {
  recordingId: string;
  platform?: string;
  durationSeconds?: number;
  roomId?: string;
  title: string;
  filePath?: string;
  hasDanmaku?: boolean;
  savesDanmaku?: boolean;
  initialSecond?: number;
  onClose: () => void;
}

export function DanmakuPlayerModal({
  recordingId,
  platform,
  durationSeconds = 0,
  roomId,
  title,
  filePath,
  hasDanmaku = false,
  savesDanmaku = false,
  initialSecond: requestedSecond,
  onClose,
}: DanmakuPlayerModalProps) {
  const { message } = App.useApp();
  const [initialSecond] = useState(
    () => requestedSecond ?? readRecordingResumePosition(recordingId),
  );
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadedWindowRef = useRef({ from: -1, to: -1 });
  const loadingRef = useRef(false);
  const [messages, setMessages] = useState<DanmakuMessage[]>([]);
  const [gaps, setGaps] = useState<DanmakuGap[]>([]);
  const {
    visible,
    opacity,
    density,
    fontScale,
    speedMultiplier,
    setFontScale,
    setSpeedMultiplier,
    setVisible,
    setOpacity,
    setDensity,
  } = useDanmakuPrefsStore();
  const [seekTick, setSeekTick] = useState(0);
  const { markers, markerActions } = useRecordingMarkers(recordingId, {
    mode: "playback",
  });
  const { addMarker, renameMarker, moveMarker, deleteMarker, onMarkerSaved } =
    markerActions;
  const [videoGaps, setVideoGaps] = useState<RecordingGap[]>([]);
  const [danmakuStatusText, setDanmakuStatusText] = useState("弹幕加载中");

  const reload = useCallback(
    async (atMs: number) => {
      const seq = ++loadSeqRef.current;
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;
      loadingRef.current = true;
      setDanmakuStatusText("弹幕加载中");
      const from = Math.max(0, atMs - 15_000);
      const to = atMs + 30_000;
      try {
        const data = await fetchDanmakuWindow(
          recordingId,
          from,
          to,
          controller.signal,
        );
        if (seq !== loadSeqRef.current) return;
        loadedWindowRef.current = { from, to };
        setMessages(data.messages);
        setGaps(data.gaps ?? []);
        setDanmakuStatusText(data.messages.length ? "" : "当前时段暂无弹幕");
      } catch {
        if (seq !== loadSeqRef.current) return;
        setMessages([]);
        setGaps([]);
        setDanmakuStatusText("弹幕加载失败");
      } finally {
        if (seq === loadSeqRef.current) loadingRef.current = false;
      }
    },
    [recordingId],
  );

  const cancelDanmakuLoad = useCallback(() => {
    ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    loadingRef.current = false;
  }, []);
  const resetDanmaku = useCallback(() => {
    cancelDanmakuLoad();
    setMessages([]);
    setGaps([]);
    setSeekTick((tick) => tick + 1);
  }, [cancelDanmakuLoad]);
  const loadDanmakuAt = useCallback(
    (second: number) => {
      void reload(second * 1000);
    },
    [reload],
  );
  const {
    videoKey,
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
  } = useRecordingPlayback({
    recordingId,
    platform,
    filePath,
    durationSeconds,
    initialSecond,
    onSeekStart: resetDanmaku,
    onSeekPosition: loadDanmakuAt,
  });
  const getTimeMs = useCallback(() => {
    const second = readPosition();
    return second == null ? NaN : second * 1000;
  }, [readPosition]);

  useEffect(() => {
    let cancelled = false;
    void fetchRecordingGaps(recordingId)
      .then((items) => {
        if (!cancelled) setVideoGaps(items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [recordingId]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      const at = getTimeMs();
      if (!Number.isFinite(at)) return;
      const { from, to } = loadedWindowRef.current;
      if (
        hasInitialPosition() &&
        !loadingRef.current &&
        (at < from || at > to - 10_000)
      )
        void reload(at);
    }, 500);
    return () => {
      window.clearInterval(timer);
      cancelDanmakuLoad();
    };
  }, [reload, initialSecond, getTimeMs, hasInitialPosition, cancelDanmakuLoad]);

  const [selectingRange, setSelectingRange] = useState(false);
  const rangeEditor = useMarkerRangeEditor(recordingId, changeRange);
  const editingRange = rangeEditor.range != null;
  const getPosition = useCallback(async () => {
    const second = readPosition();
    if (second == null || failed) throw new Error("画面尚未就绪");
    return second;
  }, [failed, readPosition]);
  const screenshot = useVideoScreenshot(
    videoElement,
    !failed && !positionUnavailable,
    (png) => saveRecordingScreenshot(recordingId, png),
  );
  const marking = useSegmentMarking(
    recordingId,
    markers,
    getPosition,
    onMarkerSaved,
    failed ||
      positionUnavailable ||
      duration <= 0 ||
      editingRange ||
      selectingRange,
  );
  const exports = useSegmentExport(recordingId, markers);
  function changeRange(marker: RecordingMarker, start: number, end: number) {
    return moveMarker(marker.id, start, end);
  }
  const removeMarker = async (marker: RecordingMarker) => {
    await deleteMarker(marker.id);
    rangeEditor.discardDeleted(marker);
  };
  const quickAddLabel = useCallback(() => {
    const video = getVideo();
    if (!video || video.readyState < 2 || video.seeking || failed) {
      message.error("播放位置尚未就绪，请稍后重试");
      return;
    }
    const label = nextRecordingMarkerLabel(markers);
    void getPosition()
      .then((second) => addMarker(label, second))
      .catch(() => undefined);
  }, [markers, addMarker, getPosition, getVideo, failed, message]);
  const markSegment = marking.mark;
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const action =
        event.code === "KeyP"
          ? markSegment
          : event.code === "KeyM" && !failed && duration > 0
            ? quickAddLabel
            : undefined;
      if (!action || !isReplayAltShortcut(event) || !replayKeyboardActive())
        return;
      event.preventDefault();
      void action();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [quickAddLabel, markSegment, failed, duration]);
  const seekDisabled = failed || duration <= 0;
  const shortcutAnchor = useRef<HTMLDivElement | null>(null);
  usePreviewShortcuts({
    enabled: !seekDisabled,
    anchor: shortcutAnchor,
    selectionActive: () => selectingRange || editingRange,
    run: (action) => {
      const step = seekSteps[action];
      if (step === undefined || !getVideo()) return false;
      const target = playheadStepTarget("playback", current, step, duration);
      if (typeof target !== "number" || target === current) return false;
      seek(target);
      return true;
    },
  });
  const close = () => {
    flushResumePosition();
    onClose();
  };
  const danmakuListVisibility = useDanmakuListVisibility(
    hasDanmaku || savesDanmaku ? recordingId : undefined,
  );
  const danmakuList = useDanmakuListModal({
    visibility: danmakuListVisibility,
    playerWidth: 960,
    live: false,
    onSeek: seek,
    seekDisabled,
  });
  return (
    <Modal
      open
      width={danmakuList.width}
      modalRender={danmakuList.render}
      className="lr-danmaku-player-modal"
      closable={false}
      title={
        <div className="lr-danmaku-player__title">
          <Typography.Text className="lr-text-ellipsis" strong title={title}>
            {title}
          </Typography.Text>
          <div className="lr-danmaku-player__title-actions">
            <VideoScreenshotButton {...screenshot} />
            {danmakuList.toggle}
            <Button
              type="text"
              size="small"
              icon={<CloseOutlined />}
              aria-label="关闭录像回放"
              onClick={close}
            />
          </div>
        </div>
      }
      footer={false}
      onCancel={close}
    >
      <div className="lr-danmaku-player__video" ref={shortcutAnchor}>
        {playbackError === "missing" || playbackError === "generic" ? (
          <div className="lr-danmaku-player__error" role="alert">
            {playbackError === "missing"
              ? "录像文件已被删除"
              : "视频加载失败，请关闭后重试"}
          </div>
        ) : null}
        <video
          key={videoKey}
          {...videoProps}
          style={{ width: "100%", height: "100%", display: "block" }}
        />
        <DanmakuLayer
          messages={messages}
          gaps={gaps}
          getTimeMs={getTimeMs}
          getVideo={getVideo}
          maxBullets={density}
          opacity={opacity}
          fontScale={fontScale}
          speedMultiplier={speedMultiplier}
          visible={visible}
          resetKey={seekTick}
        />
        <Button
          className="lr-danmaku-player__toggle"
          shape="circle"
          aria-label={playing ? "暂停" : "播放"}
          title={playing ? "暂停" : "播放"}
          icon={playing ? <PauseOutlined /> : <CaretRightOutlined />}
          onClick={togglePlay}
          disabled={failed}
        />
        <div
          className="lr-danmaku-player__volume"
          role="group"
          aria-label="音量控制"
        >
          <Button
            size="small"
            aria-label={muted || volume === 0 ? "取消静音" : "静音"}
            aria-pressed={muted || volume === 0}
            title={muted || volume === 0 ? "取消静音" : "静音"}
            icon={muted || volume === 0 ? <MutedOutlined /> : <SoundOutlined />}
            disabled={failed}
            onClick={toggleMute}
          />
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            aria-label="视频音量"
            aria-valuetext={`${muted ? 0 : Math.round(volume * 100)}%`}
            value={muted ? 0 : Math.round(volume * 100)}
            disabled={failed}
            onChange={(event) =>
              changeVolume(Number(event.currentTarget.value) / 100)
            }
          />
          <output>{muted ? 0 : Math.round(volume * 100)}%</output>
        </div>
      </div>
      <div className="lr-danmaku-player__panel">
        <RecordingTrack
          key={recordingId}
          onExport={(start, end) =>
            promptRangeExport(recordingId, roomId ?? "", start, end)
          }
          selectionDisabled={
            failed ||
            positionUnavailable ||
            duration <= 0 ||
            marking.saving ||
            marking.start != null
          }
          onSelectionChange={setSelectingRange}
          segmentActions={
            <SegmentMarkActions
              marking={marking}
              current={current}
              disabled={
                failed ||
                positionUnavailable ||
                duration <= 0 ||
                editingRange ||
                selectingRange
              }
            >
              <SegmentExportActions
                exports={exports}
                disabled={failed || duration <= 0 || editingRange}
              />
            </SegmentMarkActions>
          }
          temporarySegment={
            marking.start != null
              ? [marking.start, marking.end ?? current]
              : null
          }
          rangeSelection={rangeEditor.range}
          busy={rangeEditor.saving}
          onSaveRange={rangeEditor.save}
          onCancelRange={rangeEditor.cancel}
          onAdd={addMarker}
          onQuickAdd={quickAddLabel}
          onEdit={async (id, text) => {
            if (markers.some((marker) => marker.id === id))
              await renameMarker(id, text);
          }}
          onMove={async (id, positionSeconds, endPositionSeconds) => {
            if (markers.some((marker) => marker.id === id))
              await moveMarker(id, positionSeconds, endPositionSeconds);
          }}
          onDelete={async (id) => {
            const marker = markers.find((m) => m.id === id);
            if (marker) await removeMarker(marker);
          }}
          elapsedSeconds={duration}
          markers={markers}
          editable
          gaps={videoGaps}
          mode="playback"
          previewMode="history"
          previewSecond={current}
          previewLoading={positionUnavailable}
          quickAddDisabled={failed || positionUnavailable || duration <= 0}
          getMarkerPosition={getPosition}
          seekDisabled={seekDisabled}
          externalPlayheadKeyboard
          toolbar={
            <>
              <span className="lr-danmaku-player__section-title">播放进度</span>
              <div className="lr-danmaku-player__rate">
                <span>播放倍速</span>
                <Select
                  size="small"
                  aria-label="播放倍速"
                  value={rate}
                  options={PLAYBACK_RATES}
                  onChange={changeRate}
                />
              </div>
            </>
          }
          onSeekCommit={(target) => {
            if (typeof target === "number") seek(target);
          }}
        >
          <MarkerNavPanel
            key={recordingId}
            markers={markers}
            pendingSegment={
              marking.start != null
                ? {
                    start: marking.start,
                    text: marking.text,
                    saving: marking.saving,
                    onEdit: marking.rename,
                    onDelete: marking.cancel,
                  }
                : undefined
            }
            gaps={videoGaps}
            currentSecond={current}
            duration={duration}
            liveMode={false}
            blockedReason={
              failed
                ? "录像播放失败，暂不可定位"
                : duration <= 0
                  ? "录像加载中"
                  : undefined
            }
            onSeek={seek}
            onEdit={(marker, text) => renameMarker(marker.id, text)}
            onRangeEdit={changeRange}
            onAdjustRange={
              marking.start != null || marking.saving
                ? undefined
                : rangeEditor.begin
            }
            onDelete={removeMarker}
            onPreview={(marker) =>
              playRange(marker.positionSeconds, marker.endPositionSeconds)
            }
            onExport={(marker) => exports.submit([marker.id])}
            selectingSegments={exports.selecting}
            selectedSegmentIds={exports.selectedSet}
            onSelectSegment={exports.select}
            exportBusy={exports.busy}
          />
        </RecordingTrack>
        <DanmakuSettings
          visible={visible}
          opacity={opacity}
          fontScale={fontScale}
          speedMultiplier={speedMultiplier}
          density={density}
          statusText={danmakuStatusText}
          onVisibleChange={setVisible}
          onOpacityChange={setOpacity}
          onDensityChange={setDensity}
          onFontScaleChange={setFontScale}
          onSpeedMultiplierChange={setSpeedMultiplier}
          actions={
            hasDanmaku ? (
              <DanmakuExportButton
                recordingId={recordingId}
                filePath={filePath}
                fallbackName={title}
                disabled={seekDisabled}
                getExportSettings={() => {
                  const video = getVideo();
                  if (!video || duration <= 0) return;
                  return {
                    durationMs: Math.floor(duration * 1000),
                    width: video.videoWidth || 1920,
                    height: video.videoHeight || 1080,
                    opacity,
                    density,
                  };
                }}
              />
            ) : undefined
          }
        />
      </div>
    </Modal>
  );
}
