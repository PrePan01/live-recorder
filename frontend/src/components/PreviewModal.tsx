/**
 * 直播观看弹窗
 */
import { useRecordingMediaRange } from "../hooks/useRecordingMediaRange";
import { useRecordingMediaPosition } from "../hooks/useRecordingMediaPosition";
import type { RecordingMarker } from "../types/recording";
import { playbackClock } from "../utils/player/playbackClock";
import { roomSavesDanmaku } from "../utils/room/roomDanmaku";
import {
  CloseOutlined,
  CommentOutlined,
  CompressOutlined,
  VideoCameraAddOutlined,
} from "@ant-design/icons";
import {
  Button,
  Modal,
  Popconfirm,
  Popover,
  Space,
  Tooltip,
  Typography,
} from "antd";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { disableHighlightBuffer } from "../api/rooms";
import { fetchPreviewDanmakuListPage } from "../api/danmaku";
import { createRecordingPreviewListReader } from "../api/danmakuListSession";
import { savePreviewScreenshot } from "../api/screenshots";
import { useVideoScreenshot } from "../hooks/useVideoScreenshot";
import {
  danmakuStateText,
  selectDanmakuStatus,
  useDanmakuStore,
} from "../stores/danmakuStore";
import { useSettingsStore } from "../stores/settingsStore";
import { usePreviewShortcutStore } from "../stores/previewShortcutStore";
import type { Room } from "../types/room";
import { shortcutTitle } from "../utils/keyboardShortcuts";
import { previewBinding } from "../utils/previewShortcuts";
import { DanmakuLayer } from "./danmuku/DanmakuLayer";
import {
  useDanmakuListModal,
  useDanmakuListVisibility,
} from "./danmuku/DanmakuListModalLayout";
import DanmakuSettings from "./danmuku/DanmakuSettings";
import { QualityLight } from "./QualityLight";
import RecordingStopIcon from "./RecordingStopIcon";
import VideoPlayer from "./VideoPlayer";

import { HighlightActions } from "./preview/HighlightActions";
import { PreviewRecordingTrack, type PreviewTrackControls } from "./preview/PreviewRecordingTrack";
import { usePreviewDanmaku } from "./preview/usePreviewDanmaku";
import { usePreviewHighlights } from "./preview/usePreviewHighlights";
import { usePreviewLayout } from "./preview/usePreviewLayout";
import { usePreviewMarkers } from "./preview/usePreviewMarkers";
import { usePreviewRecording } from "./preview/usePreviewRecording";
import { usePreviewSeek } from "./preview/usePreviewSeek";
import { usePreviewShortcuts } from "./preview/usePreviewShortcuts";
import { VideoScreenshotButton } from "./VideoScreenshotButton";

