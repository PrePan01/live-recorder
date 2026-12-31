import { Button, Tag, Tooltip } from "antd";
import type { UploadTransfer } from "../api/openlist";
import { useDisplayClock } from "../hooks/useDisplayClock";
import { transferView } from "../utils/upload/transfer";

export function HistoryUploadProgress({
  label,
  percent,
}: {
  label: string;
  percent: number;
}) {
  return (
    <span className="lr-history-progress">
      {label}
      <b>{percent}%</b>
      <progress aria-label="上传进度" value={percent} max={100} />
    </span>
  );
}

export function UploadProgressTag({
  transfer,
  onOpen,
}: {
  transfer: UploadTransfer;
  onOpen: () => void;
}) {
  useDisplayClock(
    ["sending", "cloud", "verifying", "retrying"].includes(transfer.phase),
  );
  const view = transferView(transfer);
  return (
    <Tooltip title={view.description || "查看上传详情"}>
      <Button
        size="small"
        type="link"
        onClick={onOpen}
        className={view.estimate ? "lr-upload-history-progress" : undefined}
      >
        {view.displayPercent === undefined ? (
          <Tag
            color={transfer.phase === "unconfirmed" ? "orange" : "processing"}
          >
            {view.label}
          </Tag>
        ) : (
          <HistoryUploadProgress
            label={view.phaseLabel}
            percent={view.displayPercent}
          />
        )}
        {view.estimate && (
          <span className="lr-upload-estimate">
            {view.estimate.rate}
            <br />剩 {view.estimate.eta}
          </span>
        )}
      </Button>
    </Tooltip>
  );
}
