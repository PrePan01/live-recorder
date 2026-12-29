import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { App, Empty, Pagination, Spin, Table } from "antd";
import {
  hasWarning,
  recordingWarnings,
  type OpenRecording,
} from "./RecordingWarning";
import RecordingGroupPanel from "./RecordingGroupPanel";
import GroupedRecordingRow from "./GroupedRecordingRow";
import { afterGroupedRows } from "./groupedRowQueue";
import RoomAvatar from "../../Monitor/components/RoomAvatar";
import { PlatformIcon } from "../../../components/PlatformLogo";
import type { Platform, Room } from "../../../types/room";
import { PLATFORM_LABEL } from "../../../constant/platformDisplayConstants";
import { usePageChange } from "../../../hooks/usePageChange";
import dayjs from "dayjs";
import {
  useCachedHistoryPage,
  type HistoryPageSource,
} from "../../../hooks/useCachedHistoryPage";
import {
  recordingGroupPages,
  recordingHistoryPages,
} from "../../../stores/historyPages";
import { useRecordingAvailability } from "./useRecordingAvailability";
import { useRecordingStore } from "../../../stores/recordingStore";
import type {
  Recording,
  RecordingFilters,
  RecordingGroup,
  RecordingGroupBy,
  RecordingPage,
} from "../../../types/recording";

type TableLayout = Pick<
  ComponentProps<typeof Table<Recording>>,
  "columns" | "components"
> & { open: OpenRecording };
type PageRequest = { page: number; pageSize: number };

function useRecordingPage<Query extends object, Item>(
  cache: HistoryPageSource<Query & PageRequest, RecordingPage<Item>>,
  filters: Query,
  hidden: boolean,
  errorMessage: string,
) {
  const { message } = App.useApp();
  const revision = useRecordingStore((s) => s.groupedHistoryRevision);
  const [request, setRequest] = useState<PageRequest>({
    page: 1,
    pageSize: 20,
  });
  const query = useMemo(() => ({ ...filters, ...request }), [filters, request]);
  const onLoad = useCallback(
    (next: RecordingPage<Item>) => {
      const lastPage = Math.max(1, Math.ceil(next.total / next.pageSize));
      const page = Math.min(next.page, lastPage);
      if (page !== request.page)
        setRequest({ page, pageSize: request.pageSize });
    },
    [request],
  );
  const onError = useCallback(() => {
    message.error(errorMessage);
  }, [errorMessage, message]);
  const { result, loading } = useCachedHistoryPage(cache, query, {
    enabled: !hidden,
    revision: `groups:${revision}`,
    onLoad,
    onError,
  });

  return {
    result,
    loading,
    pagination: {
      current: result?.page ?? request.page,
      pageSize: result?.pageSize ?? request.pageSize,
      total: result?.total ?? 0,
      onChange: (nextPage: number, nextPageSize: number) => {
        setRequest({
          page:
            nextPageSize === (result?.pageSize ?? request.pageSize)
              ? nextPage
              : 1,
          pageSize: nextPageSize,
        });
      },
    },
  };
}

const RecordingGroupTable = memo(function RecordingGroupTable({
  filters,
  group,
  onReady,
  columns,
  components,
  open,
  hidden,
}: TableLayout & {
  filters: RecordingFilters;
  onReady: () => void;
  group: RecordingGroup;
  hidden: boolean;
}) {
  const { roomId, sessionId, recordingId } = group;
  const query = useMemo(
    () => ({
      ...filters,
      roomId,
      sessionId: sessionId ?? filters.sessionId,
      recordingId: recordingId ?? undefined,
    }),
    [filters, roomId, sessionId, recordingId],
  );
  const { result, loading, pagination } = useRecordingPage(
    recordingHistoryPages,
    query,
    hidden,
    "组内录制加载失败，请稍后重试",
  );

  const checkedItems = useRecordingAvailability(result?.items, hidden);
  const table = useRef<React.ComponentRef<typeof Table>>(null);
  const [pageHeight, setPageHeight] = useState<number>();
  const tableComponents = useMemo(
    () => ({ ...components, body: { row: GroupedRecordingRow } }),
    [components],
  );
  useEffect(() => {
    if (!loading) return afterGroupedRows(onReady);
  }, [loading, onReady]);

  // Keep an already open group in place while switching pages.
  if (loading)
    return pageHeight ? (
      <div style={{ height: pageHeight, textAlign: "center" }}>
        <Spin />
      </div>
    ) : null;
  return (
    <Table
      ref={table}
      rowKey="id"
      size="small"
      columns={columns}
      components={tableComponents}
      dataSource={checkedItems}
      pagination={{
        ...pagination,
        onChange: (page, size) => {
          setPageHeight(table.current?.nativeElement.offsetHeight);
          pagination.onChange(page, size);
        },
        hideOnSinglePage: true,
        showSizeChanger: false,
      }}
      sticky={{ offsetScroll: 8 }}
      className="lr-history-list"
      rowClassName={(row) => (hasWarning(row) ? "lr-history-alert" : "")}
      expandable={recordingWarnings(checkedItems, open)}
      scroll={{ x: "100%" }}
    />
  );
});

