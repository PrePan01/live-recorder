import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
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
import RouteLoading from "../../../components/RouteLoading";
import { useResizableColumns } from "../../../hooks/useResizableColumns";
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
import { buildRecordingColumns } from "../../../utils/recording/recordingColumns";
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
}: {
  grouping: RecordingGrouping;
  hidden: boolean;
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
  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const [titleInput, setTitleInput] = useState("");
  const [titleSearch, setTitleSearch] = useState("");
  const linkedRoomId = new URLSearchParams(location.search).get("roomId") ?? undefined;
  const [roomId, setRoomId] = useState(linkedRoomId);
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [renaming, setRenaming] = useState<Recording | null>(null);
  const [danmakuRec, setDanmakuRec] = useState<Recording | null>(null);
  const danmakuRoom = danmakuRec
    ? rooms.find((room) => room.id === danmakuRec.roomId)
    : undefined;
  const [danmakuAt, setDanmakuAt] = useState(0);
  const [renameValue, setRenameValue] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [pipelineRec, setPipelineRec] = useState<Recording | null>();
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [, setTick] = useState(0);
  const [uploadErrorRecording, setUploadErrorRecording] =
    useState<Recording | null>();

  useEffect(() => setRoomId(linkedRoomId), [linkedRoomId]);

  useEffect(() => {
    const hasRecording = items.some(
      (r) => r.state === "recording" || r.state === "reconnecting",
    );
    if (!hasRecording) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      setTick((t) => t + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [items]);

  const filters = useMemo<RecordingFilters>(
    () => ({
      title: titleSearch || undefined,
      roomId,
      dateFrom: dateRange?.[0].startOf("day").toISOString(),
      dateTo: dateRange?.[1].endOf("day").toISOString(),
    }),
    [titleSearch, roomId, dateRange],
  );

  useEffect(() => {
    if (grouping !== "none") return;
    void fetchHistory({ ...filters, page: 1 }).catch(() =>
      message.error("历史列表加载失败，请稍后重试"),
    );
  }, [fetchHistory, filters, grouping, message]);

  useEffect(() => {
    if (rooms.length === 0) void fetchRooms().catch(() => undefined);
  }, [fetchRooms, rooms.length]);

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
      [{ backgroundColor: "var(--lr-hover-bg)" }, { backgroundColor: "transparent" }],
      { duration: 2000 },
    );
    params.delete("focus");
    void navigate(
      { pathname: location.pathname, search: params.toString(), hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [grouping, hidden, items, location, navigate]);

  const roomName = useMemo(
    () => new Map(rooms.map((r) => [r.id, r.displayName])),
    [rooms],
  );
  const roomLabel = useCallback(
    (r: Pick<Recording, "roomId" | "roomName">) =>
      r.roomName || roomName.get(r.roomId) || r.roomId,
    [roomName],
  );

  const handleBatchDelete = async () => {
    setBatchBusy(true);
    try {
      const res = await batchRemove(selectedKeys.map(String));
      setSelectedKeys([]);
      message.success(
        `已删除 ${res.deleted.length} 条${res.failed.length > 0 ? `，失败 ${res.failed.length} 条` : ""}`,
      );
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
        const jobs = await fetchUploads(50);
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

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const csv = await exportCsv();
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `recordings-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      message.success("CSV 已导出");
    } catch (e) {
      message.error(
        e instanceof ApiError ? describeError(e.code, e.message) : "导出失败",
      );
    } finally {
      setExporting(false);
    }
  };

  const columns = useMemo(
    () =>
      buildRecordingColumns({
        roomLabel,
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
        openDanmakuPlayer: (r, at) => {
          setDanmakuRec(r);
          setDanmakuAt(at ?? 0);
        },
      }),
    [
      roomLabel,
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
      setDanmakuRec,
      setDanmakuAt,
    ],
  );

  const { columns: resizedColumns, components: resizableComponents } =
    useResizableColumns<Recording>(columns);

  const pagination = {
    current: page,
    pageSize,
    total,
    showSizeChanger: true,
    onChange: (p: number, ps: number) =>
      void fetchHistory({ page: p, pageSize: ps, roomId }).catch(() =>
        message.error("历史列表加载失败，请稍后重试"),
      ),
  };

  return (
    <div hidden={hidden}>
      <Space className="lr-filter-bar" wrap>
        <Input.Search
          allowClear
          aria-label="搜索录制标题"
          placeholder="搜索录制标题"
          style={{ width: 240 }}
          value={titleInput}
          onChange={(event) => {
            setTitleInput(event.target.value);
            if (!event.target.value) setTitleSearch("");
          }}
          onSearch={(value) => setTitleSearch(value.trim())}
        />
        <Select
          allowClear
          aria-label="按直播间筛选"
          placeholder="按直播间筛选"
          style={{ width: 200 }}
          value={roomId}
          onChange={setRoomId}
          options={rooms.map((r) => ({ value: r.id, label: r.displayName }))}
        />
        <Suspense
          fallback={<Input disabled style={{ width: 220 }} placeholder="录制日期范围" />}
        >
          <RecordingDateFilter value={dateRange} onChange={setDateRange} />
        </Suspense>
        <Button loading={exporting} onClick={() => void handleExportCsv()}>
          导出 CSV
        </Button>
        <RecordingBackupExport
          selectedKeys={selectedKeys}
          disabled={batchBusy}
        />
        <Button
          disabled={batchBusy || selectedKeys.length === 0}
          onClick={() => void handleBatchVerify()}
        >
          批量重新校验
        </Button>
        <Popconfirm
          title={`确定删除所选 ${selectedKeys.length} 条录制？将连带删除文件且不可恢复。`}
          onConfirm={() => void handleBatchDelete()}
          disabled={selectedKeys.length === 0}
        >
          <Button danger disabled={batchBusy || selectedKeys.length === 0}>
            批量删除
            {selectedKeys.length > 0 ? ` (${selectedKeys.length})` : ""}
          </Button>
        </Popconfirm>
      </Space>
      {grouping !== "none" ? (
        <Suspense fallback={<RouteLoading />}>
          <GroupedRecordingHistory
            key={JSON.stringify([grouping, filters])}
            grouping={grouping}
            filters={filters}
            roomLabel={roomLabel}
            columns={resizedColumns}
            components={resizableComponents}
          />
        </Suspense>
      ) : (
        <Table
          rowKey="id"
          columns={resizedColumns}
          components={resizableComponents}
          dataSource={items}
          loading={loading}
          sticky={{ offsetScroll: 8 }}
          onRow={(r) =>
            ({ "data-rec-id": r.id }) as React.HTMLAttributes<HTMLElement>
          }
          rowSelection={{
            selectedRowKeys: selectedKeys,
            onChange: setSelectedKeys,
          }}
          scroll={{ x: 1400 }}
          pagination={pagination}
        />
      )}
      {pipelineRec !== undefined && (
        <Suspense fallback={<RouteLoading label="正在加载管线详情" />}>
          <PipelineDrawer pipelineRec={pipelineRec} onClose={() => setPipelineRec(null)} />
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
