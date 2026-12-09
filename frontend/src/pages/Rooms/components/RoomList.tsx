import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  App,
  Button,
  Drawer,
  Checkbox,
  Empty,
  Pagination,
  Spin,
  Space,
  Typography,
} from "antd";
import { ExclamationCircleFilled } from "@ant-design/icons";
import RoomManagementCard from "./RoomManagementCard";
import { useRoomStore } from "../../../stores/roomStore";
import { useTagStore } from "../../../stores/tagStore";
import type { Room } from "../../../types/room";
import { ApiError } from "../../../types/error";
import { describeError } from "../../../utils/error/errorMap";
import { RoomSortableProvider } from "../../../components/RoomSortable";
import { useRoomList } from "../hooks/useRoomList";
import RouteLoading from "../../../components/RouteLoading";
import "../rooms.css";

const RoomFilters = lazy(() => import("./RoomFilters"));
const BatchRoomPolicy = lazy(() => import("./BatchRoomPolicy"));
const RoomPlanTabs = lazy(() => import("./RoomPlanTabs"));

export default function RoomList({
  onAdd,
  onEdit,
}: {
  onAdd: () => void;
  onEdit: (room: Room) => void;
}) {
  const { message, modal } = App.useApp();
  const {
    rooms,
    loading,
    fetchRooms,
    removeRoom,
    reorderRooms,
    reorderBusy,
  } = useRoomStore();
  const [batchPolicyIds, setBatchPolicyIds] = useState<string[] | null>(null);
  const tags = useTagStore((s) => s.tags);
  const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [planRoom, setPlanRoom] = useState<Room | null>(null);
  useEffect(() => {
    void fetchRooms().catch(() => message.error("直播间列表加载失败"));
  }, [fetchRooms, message]);

  useEffect(() => {
    void useTagStore
      .getState()
      .load()
      .catch(() => undefined);
  }, []);

  const list = useRoomList(rooms);
  const { pageSize, setPageSize, setPage, currentPage, filtered, paginated } = list;

  const commitRoomOrder = async (roomIds: string[]) => {
    try {
      await reorderRooms(roomIds);
    } catch {
      message.error("排序保存失败，已恢复服务端顺序");
    }
  };

  const confirmDeleteRooms = useCallback(
    (targets: Room[]) => {
      if (targets.length === 0) {
        return message.warning("请先选择要操作的直播间");
      }
      const recording = targets.filter(
        (r) =>
          r.monitorState === "recording" || r.monitorState === "reconnecting",
      );
      const multiple = targets.length > 1;
      modal.confirm({
        title:
          recording.length > 0
            ? multiple
              ? `所选直播间中有 ${recording.length} 个正在录制，确定删除？`
              : "该直播间正在录制，确定删除？"
            : multiple
              ? `确定删除所选 ${targets.length} 个直播间？`
              : "确定删除该直播间？",
        icon:
          recording.length > 0 ? (
            <ExclamationCircleFilled style={{ color: "#faad14" }} />
          ) : undefined,
        content:
          recording.length > 0
            ? "删除会先停止录制并保存已录内容，随后删除直播间。"
            : "删除后不可恢复。",
        okText: recording.length > 0 ? "停止录制并删除" : "删除",
        okButtonProps: { danger: true },
        cancelText: "取消",
        onOk: async () => {
          setBatchBusy(true);
          try {
            for (const room of targets) await removeRoom(room.id);
            setSelectedKeys([]);
            message.success(`已删除 ${targets.length} 个直播间`);
          } catch (e) {
            message.error(
              e instanceof ApiError
                ? describeError(e.code, e.message)
                : "删除失败",
            );
          } finally {
            setBatchBusy(false);
          }
        },
      });
    },
    [message, modal, removeRoom],
  );

  const selectRoom = useCallback((id: string, checked: boolean) => {
    setSelectedKeys((keys) =>
      checked ? [...new Set([...keys, id])] : keys.filter((key) => key !== id),
    );
  }, []);
  const selectedIds = useMemo(() => {
    const available = new Set(rooms.map((room) => room.id));
    return new Set(selectedKeys.map(String).filter((id) => available.has(id)));
  }, [selectedKeys, rooms]);
  const selectedVisible = paginated.filter((room) =>
    selectedIds.has(room.id),
  ).length;

  const batchActions = (
    <>
      <Button
        disabled={selectedIds.size === 0 || batchBusy}
        onClick={() => setBatchPolicyIds([...selectedIds])}
      >
        批量设置
      </Button>
      <Button
        danger
        disabled={selectedIds.size === 0 || batchBusy}
        onClick={() =>
          confirmDeleteRooms(rooms.filter((room) => selectedIds.has(room.id)))
        }
      >
        批量删除
      </Button>
      {selectedIds.size > 0 ? (
        <Typography.Text type="secondary">
          已选 {selectedIds.size} 项
        </Typography.Text>
      ) : null}
    </>
  );

  return (
    <>
      <Suspense
        fallback={
          <Space className="lr-filter-bar" wrap>
            <Spin size="small" aria-label="正在加载筛选条件" />
            {batchActions}
          </Space>
        }
      >
        <RoomFilters list={list} tags={tags}>
          {batchActions}
        </RoomFilters>
      </Suspense>
      <div className="lr-rooms-list-toolbar">
        <Checkbox
          checked={paginated.length > 0 && selectedVisible === paginated.length}
          indeterminate={
            selectedVisible > 0 && selectedVisible < paginated.length
          }
          disabled={!paginated.length}
          onChange={(event) => {
            const visible = new Set(paginated.map((room) => room.id));
            setSelectedKeys((keys) =>
              event.target.checked
                ? [...new Set([...keys, ...visible])]
                : keys.filter((key) => !visible.has(String(key))),
            );
          }}
        >
          选择本页
        </Checkbox>
        <span>{filtered.length} 个直播间</span>
      </div>
      <Spin spinning={loading}>
        <RoomSortableProvider
          allRooms={rooms}
          visibleRooms={paginated}
          mode="management"
          disabled={reorderBusy}
          onReorder={commitRoomOrder}
        >
          <div className="lr-room-management-list">
            {paginated.map((room) => (
              <RoomManagementCard
                key={room.id}
                room={room}
                selected={selectedIds.has(room.id)}
                onSelect={selectRoom}
                onEdit={onEdit}
                onPlans={setPlanRoom}
                onDelete={confirmDeleteRooms}
              />
            ))}
            {!paginated.length && (
              <Empty
                description={
                  rooms.length
                    ? "没有符合筛选条件的直播间"
                    : "添加第一个直播间，开始安排录制"
                }
              >
                {!rooms.length && (
                  <Button type="primary" onClick={onAdd}>
                    添加直播间
                  </Button>
                )}
              </Empty>
            )}
          </div>
        </RoomSortableProvider>
      </Spin>
      <Pagination
        className="lr-rooms-pagination"
        current={currentPage}
        pageSize={pageSize}
        total={filtered.length}
        showSizeChanger
        pageSizeOptions={[10, 20, 50, 100, 200]}
        showTotal={(total) => `共 ${total} 个直播间`}
        onChange={(nextPage, size) => {
          setPage(nextPage);
          setPageSize(size);
        }}
      />
      {batchPolicyIds && (
        <Suspense fallback={<RouteLoading label="正在加载批量设置" />}>
          <BatchRoomPolicy
            ids={batchPolicyIds}
            onClose={() => setBatchPolicyIds(null)}
          />
        </Suspense>
      )}
      <Drawer
        title={`计划：${planRoom?.displayName ?? ""}`}
        open={planRoom !== null}
        size={720}
        onClose={() => setPlanRoom(null)}
      >
        {planRoom && (
          <Suspense fallback={<RouteLoading label="正在加载录制计划" />}>
            <RoomPlanTabs key={planRoom.id} roomId={planRoom.id} />
          </Suspense>
        )}
      </Drawer>
    </>
  );
}
