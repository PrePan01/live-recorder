import { FramePreview } from "./recording-track/FramePreview";
import { playbackClock as clock } from "../utils/player/playbackClock";
import {
  CaretUpOutlined,
  DeleteOutlined,
  ForwardOutlined,
} from "@ant-design/icons";
import { Button, Input, Modal, Popconfirm, Tooltip } from "antd";
import { gapDurationText } from "../utils/recording/recordingGapSummary";
import { recordingGapText } from "../utils/recording/recordingGapText";

import {
  GENERIC_GAP_REASON,
  recordingGapKindText,
} from "../utils/recording/recordingGapKindText";
import { playheadStepTarget } from "../utils/timeline/recordingTimeline";

import type { RecordingTrackProps } from "./recording-track/types";
import { useRecordingTrack } from "./recording-track/useRecordingTrack";
import { useTimelineZoom } from "./recording-track/useTimelineZoom";
import { TIMELINE_VISUAL_OVERFLOW } from "../utils/timeline/timelineZoom";
import { useDanmakuPrefsStore } from "../stores/danmakuPrefsStore";
import { DanmakuHeatmap } from "./recording-track/DanmakuHeatmap";
import { LabelInput } from "./recording-track/LabelInput";
import { TrackActions } from "./recording-track/TrackActions";