export default function PreviewModal({
  room,
  onClose,
  defaultWidth,
  enableHighlights = true,
}: {
  room: Room;
  onClose: () => void;
  defaultWidth?: number;
  enableHighlights?: boolean;
}) {
  const playerPortalId = useId();
  const shortcutOverrides = usePreviewShortcutStore((state) => state.overrides);
  const shortcutAnchor = useRef<HTMLDivElement>(null);
  const trackControls = useRef<PreviewTrackControls>(null);
  const [stopConfirmationRoom, setStopConfirmationRoom] = useState<string>();
  const [screenshotFrameReady, setScreenshotFrameReady] = useState(false);
  const [previewVideo, setPreviewVideo] = useState<HTMLVideoElement | null>(
    null,
  );
  const {
    live,
    recording,
    onAir,
    busy,
    actingAction,
    activeRecordingId,
    activeRecordingRef,
    displayedTrack,
    trackClosing,
    recentStop,
    handleStart,
    handleStop,
  } = usePreviewRecording(room);
  const streamTitle = live.currentStreamTitle?.trim();
  const recordingDanmakuStatus = useDanmakuStore((state) =>
    selectDanmakuStatus(state, activeRecordingId),
  );
  const globalDanmakuEnabled = useSettingsStore(
    (state) => state.settings?.danmaku?.enabled ?? false,
  );
  const savesDanmaku = roomSavesDanmaku(live, globalDanmakuEnabled);
  const previewCacheEnabled = savesDanmaku && !recording;
  const [cacheLeaseRoomId, setCacheLeaseRoomId] = useState<
    string | undefined
  >();
  if (
    cacheLeaseRoomId !== room.id &&
    (previewCacheEnabled || cacheLeaseRoomId !== undefined)
  ) {
    setCacheLeaseRoomId(previewCacheEnabled ? room.id : undefined);
  }
  const keepCacheLease = previewCacheEnabled || cacheLeaseRoomId === room.id;
  const listId = previewCacheEnabled
    ? `preview:${room.id}`
    : recording && (savesDanmaku || recordingDanmakuStatus?.since)
      ? activeRecordingId
      : undefined;
  const danmakuListVisibility = useDanmakuListVisibility(listId);
  const mediaClock = useRecordingMediaRange(
    activeRecordingId ?? displayedTrack?.id,
    previewVideo,
    room.platform === "youtube" && recording,
  );
  const trackElapsedSeconds = mediaClock.durationSeconds;
  const {
    pictureInPicture,
    setPictureInPicture,
    picturePosition,
    previewPlayerBounds,
    previewPlayerVisible,
    setPreviewPlayerSlot,
    streamRatio,
    streamRatioReady,
    handleStreamAspectRatio,
    modalWidth,
    modalHeight,
    trackWidth,
    videoBox,
    pictureBox,
    portrait,
    trackRevealRef,
    setTrackCollapsed,
    enterPictureInPicture,
    onPictureMouseDown,
    onPictureClick,
    onHandleDown,
  } = usePreviewLayout(
    defaultWidth,
    displayedTrack,
    danmakuListVisibility.showPanel,
  );
  const highlights = usePreviewHighlights(
    room,
    recording,
    onAir,
    enableHighlights,
  );
  const { highlightEnabled } = highlights;
  const {
    seekPlayback,
    seekActualStart,
    seekIndexState,
    displayPreview,
    setDisplayPreview,
    previewFrameGenerationRef,
    requestedPlaybackRef,
    lastSeekCommitRef,
    handleSeekIntent,
    handleSeekCommit,
    handleSeekTail,
    handleSeekError,
    handleSeekRetry,
    handleSeekFirstFrame,
  } = usePreviewSeek(
    room.id,
    activeRecordingId,
    trackElapsedSeconds,
    previewVideo,
  );
  const {
    danmakuVisible,
    danmakuOpacity,
    danmakuDensity,
    danmakuFontScale,
    danmakuSpeedMultiplier,
    setDanmakuVisible,
    setDanmakuOpacity,
    setDanmakuDensity,
    setDanmakuFontScale,
    setDanmakuSpeedMultiplier,
    liveDanmaku,
    danmakuMessages,
    danmakuGaps,
    trackGaps,
    streamHealth,
    displayedDanmakuStatus,
    getDanmakuTimeMs,
  } = usePreviewDanmaku(
    room.id,
    activeRecordingId,
    seekPlayback,
    previewVideo,
    previewFrameGenerationRef,
    recordingDanmakuStatus,
    keepCacheLease,
  );
  const screenshot = useVideoScreenshot(
    previewVideo,
    screenshotFrameReady && !displayPreview.loading,
    (png) =>
      savePreviewScreenshot(
        room.id,
        png,
        seekPlayback?.recordingId ?? activeRecordingId ?? displayedTrack?.id,
      ),
  );
  const media = useRecordingMediaPosition(
    activeRecordingId,
    previewVideo,
    displayPreview,
    seekPlayback,
    mediaClock,
    previewFrameGenerationRef,
  );
  const { markers, addingMarker, markerActions, quickAddMarker } =
    usePreviewMarkers(
      room,
      live,
      activeRecordingId,
      activeRecordingRef,
      displayPreview,
      trackClosing,
      trackElapsedSeconds,
      media.getPosition,
      displayedTrack?.id,
    );
  const segmentPreviewEnd = useRef<number | null>(null);
  const segmentPreviewActive = useRef(false);
  const seekManually = (target: number | "live", indicatorSecond?: number) => {
    segmentPreviewEnd.current = null;
    segmentPreviewActive.current = false;
    handleSeekCommit(target, indicatorSecond);
  };
  const previewDanmakuLease = liveDanmaku.lease;
  const readPage = useMemo(() => {
    if (!previewDanmakuLease) return previewCacheEnabled ? null : undefined;
    const readCachePage = (cursor: string, signal: AbortSignal) =>
      fetchPreviewDanmakuListPage(
        room.id,
        previewDanmakuLease.token,
        cursor,
        signal,
      );
    if (previewCacheEnabled) return readCachePage;
    return listId && keepCacheLease
      ? createRecordingPreviewListReader(listId, readCachePage)
      : undefined;
  }, [
    previewDanmakuLease,
    room.id,
    previewCacheEnabled,
    keepCacheLease,
    listId,
  ]);
  const danmakuList = useDanmakuListModal({
    visibility: danmakuListVisibility,
    suspended: pictureInPicture,
    playerWidth: modalWidth,
    live: true,
    onSeek: seekManually,
    seekDisabled: previewCacheEnabled,
    readPage,
    previewOnly: previewCacheEnabled,
    centerPlayer: portrait,
    toggleTitle: shortcutTitle("弹幕列表", previewBinding(shortcutOverrides, "toggleDanmaku")),
  });
  const previewSegment = (marker: RecordingMarker) => {
    handleSeekCommit(marker.positionSeconds);
    segmentPreviewEnd.current = marker.endPositionSeconds ?? null;
    segmentPreviewActive.current = true;
    void previewVideo?.play().catch(() => undefined);
  };
  useEffect(() => {
    if (
      displayPreview.mode === "history" &&
      !displayPreview.loading &&
      segmentPreviewEnd.current != null &&
      displayPreview.second != null &&
      displayPreview.second >= segmentPreviewEnd.current
    ) {
      previewVideo?.pause();
      segmentPreviewEnd.current = null;
    }
  }, [displayPreview, previewVideo]);
  useEffect(() => {
    segmentPreviewEnd.current = null;
    segmentPreviewActive.current = false;
  }, [activeRecordingId]);
  const resetLiveDanmakuTime = liveDanmaku.resetTime;
  const handleLiveFirstFrame = useCallback(() => {
    if (requestedPlaybackRef.current) return;
    const lastCommit = lastSeekCommitRef.current;
    if (typeof lastCommit?.target === "number") return;
    lastSeekCommitRef.current = null;
    resetLiveDanmakuTime();
    setDisplayPreview({ mode: "live" });
    try {
      performance.measure("lr-seek:to-live-first-frame", "lr-seek:to-live");
    } catch {
      /* 无切直播打点时静默 */
    }
  }, [
    requestedPlaybackRef,
    lastSeekCommitRef,
    resetLiveDanmakuTime,
    setDisplayPreview,
  ]);

  const handleClose = () => {
    if (enableHighlights)
      void disableHighlightBuffer(room.id).catch(() => undefined);
    onClose();
  };
  const handlePictureInPicture = () => {
    if (!danmakuListVisibility.open) danmakuListVisibility.finishExit();
    enterPictureInPicture();
  };
  const canStart = !recording && onAir && !busy && !recentStop;
  const canStop = recording && !busy;
  const confirmationOpen = canStop && !pictureInPicture && stopConfirmationRoom === room.id;
  if (stopConfirmationRoom && !confirmationOpen) setStopConfirmationRoom(undefined);
  usePreviewShortcuts({
    enabled: !pictureInPicture,
    anchor: shortcutAnchor,
    playerPortalId,
    selectionActive: () => trackControls.current?.selectionActive ?? false,
    dismissConfirmation: confirmationOpen ? () => setStopConfirmationRoom(undefined) : undefined,
    run(action) {
      switch (action) {
        case "startRecording":
          if (!canStart) return false;
          handleStart();
          break;
        case "stopRecording":
          if (!canStop) return false;
          setStopConfirmationRoom(room.id);
          break;
        case "screenshot":
          if (!screenshot.enabled || screenshot.saving) return false;
          void screenshot.takeScreenshot();
          break;
        case "toggleDanmaku":
          if (!listId) return false;
          danmakuList.toggleList();
          break;
        case "pictureInPicture":
          handlePictureInPicture();
          break;
        case "closePreview":
          handleClose();
          break;
        default:
          return trackControls.current?.run(action) ?? false;
      }
      return true;
    },
  });

  const playerBounds = pictureInPicture
    ? { left: picturePosition.x, top: picturePosition.y, ...pictureBox }
    : previewPlayerBounds;
  const playerStyle = {
    "--lr-preview-player-left": `${playerBounds?.left ?? 0}px`,
    "--lr-preview-player-top": `${playerBounds?.top ?? 0}px`,
    "--lr-preview-player-width": `${playerBounds?.width ?? 0}px`,
    "--lr-preview-player-height": `${playerBounds?.height ?? 0}px`,
  } as CSSProperties;

  return (
    <>
      <Modal
        open={!pictureInPicture}
        keyboard={false}
        aria-owns={playerPortalId}
        title={
          <div ref={shortcutAnchor} className="lr-preview-modal__header">
            <div className="lr-preview-modal__heading">
              <div className="lr-preview-modal__titles">
                {streamTitle && (
                  <Typography.Text ellipsis={{ tooltip: streamTitle }}>
                    {streamTitle}
                  </Typography.Text>
                )}
                <Typography.Text
                  className="lr-preview-modal__name"
                  ellipsis={{ tooltip: live.displayName }}
                >
                  {live.displayName}
                </Typography.Text>
              </div>
              {displayedTrack && recording && !trackClosing && (
                <QualityLight health={streamHealth} compact={portrait} />
              )}
            </div>
            <Space className="lr-preview-modal__header-actions" size={4}>
              <VideoScreenshotButton
                {...screenshot}
                tooltip={shortcutTitle("截图", previewBinding(shortcutOverrides, "screenshot"))}
              />
              {danmakuList.toggle}
              <Popover
                trigger="click"
                placement="bottomRight"
                content={
                  <DanmakuSettings
                    compact
                    showHeatmapSwitch={recording}
                    visible={danmakuVisible}
                    opacity={danmakuOpacity}
                    density={danmakuDensity}
                    fontScale={danmakuFontScale}
                    speedMultiplier={danmakuSpeedMultiplier}
                    statusText={
                      displayedDanmakuStatus &&
                      (recording ||
                        displayedDanmakuStatus.state !== "collecting")
                        ? danmakuStateText(displayedDanmakuStatus.state)
                        : undefined
                    }
                    onVisibleChange={setDanmakuVisible}
                    onOpacityChange={setDanmakuOpacity}
                    onDensityChange={setDanmakuDensity}
                    onFontScaleChange={setDanmakuFontScale}
                    onSpeedMultiplierChange={setDanmakuSpeedMultiplier}
                  />
                }
              >
                <Tooltip title="弹幕设置">
                  <Button
                    type="text"
                    size="small"
                    aria-label="弹幕设置"
                    icon={<CommentOutlined />}
                  />
                </Tooltip>
              </Popover>
              <Tooltip title={shortcutTitle("画中画", previewBinding(shortcutOverrides, "pictureInPicture"))}>
                <Button
                  type="text"
                  size="small"
                  aria-label="画中画"
                  icon={<CompressOutlined />}
                  onClick={handlePictureInPicture}
                />
              </Tooltip>
              <Tooltip title={shortcutTitle("关闭预览", previewBinding(shortcutOverrides, "closePreview"))}>
                <Button
                  type="text"
                  size="small"
                  aria-label="关闭预览"
                  icon={<CloseOutlined />}
                  onClick={handleClose}
                />
              </Tooltip>
            </Space>
          </div>
        }
        footer={null}
        width={danmakuList.width}
        modalRender={danmakuList.render}
        style={
          { "--lr-preview-modal-height": `${modalHeight}px` } as CSSProperties
        }
        className="lr-preview-modal"
        centered
        destroyOnHidden
        closable={false}
        onCancel={handleClose}
      >
        <div className="lr-preview-modal__body">
          <div
            className="lr-preview-modal__content"
            style={
              { "--lr-preview-track-width": `${trackWidth}px` } as CSSProperties
            }
          >
            <div
              className="lr-preview-modal__video"
              style={
                {
                  "--lr-preview-video-width": `${videoBox.width}px`,
                  "--lr-preview-video-height": `${videoBox.height}px`,
                } as CSSProperties
              }
            >
              <div
                ref={setPreviewPlayerSlot}
                className="lr-preview-modal__player-slot"
              />
            </div>
            <PreviewRecordingTrack
              savesDanmaku={savesDanmaku}
              ref={trackControls}
              shortcutOverrides={shortcutOverrides}
              roomId={room.id}
              displayedTrack={displayedTrack}
              trackClosing={trackClosing}
              trackRevealRef={trackRevealRef}
              trackGaps={trackGaps}
              trackElapsedSeconds={trackElapsedSeconds}
              markers={markers}
              quickAddMarker={quickAddMarker}
              addingMarker={addingMarker}
              displayPreview={displayPreview}
              recording={recording}
              handleSeekIntent={handleSeekIntent}
              handleSeekCommit={seekManually}
              seekPlayback={seekPlayback}
              seekIndexState={seekIndexState}
              seekActualStart={seekActualStart}
              markerActions={markerActions}
              media={media}
              onPreviewSegment={previewSegment}
              setTrackCollapsed={setTrackCollapsed}
            />
          </div>
          <div className="lr-preview-modal__footer">
            {recording ? (
              <Popconfirm
                title="确定停止当前录制？"
                open={confirmationOpen}
                onOpenChange={(open) => setStopConfirmationRoom(open && canStop ? room.id : undefined)}
                onConfirm={handleStop}
                destroyOnHidden
                cancelButtonProps={{ autoFocus: true }}
              >
                <Button
                  size="small"
                  danger
                  className="lr-record-stop-button"
                  icon={<RecordingStopIcon />}
                  loading={busy && actingAction === "stop"}
                  disabled={!canStop}
                  title={shortcutTitle("停止录制", previewBinding(shortcutOverrides, "stopRecording"))}
                >
                  停止录制（
                  {playbackClock(trackElapsedSeconds)}）
                </Button>
              </Popconfirm>
            ) : (
              <Space>
                <Tooltip title={shortcutTitle(
                  !onAir ? "未开播，无法录制" : "开始录制",
                  previewBinding(shortcutOverrides, "startRecording"),
                )}>
                  <Button
                    className="lr-preview-modal__action-button"
                    size="small"
                    type="primary"
                    icon={<VideoCameraAddOutlined />}
                    disabled={!canStart}
                    loading={busy && actingAction === "record"}
                    onClick={handleStart}
                  >
                    录制
                  </Button>
                </Tooltip>
                {enableHighlights && highlightEnabled ? (
                  <HighlightActions {...highlights} />
                ) : null}
              </Space>
            )}
          </div>
        </div>
        <div
          className={`lr-preview-modal__resize-handle${portrait ? " lr-preview-modal__resize-handle--portrait" : ""}`}
          onMouseDown={onHandleDown}
        />
      </Modal>
      {createPortal(
        <div
          id={playerPortalId}
          className={[
            "lr-preview-player",
            pictureInPicture && "lr-preview-player--picture-in-picture",
            !pictureInPicture &&
              (!previewPlayerBounds || !streamRatioReady) &&
              "lr-preview-player--hidden",
            (pictureInPicture || previewPlayerVisible) &&
              "lr-preview-player--visible",
          ]
            .filter(Boolean)
            .join(" ")}
          role={pictureInPicture ? "button" : undefined}
          tabIndex={pictureInPicture ? 0 : undefined}
          aria-label={pictureInPicture ? "画中画视频，点击返回预览" : undefined}
          title={pictureInPicture ? "拖动移动；点击返回预览" : undefined}
          onMouseDown={pictureInPicture ? onPictureMouseDown : undefined}
          onClick={pictureInPicture ? onPictureClick : undefined}
          onKeyDown={(e) => {
            if (pictureInPicture && (e.key === "Enter" || e.key === " "))
              setPictureInPicture(false);
          }}
          style={playerStyle}
        >
          <VideoPlayer
            fill
            rememberAudio
            preserveFrameOnSwitch
            roomId={room.id}
            platform={room.platform}
            aspectRatio={streamRatio ?? undefined}
            onStreamAspectRatio={handleStreamAspectRatio}
            onVideoElementChange={setPreviewVideo}
            onFrameReadyChange={setScreenshotFrameReady}
            seek={seekPlayback}
            onSeekTail={() => {
              if (segmentPreviewActive.current) {
                previewVideo?.pause();
                segmentPreviewEnd.current = null;
              } else handleSeekTail();
            }}
            onSeekFirstFrame={handleSeekFirstFrame}
            onSeekError={handleSeekError}
            onSeekRetry={handleSeekRetry}
            onLiveFirstFrame={handleLiveFirstFrame}
          />
          {danmakuVisible ? (
            <div className="lr-preview-danmaku-overlay">
              <DanmakuLayer
                messages={seekPlayback ? danmakuMessages : liveDanmaku.messages}
                gaps={seekPlayback ? danmakuGaps : []}
                getTimeMs={
                  seekPlayback ? getDanmakuTimeMs : liveDanmaku.getTimeMs
                }
                getVideo={() => previewVideo}
                maxBullets={danmakuDensity}
                fontScale={danmakuFontScale}
                speedMultiplier={danmakuSpeedMultiplier}
                opacity={danmakuOpacity}
                resetKey={
                  seekPlayback?.generation ?? `live:${liveDanmaku.resetKey}`
                }
              />
            </div>
          ) : null}
        </div>,
        document.body,
      )}
    </>
  );
}
