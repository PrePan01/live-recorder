import type { ReactNode } from "react";
import { Button, Popconfirm, Popover, Space, Tooltip } from "antd";
import { DeleteOutlined, FolderOpenOutlined, PlayCircleOutlined } from "@ant-design/icons";
import { RecordingStateTag } from "../../../components/StatusTags";
import type { RecordingState } from "../../../types/recording";

export function RecordingStatusCell({ state, label, detail }: {
  state: RecordingState;
  label?: string;
  detail?: ReactNode;
}) {
  return (
    <Popover content={detail} trigger={["hover", "focus"]}>
      <span tabIndex={0} style={{ display: "inline-block", cursor: detail ? "help" : undefined }}>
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
    <Space size={0} wrap>
      <Tooltip title="播放录像">
        <Button size="small" type="link" icon={<PlayCircleOutlined />} disabled={playDisabled} onClick={onPlay}>
          播放
        </Button>
      </Tooltip>
      {children}
      <Button size="small" type="link" icon={<FolderOpenOutlined />} disabled={directoryDisabled} onClick={onOpenDirectory}>
        目录
      </Button>
      <Popconfirm title="删除将连带删除录制文件，且不可恢复。确定？" onConfirm={onDelete} disabled={deleteDisabled}>
        <Button size="small" type="link" danger icon={<DeleteOutlined />} disabled={deleteDisabled}>
          删除
        </Button>
      </Popconfirm>
    </Space>
  );
}
