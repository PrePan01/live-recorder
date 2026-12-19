import type { ReactNode } from "react";
import { Button, Dropdown, Tooltip, type MenuProps } from "antd";
import {
  BackwardOutlined,
  DownOutlined,
  EllipsisOutlined,
  ExportOutlined,
  ForwardOutlined,
  PushpinOutlined,
  TagOutlined,
} from "@ant-design/icons";
import { shortcutTitle } from "../../utils/keyboardShortcuts";
import { playbackClock as clock } from "../../utils/player/playbackClock";
import { SegmentExportActions } from "../SegmentExportActions";
import type { RecordingTrackProps } from "./types";
import type { useRecordingTrack } from "./useRecordingTrack";

type Props = Pick<
  ReturnType<typeof useRecordingTrack>,
  | "range"
  | "collapsed"
  | "toggleCollapsed"
  | "openLabel"
  | "nudgeRange"
  | "selectionSeconds"
> & { track: RecordingTrackProps; labelInput: ReactNode };

export function TrackActions({
  track,
  labelInput,
  range,
  collapsed,
  toggleCollapsed,
  openLabel,
  nudgeRange,
  selectionSeconds,
}: Props) {
  const {
    elapsedSeconds: recordingEnd,
    busy,
    editable,
    onQuickAdd,
    addingMarker,
    quickAddDisabled,
    quickAddTitle = shortcutTitle("标记当前位置", { code: "KeyM", alt: true }),
    segmentActions,
    temporarySegment,
    segmentExport,
    segmentExportDisabled,
    rangeSelection,
    showRangeNudge,
    onSaveRange,
    onCancelRange,
    onExport,
    selectionDisabled,
  } = track;
  const active = !!(
    rangeSelection ||
    temporarySegment ||
    segmentExport?.selecting
  );
  if (
    !active &&
    !editable &&
    !onQuickAdd &&
    !segmentActions &&
    !onExport &&
    !segmentExport
  )
    return null;

  const exportItems: MenuProps["items"] = [];
  const moreItems: MenuProps["items"] = [];
  const rangeDisabled = selectionSeconds < 1 || busy || selectionDisabled;
  const exportRange = () => onExport?.(range[0], range[1]);
  if (onExport && !rangeSelection && !temporarySegment) {
    exportItems.push({
      key: "range",
      label: "导出选区",
      disabled: rangeDisabled,
      onClick: exportRange,
    });
  }
  if (
    segmentExport?.segmentIds.length &&
    !segmentExport.selecting &&
    !rangeSelection
  ) {
    exportItems.push({
      key: "segments",
      label: "导出选中片段",
      disabled: segmentExportDisabled || segmentExport.busy,
      onClick: () => {
        if (collapsed) toggleCollapsed();
        segmentExport.selectOrSubmit();
      },
    });
  }
  if (temporarySegment && segmentExport?.selecting) {
    const count = segmentExport.selectedIds.length;
    exportItems.push({
      key: "submit",
      label: count ? `导出 ${count} 条选中片段` : "取消导出",
      disabled: segmentExportDisabled || segmentExport.busy,
      onClick: segmentExport.selectOrSubmit,
    });
  }
  if (active && onQuickAdd) {
    moreItems.push({
      key: "mark",
      label: "标记",
      icon: <PushpinOutlined />,
      disabled: quickAddDisabled || addingMarker,
      onClick: onQuickAdd,
    });
  }
  if ((collapsed || active) && editable && !labelInput) {
    moreItems.push({
      key: "label",
      label: "标签",
      icon: <TagOutlined />,
      disabled: quickAddDisabled,
      onClick: () => void openLabel(),
    });
  }
  if (collapsed || active) moreItems.push(...exportItems);

  const fullRange = range[0] === 0 && range[1] === recordingEnd;
  const summary = (
    <span className="lr-recording-track__range-summary">
      <i aria-hidden="true" />
      选区 {clock(range[0])} – {clock(range[1])}
    </span>
  );
  return (
    <div className="lr-recording-track__actions">
      {rangeSelection ? (
        <>
          {!collapsed && summary}
          {showRangeNudge &&
            (["start", "end"] as const).map((kind) => (
              <Button
                key={kind}
                size="small"
                className="lr-recording-track__range-nudge"
                aria-label={
                  kind === "start"
                    ? "起始手柄向前1秒或5秒"
                    : "终止手柄向后1秒或5秒"
                }
                title={`${kind === "start" ? "起始手柄向前" : "终止手柄向后"}：点击对应秒数；键盘 Enter 移动1秒，Shift+Enter 移动5秒`}
                disabled={
                  busy ||
                  recordingEnd <= 0 ||
                  (kind === "start" ? range[0] <= 0 : range[1] >= recordingEnd)
                }
                onClick={(event) => {
                  const targetStep = (event.target as Element)
                    .closest("[data-step]")
                    ?.getAttribute("data-step");
                  const step = targetStep === "5" || event.shiftKey ? 5 : 1;
                  nudgeRange(kind, kind === "start" ? -step : step);
                }}
              >
                <span
                  className="lr-recording-track__nudge-option"
                  data-step="1"
                >
                  {kind === "start" ? (
                    <BackwardOutlined />
                  ) : (
                    <ForwardOutlined />
                  )}
                  1秒
                </span>
                <span
                  className="lr-recording-track__nudge-option"
                  data-step="5"
                >
                  5秒
                </span>
              </Button>
            ))}
          <div className="lr-recording-track__action-end">
            <Button size="small" disabled={busy} onClick={onCancelRange}>
              取消调整
            </Button>
            <Button
              size="small"
              type="primary"
              disabled={selectionSeconds < 1 || busy}
              onClick={() => void onSaveRange?.(range[0], range[1])}
            >
              保存范围
            </Button>
          </div>
        </>
      ) : temporarySegment ? (
        <>
          {!collapsed && (
            <span className="lr-recording-track__segment-time">
              起点 {clock(temporarySegment[0])} · 已选{" "}
              {clock(Math.abs(temporarySegment[1] - temporarySegment[0]))}
            </span>
          )}
          <div className="lr-recording-track__action-end">{segmentActions}</div>
        </>
      ) : segmentExport?.selecting ? (
        <SegmentExportActions
          exports={segmentExport}
          disabled={segmentExportDisabled}
          compact={collapsed}
        />
      ) : (
        <>
          {onQuickAdd && (
            <Tooltip title={quickAddTitle}>
              <Button
                size="small"
                icon={<PushpinOutlined />}
                aria-label="标记"
                loading={addingMarker}
                disabled={quickAddDisabled}
                onClick={onQuickAdd}
              >
                <span className="lr-recording-track__mark-label">标记</span>
              </Button>
            </Tooltip>
          )}
          {!collapsed &&
            editable &&
            (labelInput ?? (
              <Button
                size="small"
                icon={<TagOutlined />}
                disabled={quickAddDisabled}
                onClick={() => void openLabel()}
              >
                标签
              </Button>
            ))}
          {segmentActions}
          {!collapsed && exportItems.length > 0 && (
            <div className="lr-recording-track__action-end">
              {onExport && !selectionDisabled && !fullRange && summary}
              {exportItems.length === 1 && onExport ? (
                <Button
                  size="small"
                  icon={<ExportOutlined />}
                  disabled={rangeDisabled}
                  onClick={exportRange}
                >
                  导出选区
                </Button>
              ) : (
                <Dropdown
                  trigger={["click"]}
                  menu={{ items: exportItems }}
                  placement="bottomRight"
                >
                  <Button size="small" icon={<ExportOutlined />}>
                    导出 <DownOutlined />
                  </Button>
                </Dropdown>
              )}
            </div>
          )}
        </>
      )}
      {active && labelInput}
      {moreItems.length > 0 && (
        <Dropdown
          trigger={["click"]}
          menu={{ items: moreItems }}
          placement="bottomRight"
        >
          <Button
            size="small"
            icon={<EllipsisOutlined />}
            aria-label="更多操作"
          />
        </Dropdown>
      )}
    </div>
  );
}
