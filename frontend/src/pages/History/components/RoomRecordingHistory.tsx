import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  App,
  Button,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Typography,
} from "antd";
import type { Dayjs } from "dayjs";
import { useLocation, useNavigate } from "react-router-dom";
import { fetchUploads, uploadRecording } from "../../../api/openlist";
import { verifyRecordings } from "../../../api/recordings";
import DirectoryPicker from "../../../components/DirectoryPicker";
import RouteLoading from "../../../components/RouteLoading";
import { useHistoryColumns, useHistoryLayout } from "./useHistoryLayout";
import {
  groupInset,
  selectionWidth,
} from "../../../utils/recording/historyLayout";
import { useRecordingAvailability } from "./useRecordingAvailability";
import { useRecordingStore } from "../../../stores/recordingStore";
import { useRoomStore } from "../../../stores/roomStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { retryUploadAndSync } from "../../../stores/uploadStore";
import { ApiError } from "../../../types/error";
import type {
  Recording,
  RecordingFilters,
  RecordingGroupBy,
} from "../../../types/recording";
import { describeError } from "../../../utils/error/errorMap";
import { hasWarning, recordingWarnings } from "./RecordingWarning";
import { createRecordingColumns } from "../../../utils/recording/recordingColumns";
import { roomSavesDanmaku } from "../../../utils/room/roomDanmaku";
import RecordingBackupExport from "./RecordingBackupExport";

const GroupedRecordingHistory = lazy(() => import("./GroupedRecordingHistory"));
const RecordingDateFilter = lazy(() => import("./RecordingDateFilter"));
const PipelineDrawer = lazy(() => import("./PipelineDrawer"));
const UploadErrorDetailsModal = lazy(() => import("./UploadErrorDetailsModal"));
const DanmakuPlayerModal = lazy(() =>
  import("../../../components/danmuku/DanmakuPlayerModal").then((module) => ({
    default: module.DanmakuPlayerModal,
  })),
);

export type RecordingGrouping = "none" | RecordingGroupBy;

