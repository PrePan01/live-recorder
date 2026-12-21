import { memo, type ReactNode } from "react";
import { Button, Popconfirm, Popover, Tooltip } from "antd";
import { DeleteOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { StateMark } from "./RecordingSymbols";
import { RecordingStateTag } from "../../../components/StatusTags";
import type { Recording, RecordingState } from "../../../types/recording";

// Rows are patched immutably. Include the renderer in memoization so that
// changes to room names, avatars and callbacks also invalidate cached cells.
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
  detail,
}: {
  state: RecordingState;
  label?: string;
  detail?: ReactNode;
}) {
  return (
    <Popover content={detail} trigger={["hover", "focus"]}>
      <span
        className="lr-history-light"
        data-state={state}
        tabIndex={0}
        style={{ cursor: detail ? "help" : undefined }}
      >
        <StateMark state={state} />
        <RecordingStateTag state={state} label={label} />
      </span>
    </Popover>
  );
}

interface RecordingActionsProps {
  playDisabled?: boolean;
  directoryDisabled?: boolean;
  deleteDisabled?: boolean;
  onPlay: () => void;
  onOpenDirectory: () => void;
  onDelete: () => void | Promise<void>;
  children?: ReactNode;
}

export function RecordingActions({
  playDisabled,
  directoryDisabled,
  deleteDisabled,
  onPlay,
  onOpenDirectory,
  onDelete,
  children,
}: RecordingActionsProps) {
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
          title="删除将连带删除录制文件，且不可恢复。确定？"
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
            删除
          </Button>
        </Popconfirm>
      </div>
    </div>
  );
}
