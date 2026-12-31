import { fileUnavailable } from "../../../utils/recording/availability";
import { useCallback, useMemo, useState } from "react";
import { App, Table, Typography, type TableColumnsType } from "antd";
import { AppstoreOutlined } from "@ant-design/icons";
import { RecordingDuration } from "./RecordingIdentity";
import RecordingText from "./RecordingText";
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
import { useHistoryColumns, useHistoryLayout } from "./useHistoryLayout";
import { useRecordingAvailability } from "./useRecordingAvailability";
import { useCachedHistoryPage } from "../../../hooks/useCachedHistoryPage";
import { usePageChange } from "../../../hooks/usePageChange";
import { ApiError } from "../../../types/error";
import {
  refreshWallTask,
  useWallRecordingStore,
} from "../../../stores/wallRecordingStore";
import { formatBytes, formatTime } from "../../../utils/format";

export default function WallRecordingHistory() {
  const { message } = App.useApp();
  const task = useWallRecordingStore((state) => state.task);
  const taskId = task?.id;
  const completion = task?.endedAt
    ? `${task.id}:${task.state}:${task.endedAt}`
    : "";
  const [page, setPage] = useState(1);
  const [revision, refresh] = useState(0);
  const query = useMemo(() => ({ page }), [page]);
  const onLoad = useCallback(
    (value: { items: WallRecording[]; total: number }) => {
      if (page > 1 && !value.items.length)
        setPage(Math.max(1, Math.ceil(value.total / wallHistoryPageSize)));
    },
    [page],
  );
  const onError = useCallback(
    (error: unknown) => {
      message.error(
        error instanceof ApiError ? error.message : "直播墙录像加载失败",
      );
    },
    [message],
  );
  const { result, loading } = useCachedHistoryPage(wallHistoryPages, query, {
    revision: `${revision}:${completion}`,
    onLoad,
    onError,
  });

  const operate = useCallback(
    async (recording: WallRecording, action: "play" | "open" | "delete") => {
      try {
        if (action === "delete") {
          await removeWallRecording(recording.id, recording.recordOnly);
          wallHistoryPages.patch((value) => {
            const items = value.items.filter(
              (item) => item.id !== recording.id,
            );
            return items.length === value.items.length
              ? value
              : { items, total: Math.max(0, value.total - 1) };
          });
          refresh((value) => value + 1);
          if (taskId === recording.id) void refreshWallTask().catch(() => {});
        } else {
          await openWallRecording(recording.id, action);
        }
      } catch (error) {
        message.error(
          error instanceof ApiError ? error.message : "直播墙录像操作失败",
        );
      }
    },
    [message, taskId],
  );

  const { pagination, visible, pending, spinner } = usePageChange(
    setPage,
    { items: result?.items, current: page, pageSize: wallHistoryPageSize, total: result?.total ?? 0 },
    { loading },
  );
  const checkedItems = useRecordingAvailability(
    visible,
    false,
    "wall-recordings",
  );
  const { ref, layout } = useHistoryLayout();
  const stacked = layout.time === 0;
  const wallColumns = useMemo<TableColumnsType<WallRecording>>(
    () => [
      {
        title: "标题",
        dataIndex: "title",
        width: stacked ? 136 : 275,
        minWidth: stacked ? 136 : 160,
        render: (title: string) => (
          <div className="lr-history-identity">
            <AppstoreOutlined
              className="lr-history-wall-icon"
              aria-hidden="true"
            />
            <div>
              <RecordingText>{title}</RecordingText>
            </div>
          </div>
        ),
      },
      {
        title: "开始",
        dataIndex: "startedAt",
        width: stacked ? 96 : 115,
        minWidth: stacked ? 96 : 110,
        render: (value: string) => {
          const [date, time] = formatTime(value).split(" ");
          return (
            <div className="lr-history-wall-time">
              {date}
              <b>{time}</b>
            </div>
          );
        },
      },
      {
        title: "时长 / 大小",
        dataIndex: "durationMs",
        width: stacked ? 120 : 165,
        minWidth: stacked ? 120 : 160,
        render: (value: number, row) => (
          <>
            <RecordingDuration ms={value || null} />
            <div className="lr-history-spec">{formatBytes(row.sizeBytes)}</div>
          </>
        ),
      },
      {
        title: "状态",
        dataIndex: "state",
        width: stacked ? 96 : 145,
        minWidth: stacked ? 96 : 125,
        render: (state: WallRecording["state"], row) => (
          <RecordingStatusCell
            state={
              state === "saving" || state === "recovery_pending"
                ? "processing"
                : state
            }
            availability={row.availability}
            label={state === "recovery_pending" ? "待恢复" : undefined}
            detail={
              (row.error || state === "recovery_pending") && (
                <Typography.Text
                  type={state === "failed" ? "danger" : "warning"}
                >
                  {state === "completed" && row.error && "已保存部分录像。"}
                  {row.error ??
                    "录像暂无法校验或保存，可在录像目录可用后重新打开历史页重试"}
                </Typography.Text>
              )
            }
          />
        ),
      },
      {
        title: "操作",
        key: "actions",
        width: stacked ? 88 : 126,
        fixed: "right",
        render: (_, row) => (
          <RecordingActions
            playDisabled={
              row.state !== "completed" || !row.filePath || fileUnavailable(row)
            }
            directoryDisabled={
              row.state !== "completed" ||
              !row.filePath ||
              row.availability === "offline"
            }
            recordOnly={row.recordOnly}
            fileMissing={row.availability === "deleted"}
            deleteDisabled={
              row.state !== "completed" ||
              (!row.recordOnly &&
                (row.availability === "offline" ||
                  row.availability === "unknown" ||
                  row.availability === "checking"))
            }
            onPlay={() => void operate(row, "play")}
            onOpenDirectory={() => void operate(row, "open")}
            onDelete={() => operate(row, "delete")}
          />
        ),
      },
    ],
    [operate, stacked],
  );
  const { columns, components } = useHistoryColumns(
    wallColumns,
    stacked ? "stacked" : "regular",
  );

  return (
    <div
      ref={ref}
      className="lr-history-wall"
      data-layout={stacked ? "stacked" : layout.mode}
    >
      <Table<WallRecording>
        rowKey="id"
        columns={columns}
        components={components}
        dataSource={checkedItems}
        onRow={() => ({ inert: pending })}
        loading={spinner}
        locale={{ emptyText: "暂无直播墙录像" }}
        sticky={{ offsetScroll: 8 }}
        className="lr-history-list"
        scroll={{ x: "100%" }}
        pagination={{ ...pagination, showSizeChanger: false }}
      />
    </div>
  );
}
