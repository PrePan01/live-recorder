import { fileUnavailable } from "../../../utils/recording/availability";
import { Space, Typography, type TableProps } from "antd";
import { WarningFilled } from "@ant-design/icons";
import type { Recording } from "../../../types/recording";
import { failurePrimaryText } from "../../../utils/error/failureReason";
import GapDetail from "./GapDetail";

export type OpenRecording = (recording: Recording, atSecond?: number) => void;

export function hasWarning(r: Recording) {
  return Boolean(
    r.failureReason ||
    r.systemSleepInterrupted ||
    (r.gapSummary?.gapCount ?? r.gapCount ?? 0) > 0 ||
    (r.gapSummary?.totalMissingMs ?? r.missingMs ?? 0) > 0,
  );
}

export function recordingWarnings(
  items: Recording[] = [],
  open: OpenRecording,
): TableProps<Recording>["expandable"] {
  return {
    showExpandColumn: false,
    expandedRowKeys: items.filter(hasWarning).map((item) => item.id),
    rowExpandable: hasWarning,
    expandedRowRender: (r) => (
      <div className="lr-history-warning" data-failed={!!r.failureReason}>
        <WarningFilled />
        {warningDetails(r, open)}
      </div>
    ),
  };
}

function warningDetails(r: Recording, open: OpenRecording) {
  const f = r.failureReason;
  const gap = r.gapSummary ?? {
    gapCount: r.gapCount ?? 0,
    totalMissingMs: r.missingMs ?? 0,
    estimated: true,
  };
  return (
    <Space wrap size={[16, 2]}>
      {f ? (
        <Typography.Text type="danger">{failurePrimaryText(f)}</Typography.Text>
      ) : null}
      {r.systemSleepInterrupted && f?.code !== "SYSTEM_SLEEP_INTERRUPTED" ? (
        <Typography.Text type="warning">系统休眠，录制中断</Typography.Text>
      ) : null}
      {gap && (gap.gapCount > 0 || gap.totalMissingMs > 0) ? (
        <GapDetail
          recordingId={r.id}
          recordingStartedAt={r.startedAt}
          platform={r.platform}
          missingMs={gap.totalMissingMs}
          gapCount={gap.gapCount}
          estimated={gap.estimated}
          onLocate={
            r.state === "completed" && r.filePath && !fileUnavailable(r)
              ? (sec) => open(r, sec)
              : undefined
          }
        />
      ) : null}
    </Space>
  );
}
