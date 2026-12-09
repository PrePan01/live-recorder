import { useCallback, useMemo, useState } from "react";
import { App, Table, Typography, type TableColumnsType } from "antd";
import { RecordingActions, RecordingStatusCell } from "./RecordingTableCells";
import {
  openWallRecording,
  removeWallRecording,
  type WallRecording,
} from "../../../api/wallRecordings";
import {
  wallHistoryPages,
  wallHistoryPageSize,
} from "../../../stores/historyPages";
import { useResizableColumns } from "../../../hooks/useResizableColumns";
import { useCachedHistoryPage } from "../../../hooks/useCachedHistoryPage";
import { ApiError } from "../../../types/error";
import {
  refreshWallTask,
  useWallRecordingStore,
} from "../../../stores/wallRecordingStore";
import {
  formatBytes,
  formatDurationChineseMs,
  formatTime,
} from "../../../utils/format";

export default function WallRecordingHistory() {
  const { message } = App.useApp();
  const task = useWallRecordingStore((state) => state.task);
  const completion = task?.endedAt
    ? `${task.id}:${task.state}:${task.endedAt}`
    : "";
  const [page, setPage] = useState(1);
  const [revision, refresh] = useState(0);
  const query = useMemo(() => ({ page }), [page]);
  const onLoad = useCallback((value: { items: WallRecording[]; total: number }) => {
    if (page > 1 && !value.items.length)
      setPage(Math.max(1, Math.ceil(value.total / wallHistoryPageSize)));
  }, [page]);
  const onError = useCallback((error: unknown) => {
    message.error(error instanceof ApiError ? error.message : "直播墙录像加载失败");
  }, [message]);
  const { result, loading } = useCachedHistoryPage(wallHistoryPages, query, {
    revision: `${revision}:${completion}`,
    onLoad,
    onError,
  });

  const operate = useCallback(
    async (recording: WallRecording, action: "play" | "open" | "delete") => {
      try {
        if (action === "delete") {
          await removeWallRecording(recording.id);
          wallHistoryPages.patch((value) => {
            const items = value.items.filter(
              (item) => item.id !== recording.id,
            );
            return items.length === value.items.length
              ? value
              : { items, total: Math.max(0, value.total - 1) };
          });
          refresh((value) => value + 1);
          if (task?.id === recording.id) void refreshWallTask().catch(() => {});
        } else {
          await openWallRecording(recording.id, action);
        }
      } catch (error) {
        message.error(
          error instanceof ApiError ? error.message : "直播墙录像操作失败",
        );
      }
    },
    [message, task?.id],
  );

  const wallColumns = useMemo<TableColumnsType<WallRecording>>(
    () => [
      {
        title: "标题",
        dataIndex: "title",
        width: 300,
        ellipsis: true,
        render: (title: string) => (
          <div className="lr-history-title-cell">
            <Typography.Text ellipsis title={title}>
              {title}
            </Typography.Text>
          </div>
        ),
      },
      { title: "开始", dataIndex: "startedAt", width: 165, render: formatTime },
      {
        title: "时长",
        dataIndex: "durationMs",
        width: 105,
        render: (value: number) =>
          value ? formatDurationChineseMs(value) : "—",
      },
      {
        title: "状态",
        dataIndex: "state",
        width: 130,
        render: (state: WallRecording["state"], row) => (
          <RecordingStatusCell
            state={
              state === "saving" || state === "recovery_pending"
                ? "processing"
                : state
            }
            label={
              state === "recovery_pending"
                ? "待恢复"
                : state === "completed" && row.error
                  ? "已保存部分录像"
                  : undefined
            }
            detail={
              (row.error || state === "recovery_pending") && (
                <Typography.Text
                  type={state === "failed" ? "danger" : "warning"}
                >
                  {row.error ??
                    "录像暂无法校验或保存，可在录像目录可用后重新打开历史页重试"}
                </Typography.Text>
              )
            }
          />
        ),
      },
      { title: "大小", dataIndex: "sizeBytes", width: 95, render: formatBytes },
      {
        title: "操作",
        key: "actions",
        width: 180,
        fixed: "right",
        render: (_, row) => (
          <RecordingActions
            playDisabled={row.state !== "completed" || !row.filePath}
            directoryDisabled={row.state !== "completed" || !row.filePath}
            onPlay={() => void operate(row, "play")}
            onOpenDirectory={() => void operate(row, "open")}
            onDelete={() => operate(row, "delete")}
          />
        ),
      },
    ],
    [operate],
  );
  const { columns, components } = useResizableColumns(wallColumns);

  return (
    <Table<WallRecording>
      rowKey="id"
      columns={columns}
      components={components}
      dataSource={result?.items}
      loading={loading}
      locale={{ emptyText: "暂无直播墙录像" }}
      sticky={{ offsetScroll: 8 }}
      scroll={{ x: 975 }}
      pagination={{
        current: page,
        pageSize: wallHistoryPageSize,
        total: result?.total ?? 0,
        showSizeChanger: false,
        onChange: setPage,
      }}
    />
  );
}