export default function RecordingTrack(props: RecordingTrackProps) {
  const {
    mode = "recording",
    seekDisabled = false,
    toolbar,
    children,
    markers,
    editable = false,
    onDelete,
    temporarySegment,
    onExport,
    onSeekIntent,
    onSeekCommit,
    onReturnToLive,
    returnToLiveTitle,
    externalPlayheadKeyboard = false,
    previewPlayheadTitle,
    previewMode,
    previewLoading = false,
    seekHint,
    gaps = [],
  } = props;
  const {
    range,
    dragging,
    markerPositions,
    draft,
    setDraft,
    editing,
    setEditing,
    editDraft,
    setEditDraft,
    labelPosition,
    openLabel,
    cancelLabel,
    saving,
    collapsed,
    movedRef,
    markerClickTimer,
    railRef,
    labelRefs,
    recordingEnd,
    timelineEnd,
    showSelection,
    pct,
    positionSecond,
    beginRange,
    beginPlayhead,
    beginMarker,
    submit,
    openEdit,
    railJump,
    toggleCollapsed,
    onHandleKeyDown,
    nudgeRange,
    startPosition,
    endPosition,
    timeLabelClass,
    timeLabelStyle,
    selectionSeconds,
  } = useRecordingTrack(props);
  const { viewportRef, rulerRef, zoom, onScroll, ticks, width, scrollLeft } = useTimelineZoom(
    timelineEnd,
    dragging != null,
  );
  const heatmapVisible = useDanmakuPrefsStore((state) => state.heatmapVisible);
  // The guide and thumbnail follow the same clamped handle, including grip offsets.
  const dragSecond = dragging && "kind" in dragging
    ? dragging.kind === "playhead"
      ? positionSecond ?? null
      : range[dragging.kind === "start" ? 0 : 1]
    : null;
  const labelInput = labelPosition != null ? (
    <LabelInput
      position={labelPosition}
      value={draft}
      onChange={setDraft}
      onSave={submit}
      onCancel={cancelLabel}
      saving={saving}
    />
  ) : null;
  const actions = (
    <TrackActions
      track={props}
      labelInput={labelInput}
      range={range}
      collapsed={collapsed}
      toggleCollapsed={toggleCollapsed}
      openLabel={openLabel}
      nudgeRange={nudgeRange}
      selectionSeconds={selectionSeconds}
    />
  );
  const handle = (kind: "start" | "end", value: number) => (
    <div
      className={`lr-recording-track__handle lr-recording-track__handle--${kind}`}
      style={{
        left: `${pct(value)}%`,
      }}
      role="slider"
      tabIndex={0}
      aria-label={`选区${kind === "start" ? "起始" : "结束"}手柄`}
      aria-valuemin={0}
      aria-valuemax={recordingEnd}
      aria-valuenow={value}
      aria-valuetext={clock(value)}
      onPointerDown={(event) => beginRange(kind, event)}
      onKeyDown={(event) => onHandleKeyDown(kind, event)}
    >
      <span
        ref={(node) => {
          labelRefs.current[kind] = node;
        }}
        className={`lr-recording-track__handle-time ${timeLabelClass(value)}`}
        style={timeLabelStyle(kind)}
      >
        {clock(value)}
      </span>
      <span className="lr-recording-track__handle-shape" />
    </div>
  );

  return (
    <section
      className={`lr-recording-track${collapsed ? " lr-recording-track--collapsed" : ""}`}
      aria-label={mode === "playback" ? "回放轨道" : "录制轨道"}
    >
      <div className="lr-recording-track__topline">
        <div className="lr-recording-track__status-group">
          <Button
            size="small"
            className="lr-recording-track__toggle"
            aria-label={collapsed ? "展开时间轴与标记" : "收起时间轴与标记"}
            aria-expanded={!collapsed}
            icon={<CaretUpOutlined />}
            onClick={toggleCollapsed}
          />
          {previewMode && (
            <span className="lr-recording-track__current-time" role="timer" aria-label="当前播放时间">
              {positionSecond == null ? "--:--" : clock(positionSecond)}
            </span>
          )}
          {previewMode === "history" && (
            <span className="lr-recording-track__total">/ {clock(recordingEnd)}</span>
          )}
          {previewMode && (mode === "recording" || previewLoading) && (
            <span className={`lr-recording-track__state lr-recording-track__state--${previewMode}`}>
              {previewLoading ? "加载中…" : previewMode === "live" ? "直播中" : "回看中"}
            </span>
          )}
          {seekHint && !previewLoading && (
            <span className="lr-recording-track__hint">{seekHint}</span>
          )}
        </div>
        {toolbar && <div className="lr-recording-track__toolbar">{toolbar}</div>}
        {onReturnToLive && (
          <Button size="small" icon={<ForwardOutlined />} onClick={onReturnToLive} title={returnToLiveTitle}>
            返回直播
          </Button>
        )}
        {collapsed && (labelInput ?? actions)}
      </div>
      <div
        className="lr-recording-track__body"
        aria-hidden={collapsed}
        inert={collapsed}
      >
        <div className="lr-recording-track__body-inner">
          <div
            className="lr-recording-track__viewport"
            ref={viewportRef}
            onScroll={onScroll}
            tabIndex={0}
            aria-label="时间轴视图，可滚轮缩放或横向滚动"
          >
            <div
              className="lr-recording-track__canvas"
              style={{
                width: `calc(${zoom * 100}% - ${TIMELINE_VISUAL_OVERFLOW * 2 * zoom}px)`,
                marginInline: TIMELINE_VISUAL_OVERFLOW,
              }}
            >
              <div
                className="lr-recording-track__rail"
                ref={railRef}
                onPointerDown={railJump}
              >
                <div
                  className="lr-recording-track__recorded"
                  style={{ width: `${pct(recordingEnd)}%` }}
                />
                {gaps.map((gap) => {
                  if (gap.positionMs == null) return null;
                  const posSec = gap.positionMs / 1000;
                  const atTail = posSec >= recordingEnd - 1;
                  const reason = recordingGapText(gap).reason;
                  return (
                    <Tooltip
                      key={gap.id}
                      title={
                        <div style={{ fontSize: 12 }}>
                          <div>
                            {gap.estimated ? "约 " : ""}{gap.missingMs ? "缺失 " : ""}{gapDurationText(gap.missingMs)}
                          </div>
                          <div style={{ opacity: 0.8 }}>
                            发生于 {new Date(gap.startedAt).toLocaleString()}
                          </div>
                          <div style={{ opacity: 0.8 }}>
                            {reason === GENERIC_GAP_REASON
                              ? recordingGapKindText(gap.kind)
                              : reason}
                          </div>
                        </div>
                      }
                    >
                      <div
                        className={`lr-recording-track__gap${atTail ? " lr-recording-track__gap--tail" : ""}`}
                        style={{ left: `${pct(Math.max(0, posSec))}%` }}
                      />
                    </Tooltip>
                  );
                })}
                {temporarySegment ? (
                  <div
                    className="lr-recording-track__temporary-segment"
                    style={{
                      left: `${pct(Math.min(...temporarySegment))}%`,
                      width: `${Math.abs(pct(temporarySegment[1]) - pct(temporarySegment[0]))}%`,
                    }}
                  />
                ) : null}
                {(showSelection || !!onExport) && (
                  <div
                    className={`lr-recording-track__selection${startPosition === 0 ? " lr-recording-track__selection--at-start" : ""}${endPosition === 100 ? " lr-recording-track__selection--at-end" : ""}`}
                    style={{
                      left: `${startPosition}%`,
                      width: `${Math.max(0, endPosition - startPosition)}%`,
                    }}
                  />
                )}
                {heatmapVisible && props.heatmapId && !collapsed && (
                  <DanmakuHeatmap
                    key={props.heatmapId}
                    id={props.heatmapId}
                    previewToken={props.previewToken}
                    live={mode === "recording"}
                    end={recordingEnd}
                    duration={timelineEnd}
                    width={width}
                    zoom={zoom}
                    scrollLeft={scrollLeft}
                    dragging={dragging != null}
                  />
                )}
                {previewMode && positionSecond != null && (
                  <div
                    className={`lr-recording-track__playhead lr-recording-track__playhead--${previewMode}${dragging && "kind" in dragging && dragging.kind === "playhead" ? " lr-recording-track__playhead--dragging" : ""}`}
                    style={{
                      left: `${pct(positionSecond)}%`,
                    }}
                    aria-label={
                      previewMode === "live"
                        ? "直播位置"
                        : `回看位置 ${clock(Math.floor(positionSecond))}`
                    }
                    role="slider"
                    data-preview-playhead={externalPlayheadKeyboard ? "" : undefined}
                    title={previewPlayheadTitle || undefined}
                    tabIndex={seekDisabled ? -1 : 0}
                    aria-disabled={seekDisabled}
                    aria-valuemin={0}
                    aria-valuemax={recordingEnd}
                    aria-valuenow={positionSecond}
                    aria-valuetext={clock(Math.floor(positionSecond))}
                    onPointerDown={(event) => beginPlayhead(event, true)}
                    onKeyDown={(event) => {
                      if (externalPlayheadKeyboard && (
                        mode !== "playback" ||
                        (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                      )) return;
                      const direction =
                        event.key === "ArrowLeft" || event.key === "ArrowDown"
                          ? -1
                          : event.key === "ArrowRight" ||
                              event.key === "ArrowUp"
                            ? 1
                            : 0;
                      if (!direction || seekDisabled) return;
                      event.preventDefault();
                      const target = playheadStepTarget(
                        mode,
                        positionSecond,
                        direction * (event.shiftKey ? 5 : 1),
                        recordingEnd,
                      );
                      if (target === undefined) return;
                      onSeekIntent?.(target === "live" ? recordingEnd : target);
                      onSeekCommit?.(target);
                    }}
                  />
                )}
                {showSelection && handle("start", range[0])}
                {showSelection && handle("end", range[1])}
                {markers.length > 0 && (
                  <div className="lr-recording-track__markers">
                    {markers.map((marker, index) => {
                      const position =
                        markerPositions[marker.id] ?? marker.positionSeconds;
                      const endPosition =
                        marker.endPositionSeconds == null
                          ? null
                          : position +
                            marker.endPositionSeconds -
                            marker.positionSeconds;
                      return (
                        <Tooltip
                          key={marker.id}
                          title={`${clock(position)}${endPosition != null ? `—${clock(endPosition)}` : ""} ${marker.text}`}
                        >
                          <button
                            aria-label={`${clock(position)} · ${marker.text}`}
                            className={`lr-recording-track__marker lr-recording-track__marker--${index % 3}${marker.endPositionSeconds != null ? " lr-recording-track__marker--segment" : ""}`}
                            style={{
                              left: `${pct(position)}%`,
                              ...(marker.endPositionSeconds != null
                                ? {
                                    width: `${Math.max(0, pct(endPosition!) - pct(position))}%`,
                                  }
                                : {}),
                            }}
                            onPointerDown={(event) =>
                              beginMarker(marker, event)
                            }
                            onClick={(event) => {
                              if (
                                (event.detail > 0 && movedRef.current) ||
                                seekDisabled
                              )
                                return;
                              if (markerClickTimer.current)
                                clearTimeout(markerClickTimer.current);
                              if (editable && event.detail > 0) {
                                markerClickTimer.current = setTimeout(() => {
                                  markerClickTimer.current = null;
                                  onSeekCommit?.(Math.floor(position));
                                }, 500);
                              } else onSeekCommit?.(Math.floor(position));
                            }}
                            onDoubleClick={() => {
                              if (markerClickTimer.current)
                                clearTimeout(markerClickTimer.current);
                              markerClickTimer.current = null;
                              if (editable && !movedRef.current)
                                openEdit(marker);
                            }}
                          >
                            {marker.text}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}
              </div>
              {props.frameId && !collapsed && recordingEnd > 0 && (!dragging || "kind" in dragging) && (
                <FramePreview
                  key={props.frameId}
                  id={props.frameId}
                  heatmapVisible={heatmapVisible}
                  rail={railRef}
                  end={recordingEnd}
                  duration={timelineEnd}
                  zoom={zoom}
                  scrollLeft={scrollLeft}
                  dragSecond={dragSecond}
                />
              )}
              {dragging && (
                <i
                  className="lr-recording-track__guide"
                  style={{
                    left: `${pct(("kind" in dragging ? dragSecond : markerPositions[dragging.markerId]) ?? 0)}%`,
                  }}
                />
              )}
              <div className="lr-recording-track__labels" ref={rulerRef}>
                {ticks.map((second) => (
                  <span
                    key={second}
                    data-timeline-second={second}
                    style={{
                      left: `${pct(second)}%`,
                      ...(second === 0
                        ? { transform: "none" }
                        : second === timelineEnd
                          ? { transform: "translateX(-100%)" }
                          : {}),
                    }}
                  >
                    {clock(second)}
                  </span>
                ))}
              </div>
            </div>
          </div>
          {!collapsed && actions}
          {children}
        </div>
      </div>
      <Modal
        title="编辑标记"
        open={!!editing}
        onOk={() => void submit()}
        onCancel={() => setEditing(null)}
        confirmLoading={saving && !!editing}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
      >
        <Input
          autoFocus
          maxLength={200}
          placeholder="输入标记文字"
          value={editDraft}
          onChange={(event) => setEditDraft(event.target.value)}
          onPressEnter={() => void submit()}
        />
        {editing && (
          <Popconfirm
            title="删除这条标记？"
            onConfirm={() =>
              void onDelete?.(editing.id).then(() => setEditing(null))
            }
          >
            <Button danger icon={<DeleteOutlined />} style={{ marginTop: 12 }}>
              删除标记
            </Button>
          </Popconfirm>
        )}
      </Modal>
    </section>
  );
}