function GroupHeader({
  group,
  room,
  platform,
  avatarUrl,
  byRoom,
}: {
  group: RecordingGroup;
  room: string;
  platform?: Platform;
  avatarUrl?: string | null;
  byRoom: boolean;
}) {
  const [missingIcon, setMissingIcon] = useState<Platform>();
  const title = group.streamTitle || "未命名场次";
  const roomName = (
    <span className="lr-history-group-room" title={room}>
      {platform && (
        <span onErrorCapture={() => setMissingIcon(platform)}>
          {missingIcon === platform ? (
            PLATFORM_LABEL[platform]
          ) : (
            <PlatformIcon platform={platform} size={byRoom ? 18 : 16} />
          )}
        </span>
      )}
      <span>{room}</span>
    </span>
  );
  return (
    <span className="lr-history-group">
      <span className="lr-history-art">
        {platform ? (
          <RoomAvatar
            platform={platform}
            roomId={group.roomId}
            avatarUrl={avatarUrl}
            size={48}
            name={room}
          />
        ) : (
          <span className="lr-room-avatar">{Array.from(room)[0]}</span>
        )}
      </span>
      <span className="lr-history-group-info">
        {byRoom ? (
          <strong>{roomName}</strong>
        ) : (
          <strong title={title}>{title}</strong>
        )}
        <span className="lr-history-group-meta">
          {!byRoom && roomName}
          <span>最近录制 {dayjs(group.startedAt).format("MM-DD HH:mm")}</span>
        </span>
      </span>
      <span className="lr-history-group-count">
        <b>{group.count}</b> 段
      </span>
    </span>
  );
}

export default function GroupedRecordingHistory({
  grouping,
  filters,
  roomLabel,
  roomsById,
  columns,
  components,
  open,
  hidden,
}: TableLayout & {
  grouping: RecordingGroupBy;
  filters: RecordingFilters;
  roomsById: ReadonlyMap<string, Room>;
  roomLabel: (group: Pick<RecordingGroup, "roomId" | "roomName">) => string;
  hidden: boolean;
}) {
  const query = useMemo(
    () => ({ ...filters, groupBy: grouping }),
    [filters, grouping],
  );
  const { result, loading, pagination } = useRecordingPage(
    recordingGroupPages,
    query,
    hidden,
    "录制分组加载失败，请稍后重试",
  );
  const { pagination: pager, visible, pending, spinner } = usePageChange(
    pagination.onChange,
    { items: result?.items, ...pagination },
    { loading, scope: hidden },
  );
  const byRoom = grouping === "room";

  return (
    <Spin {...spinner}>
      {visible?.length ? (
        <div className="lr-history-groups" key={pager.current} inert={pending}>
          {visible.map((group) => {
            const room = roomsById.get(group.roomId);
            const source = group.platform ?? room?.platform;
            const platform =
              source && Object.hasOwn(PLATFORM_LABEL, source)
                ? source
                : undefined;
            return (
              <RecordingGroupPanel
                key={JSON.stringify([
                  group.roomId,
                  group.sessionId,
                  group.recordingId,
                ])}
                className={platform && `lr-group-${platform}`}
                label={
                  <GroupHeader
                    group={group}
                    room={roomLabel(group)}
                    platform={platform}
                    avatarUrl={room?.avatarUrl}
                    byRoom={byRoom}
                  />
                }
              >
                {(onReady) => (
                  <RecordingGroupTable
                    onReady={onReady}
                    group={group}
                    open={open}
                    filters={filters}
                    columns={columns}
                    components={components}
                    hidden={hidden}
                  />
                )}
              </RecordingGroupPanel>
            );
          })}
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />
      )}
      {!!pager.total && (
        <nav aria-label={byRoom ? "直播间分页" : "场次分页"}>
          <Pagination
            className="lr-history-group-pagination"
            {...pager}
            showSizeChanger
            showTotal={(total) =>
              byRoom ? `共 ${total} 个直播间` : `共 ${total} 场`
            }
          />
        </nav>
      )}
    </Spin>
  );
}
