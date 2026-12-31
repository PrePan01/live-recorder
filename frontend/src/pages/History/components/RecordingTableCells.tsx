import { availabilityStatus } from "../../../utils/recording/availability";
import { memo, type ReactNode } from "react";
import { Button, Popconfirm, Popover, Tooltip } from "antd";
import { DeleteOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { StateMark } from "./RecordingSymbols";
import { RecordingStateTag } from "../../../components/StatusTags";
import type { Recording, RecordingState } from "../../../types/recording";

export const RecordingCell = memo(function RecordingCell({
  record,
  render,
}: {
  record: Recording;
  render: (record: Recording) => ReactNode;
}) {
  return <>{render(record)}</>;
});

export function RecordingStatusCell({
  state,
  label,
  availability,
  trash,
  detail,
}: {
  state: RecordingState;
  label?: string;
  availability?: Recording["availability"];
  trash?: Recording["trash"];
  detail?: ReactNode;
}) {
  const file = state === "completed" ? availability : undefined;
  const trashStatus:
    { label: string; mark: "unknown" | "interrupted" } | undefined =
    state === "completed" && trash
      ? {
          label:
            trash.status === "complete" ? "已移入回收站" : "部分移入回收站",
          mark: trash.status === "complete" ? "interrupted" : "unknown",
        }
      : undefined;
  const status = trashStatus ?? (file && availabilityStatus[file]);
  return (
    <Popover content={detail} trigger={["hover", "focus"]}>
      <span
        className="lr-history-light"
        data-state={state}
        data-availability={trashStatus ? "trashed" : file}
        tabIndex={0}
        style={{ cursor: detail ? "help" : undefined }}
      >
        <StateMark state={status?.mark ?? state} />
        <RecordingStateTag state={state} label={status?.label ?? label} />
      </span>
    </Popover>
  );
}

interface RecordingActionsProps {
  playDisabled?: boolean;
  directoryDisabled?: boolean;
  deleteDisabled?: boolean;
  recordOnly?: boolean;
  fileMissing?: boolean;
  trashed?: boolean;
  onPlay: () => void;
  onOpenDirectory: () => void;
  onDelete: () => void | Promise<void>;
  children?: ReactNode;
}

export function RecordingActions({
  playDisabled,
  directoryDisabled,
  deleteDisabled,
  recordOnly,
  fileMissing,
  trashed,
  onPlay,
  onOpenDirectory,
  onDelete,
  children,
}: RecordingActionsProps) {
  const confirmMissingRemoval = recordOnly && fileMissing;
  return (
    <div className="lr-history-controls">
      <span className="lr-history-divider" aria-hidden="true" />
      <Tooltip title="播放录像">
        <Button
          className="lr-history-play"
          size="small"
          type="link"
          icon={
            <svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24">
              <path
                d="M6 3.5 20 12 6 20.5Z"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinejoin="round"
                fill="currentColor"
              />
            </svg>
          }
          disabled={playDisabled}
          onClick={onPlay}
        >
          播放
        </Button>
      </Tooltip>
      <div>
        {children}
        <Button
          size="small"
          type="link"
          icon={<FolderOpenOutlined />}
          disabled={directoryDisabled}
          onClick={onOpenDirectory}
        >
          目录
        </Button>
        <Popconfirm
          key={recordOnly ? "history" : "file"}
          title={
            confirmMissingRemoval
              ? null
              : trashed
                ? "移除所有缓存"
                : recordOnly
                  ? "仅移除历史记录"
                  : "将连带删除录制文件，且不可恢复"
          }
          icon={confirmMissingRemoval ? null : undefined}
          classNames={
            confirmMissingRemoval
              ? { root: "lr-history-remove-confirm" }
              : undefined
          }
          okText={
            confirmMissingRemoval ? "确认" : recordOnly ? "仅移除记录" : "删除"
          }
          onConfirm={onDelete}
          disabled={deleteDisabled}
        >
          <Button
            size="small"
            type="link"
            danger
            icon={<DeleteOutlined />}
            disabled={deleteDisabled}
          >
            {recordOnly ? "移除" : "删除"}
          </Button>
        </Popconfirm>
      </div>
    </div>
  );
}
