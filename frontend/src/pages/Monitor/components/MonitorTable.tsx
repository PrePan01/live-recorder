import { Table, type TableRef } from "antd";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type UIEvent,
} from "react";
import { formatRelative } from "../../../utils/format";
import type { Room } from "../../../types/room";
import {
  monitorColumns,
  type MonitorRow,
  type MonitorListColumnsDeps,
} from "../../../utils/room/monitorListColumns";
import {
  RoomSortableProvider,
  SortableRoomTableRow,
  StaticRoomTableRow,
} from "../../../components/RoomSortable";

const rowKey = ({ room }: MonitorRow) => room.id;
const sortableTable = { body: { row: SortableRoomTableRow } };
const staticTable = { body: { row: StaticRoomTableRow } };
const tableScroll = { x: 1100 };
const tableSticky = { offsetScroll: 8 };

type Props = MonitorListColumnsDeps & {
  rooms: Room[];
  monitorRooms: Room[];
  manualSort: boolean;
  loading: boolean;
  reorderBusy: boolean;
  commitRoomOrder: (roomIds: string[]) => Promise<void>;
};

export function MonitorTable({
  rooms,
  monitorRooms,
  manualSort,
  loading,
  reorderBusy,
  commitRoomOrder,
  onManageRoom,
  favoriteRoom,
  checkRoomNow,
  startRoomRecording,
  handleWatch,
  onStopRoom,
  actingRoomId,
  actingAction,
  recentStop,
  message,
}: Props) {
  // Changing the drag provider remounts the table. Preserve its horizontal
  // position on narrow windows before the new table is painted.
  const table = useRef<TableRef>(null);
  const left = useRef(0);
  const rememberScroll = useCallback((event: UIEvent<HTMLElement>) => {
    left.current = event.currentTarget.scrollLeft;
  }, []);
  useLayoutEffect(() => {
    if (!left.current) return;
    const body = table.current?.nativeElement.querySelector(
      ".ant-table-body, .ant-table-content",
    );
    if (body) body.scrollLeft = left.current;
  }, [manualSort]);

  const actions = useMemo(
    () => ({
      onManageRoom,
      favoriteRoom,
      checkRoomNow,
      startRoomRecording,
      handleWatch,
      onStopRoom,
      message,
    }),
    [
      onManageRoom,
      favoriteRoom,
      checkRoomNow,
      startRoomRecording,
      handleWatch,
      onStopRoom,
      message,
    ],
  );
  const rows: MonitorRow[] = monitorRooms.map((room) => ({
    room,
    actions,
    acting: actingRoomId === room.id,
    action: actingRoomId === room.id ? actingAction : null,
    recentlyStopped: recentStop[room.id] !== undefined,
    relative: formatRelative(room.lastCheckedAt),
  }));

  return (
    <RoomSortableProvider
      allRooms={rooms}
      visibleRooms={monitorRooms}
      mode="table"
      disabled={reorderBusy}
      sortable={manualSort}
      onReorder={commitRoomOrder}
    >
      <Table
        ref={table}
        onScroll={rememberScroll}
        rowKey={rowKey}
        columns={monitorColumns}
        components={manualSort ? sortableTable : staticTable}
        dataSource={rows}
        loading={loading}
        sticky={tableSticky}
        scroll={tableScroll}
        pagination={false}
        size="middle"
      />
    </RoomSortableProvider>
  );
}