export default function RoomRecordingHistory({
  grouping,
  hidden,
  filters,
  onFilterChange,
  onPageChange,
}: {
  grouping: RecordingGrouping;
  hidden: boolean;
  filters: RecordingFilters;
  onFilterChange: (patch: RecordingFilters) => void;
  onPageChange: (page: number, pageSize: number) => void;
}) {
  const { message } = App.useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    items,
    total,
    page,
    pageSize,
    loading,
    fetchHistory,
    invalidateRecordingGroups,
    openDirectory,
    renameRecording,
    removeRecording,
    batchRemove,
    exportCsv,
  } = useRecordingStore();
  const rooms = useRoomStore((s) => s.rooms);
  const globalDanmakuEnabled = useSettingsStore(
    (state) => state.settings?.danmaku?.enabled ?? false,
  );
  const [titleInput, setTitleInput] = useState("");
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [renaming, setRenaming] = useState<Recording | null>(null);
  const [danmakuRec, setDanmakuRec] = useState<Recording | null>(null);
  const roomsById = useMemo(
    () => new Map(rooms.map((r) => [r.id, r])),
    [rooms],
  );
  const danmakuRoom = danmakuRec ? roomsById.get(danmakuRec.roomId) : undefined;
  const [danmakuAt, setDanmakuAt] = useState<number>();
  const [renameValue, setRenameValue] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [pipelineRec, setPipelineRec] = useState<Recording | null>();
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [csvPickerOpen, setCsvPickerOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [uploadErrorRecording, setUploadErrorRecording] =
    useState<Recording | null>();

  useEffect(() => {
    setSelectedKeys([]);
  }, [grouping]);

  useEffect(() => {
    if (hidden || grouping !== "none") return;
    const params = new URLSearchParams(location.search);
    const focusId = params.get("focus");
    if (!focusId) return;
    const el = document.querySelector<HTMLElement>(
      `[data-rec-id="${CSS.escape(focusId)}"]`,
    );
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.animate(
      [
        { backgroundColor: "var(--lr-hover-bg)" },
        { backgroundColor: "transparent" },
      ],
      { duration: 2000 },
    );
    params.delete("focus");
    void navigate(
      {
        pathname: location.pathname,
        search: params.toString(),
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [grouping, hidden, items, location, navigate]);

  const roomLabel = useCallback(
    (r: Pick<Recording, "roomId" | "roomName">) =>
      r.roomName || roomsById.get(r.roomId)?.displayName || r.roomId,
    [roomsById],
  );

  const handleBatchDelete = async () => {
    setBatchBusy(true);
    try {
      const res = await batchRemove(selectedKeys.map(String));
      setSelectedKeys([]);
      if (res.failed.length) {
        message.warning(`已删除 ${res.deleted.length} 条，跳过 ${res.failed.length} 条。${res.failed[0]?.reason ?? ""}`);
      } else {
        message.success(`已删除 ${res.deleted.length} 条`);
      }
    } catch (e) {
      message.error(
        e instanceof ApiError
          ? describeError(e.code, e.message)
          : "批量删除失败",
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const retryUploadFor = useCallback(
    async (recordingId: string) => {
      try {
        const jobs = await fetchUploads(1, recordingId);
        const job = jobs.find((j) => j.recordingId === recordingId);
        if (!job) {
          message.warning("未找到该录制的上传任务");
          return;
        }
        const { requiresTwoFactor } = await retryUploadAndSync(job.id);
        if (requiresTwoFactor) {
          message.info("需要完成 2FA 验证后才能继续上传");
        } else {
          message.success("已触发重试");
        }
      } catch (e) {
        message.error(
          e instanceof ApiError ? describeError(e.code, e.message) : "重试失败",
        );
      }
    },
    [message],
  );

  const handleBatchVerify = useCallback(async () => {
    const ids = selectedKeys.map(String);
    if (ids.length === 0) return;
    try {
      const { accepted } = await verifyRecordings(ids);
      message.success(`已加入校验队列 ${accepted} 条`);
      setSelectedKeys([]);
      await fetchHistory();
    } catch (e) {
      message.error(
        e instanceof ApiError
          ? describeError(e.code, e.message)
          : "批量入队失败",
      );
    }
  }, [selectedKeys, message, fetchHistory]);

  const handleManualUpload = useCallback(
    async (recordingId: string) => {
      try {
        await uploadRecording(recordingId);
        message.success("已触发上传");
        if (grouping === "none") {
          void fetchHistory().catch(() =>
            message.error("历史列表刷新失败，请稍后重试"),
          );
        } else {
          invalidateRecordingGroups();
        }
      } catch (e) {
        const msg = e instanceof ApiError ? e.message : "上传失败";
        message.error(msg);
        if (msg.includes("源文件已删除")) {
          useRecordingStore.getState().patchRecordingUpload(recordingId, {
            status: "failed",
            progress: 0,
            remotePath: null,
            error: msg,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    },
    [message, fetchHistory, grouping, invalidateRecordingGroups],
  );

  const handleExportCsv = async (directory: string, fileName: string) => {
    setExporting(true);
    try {
      await exportCsv(directory, fileName);
      message.success("CSV 已导出");
    } catch (e) {
      message.error(
        e instanceof ApiError ? describeError(e.code, e.message) : "导出失败",
      );
    } finally {
      setExporting(false);
    }
  };

  const openDanmakuPlayer = useCallback((r: Recording, at?: number) => {
    setDanmakuRec(r);
    setDanmakuAt(at);
  }, []);

  const checkedItems = useRecordingAvailability(items, hidden || grouping !== "none");
  const { ref, layout } = useHistoryLayout();
  const columnsForLayout = useMemo(
    () =>
      createRecordingColumns({
        roomLabel,
        roomsById,
        openDirectory,
        removeRecording,
        renameRecording,
        message,
        handleManualUpload,
        handleUploadErrorDetail: setUploadErrorRecording,
        setRenaming,
        setRenameValue,
        setPipelineRec,
        retryUploadFor,
        openDanmakuPlayer,
      }),
    [
      roomLabel,
      roomsById,
      openDirectory,
      removeRecording,
      renameRecording,
      message,
      handleManualUpload,
      retryUploadFor,
      setUploadErrorRecording,
      setRenaming,
      setRenameValue,
      setPipelineRec,
      openDanmakuPlayer,
    ],
  );

  const columns = useMemo(
    () => columnsForLayout(layout),
    [columnsForLayout, layout],
  );
  const { columns: resizedColumns, components: resizableComponents } =
    useHistoryColumns(
      columns,
      layout.mode,
      grouping === "none" ? selectionWidth : groupInset,
    );

  const rowSelection = useMemo(
    () => ({
      columnWidth: selectionWidth,
      selectedRowKeys: selectedKeys,
      onChange: setSelectedKeys,
    }),
    [selectedKeys],
  );

  const pagination = {
    current: page,
    pageSize,
    total,
    showSizeChanger: true,
    onChange: onPageChange,
  };

  return (
    <div
      hidden={hidden}
      ref={ref}
      className="lr-history-room-list"
      data-layout={layout.mode}
    >
      <div className="lr-filter-bar lr-history-filters">
        <div className="lr-history-search">
          <Input.Search
            allowClear
            aria-label="搜索录制标题"
            placeholder="搜索录制标题"
            value={titleInput}
            onChange={(event) => {
              setTitleInput(event.target.value);
              if (!event.target.value) onFilterChange({ title: undefined });
            }}
            onSearch={(value) =>
              onFilterChange({ title: value.trim() || undefined })
            }
          />
          <Suspense fallback={<Input disabled placeholder="录制日期范围" />}>
            <RecordingDateFilter
              value={dateRange}
              onChange={(range) => {
                setDateRange(range);
                onFilterChange({
                  dateFrom: range?.[0].startOf("day").toISOString(),
                  dateTo: range?.[1].endOf("day").toISOString(),
                });
              }}
            />
          </Suspense>
          <Select
            allowClear
            aria-label="按直播间筛选"
            placeholder="按直播间筛选"
            value={filters.roomId}
            onChange={(roomId) => onFilterChange({ roomId })}
            options={rooms.map((r) => ({ value: r.id, label: r.displayName }))}
          />
        </div>
        <Space
          wrap
          className="lr-history-batch"
          data-selected={selectedKeys.length > 0}
        >
          <Button loading={exporting} onClick={() => setCsvPickerOpen(true)}>
            导出 CSV
          </Button>
          {csvPickerOpen && (
            <DirectoryPicker
              open
              title="导出 CSV"
              saveFile={{
                defaultName: `recordings-${new Date().toISOString().slice(0, 10)}`,
                extension: "csv",
              }}
              onClose={() => setCsvPickerOpen(false)}
              onPick={(directory, fileName) => void handleExportCsv(directory, fileName)}
            />
          )}
          <RecordingBackupExport
            selectedKeys={selectedKeys}
            disabled={batchBusy}
          />
          <Button
            disabled={batchBusy || selectedKeys.length === 0}
            onClick={() => void handleBatchVerify()}
          >
            重新校验
          </Button>
          <Popconfirm
            title={`确定删除所选 ${selectedKeys.length} 条录制？将连带删除文件且不可恢复。`}
            onConfirm={() => void handleBatchDelete()}
            disabled={selectedKeys.length === 0}
          >
            <Button
              danger
              disabled={batchBusy || selectedKeys.length === 0}
            >
              批量删除
              {selectedKeys.length > 0 ? ` (${selectedKeys.length})` : ""}
            </Button>
          </Popconfirm>
        </Space>
      </div>
      {grouping !== "none" ? (
        <Suspense fallback={<RouteLoading />}>
          <GroupedRecordingHistory
            key={JSON.stringify([grouping, filters])}
            grouping={grouping}
            filters={filters}
            roomLabel={roomLabel}
            open={openDanmakuPlayer}
            columns={resizedColumns}
            components={resizableComponents}
            hidden={hidden}
          />
        </Suspense>
      ) : (
        <Table
          rowKey="id"
          columns={resizedColumns}
          components={resizableComponents}
          dataSource={checkedItems}
          loading={loading}
          sticky={{ offsetScroll: 8 }}
          onRow={(r) =>
            ({ "data-rec-id": r.id }) as React.HTMLAttributes<HTMLElement>
          }
          rowSelection={rowSelection}
          className="lr-history-list"
          rowClassName={(row) => (hasWarning(row) ? "lr-history-alert" : "")}
          expandable={recordingWarnings(checkedItems, openDanmakuPlayer)}
          scroll={{ x: "100%" }}
          pagination={pagination}
        />
      )}
      {pipelineRec !== undefined && (
        <Suspense fallback={<RouteLoading label="正在加载管线详情" />}>
          <PipelineDrawer
            pipelineRec={pipelineRec}
            onClose={() => setPipelineRec(null)}
          />
        </Suspense>
      )}
      {danmakuRec ? (
        <Suspense fallback={<RouteLoading label="正在加载弹幕播放器" />}>
          <DanmakuPlayerModal
            key={`${danmakuRec.id}:${danmakuAt}`}
            recordingId={danmakuRec.id}
            platform={danmakuRec.platform}
            durationSeconds={(danmakuRec.metadata?.durationMs ?? 0) / 1000}
            roomId={danmakuRec.roomId}
            title={danmakuRec.streamTitle || danmakuRec.roomName}
            filePath={danmakuRec.filePath ?? undefined}
            hasDanmaku={
              danmakuRec.hasDanmaku ?? (danmakuRec.danmakuCount ?? 0) > 0
            }
            savesDanmaku={roomSavesDanmaku(danmakuRoom, globalDanmakuEnabled)}
            initialSecond={danmakuAt}
            onClose={() => setDanmakuRec(null)}
          />
        </Suspense>
      ) : null}
      <Modal
        title="重命名录制"
        open={renaming !== null}
        onCancel={() => setRenaming(null)}
        onOk={() => {
          if (!renaming) return;
          setRenameBusy(true);
          void renameRecording(renaming.id, renameValue)
            .then(() => {
              message.success("已重命名");
              setRenaming(null);
            })
            .catch((e) =>
              message.error(
                e instanceof ApiError
                  ? describeError(e.code, e.message)
                  : "重命名失败",
              ),
            )
            .finally(() => setRenameBusy(false));
        }}
        confirmLoading={renameBusy}
        destroyOnHidden
      >
        <Space orientation="vertical" style={{ width: "100%" }}>
          <Typography.Text type="secondary">
            重命名会同步修改录制文件名。
          </Typography.Text>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            placeholder="新标题"
          />
        </Space>
      </Modal>
      {uploadErrorRecording !== undefined && (
        <Suspense fallback={<RouteLoading label="正在加载上传错误详情" />}>
          <UploadErrorDetailsModal
            recording={uploadErrorRecording}
            onClose={() => setUploadErrorRecording(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
