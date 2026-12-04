import { useCallback, useEffect, useMemo, useState } from "react";
import {
  App,
  Button,
  Collapse,
  DatePicker,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Typography,
} from "antd";
import dayjs from "dayjs";
import { fetchUploads, uploadRecording } from "../../../api/openlist";
import { verifyRecordings } from "../../../api/recordings";
import { DanmakuPlayerModal } from "../../../components/danmuku/DanmakuPlayerModal";
import { useResizableColumns } from "../../../hooks/useResizableColumns";
import { useRecordingStore } from "../../../stores/recordingStore";
import { useRoomStore } from "../../../stores/roomStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { retryUploadAndSync } from "../../../stores/uploadStore";
import { ApiError } from "../../../types/error";
import type { Recording } from "../../../types/recording";
import { describeError } from "../../../utils/error/errorMap";
import { buildRecordingColumns } from "../../../utils/recording/recordingColumns";
import { roomSavesDanmaku } from "../../../utils/room/roomDanmaku";
import PipelineDrawer from "./PipelineDrawer";
import RecordingBackupExport from "./RecordingBackupExport";
import UploadErrorDetailsModal from "./UploadErrorDetailsModal";

export default function RoomRecordingHistory({
  grouped,
  hidden,
}: {
  grouped: boolean;
  hidden: boolean;
}) {
  const { message } = App.useApp();
  const {
    items,
    total,
    page,
    pageSize,
    loading,
    fetchHistory,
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
  // 支持 /history?roomId= 深链（设置页告警「查看」入口落点，仅初始化读取一次）。
  const [roomId, setRoomId] = useState<string | undefined>(
    () =>
      new URLSearchParams(window.location.search).get("roomId") ?? undefined,
  );
  const [dateRange, setDateRange] = useState<[dayjs.Dayjs, dayjs.Dayjs] | null>(
    null,
  );
  const [renaming, setRenaming] = useState<Recording | null>(null);
  const [danmakuRec, setDanmakuRec] = useState<Recording | null>(null);
  const danmakuRoom = danmakuRec
    ? rooms.find((room) => room.id === danmakuRec.roomId)
    : undefined;
  const [danmakuAt, setDanmakuAt] = useState(0);
  const [renameValue, setRenameValue] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [pipelineRec, setPipelineRec] = useState<Recording | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [, setTick] = useState(0);
  const [uploadErrorRecording, setUploadErrorRecording] =
    useState<Recording | null>(null);

  // 录制中记录时长本地走时：每秒重渲染一次，不再依赖后端每秒 SSE（QA 性能建议③）。
  useEffect(() => {
    const hasRecording = items.some(
      (r) => r.state === "recording" || r.state === "reconnecting",
    );
    if (!hasRecording) return;
    const timer = setInterval(() => {
      // 后台不刷相对时间（表格无人观看）；回前台下一次心跳即更新。
      if (document.visibilityState !== "visible") return;
      setTick((t) => t + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [items]);

  useEffect(() => {
    const q: {
      page: number;
      title?: string;
      roomId?: string;
      dateFrom?: string;
      dateTo?: string;
    } = {
      page: 1,
      title: titleSearch || undefined,
      roomId,
      dateFrom: dateRange
        ? dateRange[0].startOf("day").toISOString()
        : undefined,
      dateTo: dateRange ? dateRange[1].endOf("day").toISOString() : undefined,
    };
    void fetchHistory(q).catch(() =>
      message.error("历史列表加载失败，请稍后重试"),
    );
    if (rooms.length === 0) void fetchRooms();
  }, [fetchHistory, titleSearch, roomId, dateRange]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const focusId = params.get("focus");
    if (!focusId || items.length === 0) return;
    const el = document.querySelector(
      `[data-rec-id="${focusId}"]`,
    ) as HTMLElement | null;
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.style.transition = "background 1s ease";
      el.style.background = "var(--lr-hover-bg)";
      setTimeout(() => {
        el.style.background = "";
      }, 2000);
    }
    window.history.replaceState({}, "", "/history");
  }, [items]);

  const roomName = useMemo(
    () => new Map(rooms.map((r) => [r.id, r.displayName])),
    [rooms],
  );
  const roomLabel = useCallback(
    (r: Recording) => r.roomName || roomName.get(r.roomId) || r.roomId,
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
        void fetchHistory().catch(() =>
          message.error("历史列表刷新失败，请稍后重试"),
        );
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
    [message, fetchHistory],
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

  const groups = useMemo(() => {
    const map = new Map<string, Recording[]>();
    items.forEach((r) => {
      const key = r.streamSessionId ?? r.id;
      map.set(key, [...(map.get(key) ?? []), r]);
    });
    return [...map.entries()].map(([sessionId, recs]) => ({ sessionId, recs }));
  }, [items]);

  const { columns: resizedColumns, components: resizableComponents } =
    useResizableColumns<Recording>(columns);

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
        <DatePicker.RangePicker
          aria-label="录制日期范围"
          style={{ width: 220 }}
          value={dateRange}
          onChange={(v) => setDateRange(v as [dayjs.Dayjs, dayjs.Dayjs] | null)}
        />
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
      {grouped ? (
        <Collapse
          items={groups.map(({ sessionId, recs }) => ({
            key: sessionId,
            label: (
              <Space>
                <Typography.Text strong>
                  {recs[0].streamTitle || "未命名场次"}
                </Typography.Text>
                <Typography.Text type="secondary">
                  {dayjs(recs[0].startedAt).format("MM-DD HH:mm")} ·{" "}
                  {recs.length} 段 · {roomLabel(recs[0])}
                </Typography.Text>
              </Space>
            ),
            children: (
              <Table
                rowKey="id"
                size="small"
                columns={resizedColumns}
                components={resizableComponents}
                dataSource={recs}
                pagination={false}
                sticky={{ offsetScroll: 8 }}
                scroll={{ x: 1400 }}
              />
            ),
          }))}
        />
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
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            onChange: (p, ps) =>
              void fetchHistory({ page: p, pageSize: ps, roomId }).catch(() =>
                message.error("历史列表加载失败，请稍后重试"),
              ),
          }}
        />
      )}
      <PipelineDrawer
        pipelineRec={pipelineRec}
        onClose={() => setPipelineRec(null)}
      />
      {danmakuRec ? (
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
      <UploadErrorDetailsModal
        recording={uploadErrorRecording}
        onClose={() => setUploadErrorRecording(null)}
      />
    </div>
  );
}
