import { useCallback, useMemo, useState, type ComponentProps } from "react";
import {
  App,
  Collapse,
  Empty,
  Pagination,
  Space,
  Spin,
  Table,
  Typography,
} from "antd";
import {
  hasWarning,
  recordingWarnings,
  type OpenRecording,
} from "./RecordingWarning";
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

function RecordingGroupTable({
  filters,
  group,
  columns,
  components,
  open,
  hidden,
}: TableLayout & {
  filters: RecordingFilters;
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
  return (
    <Table
      rowKey="id"
      size="small"
      columns={columns}
      components={components}
      dataSource={checkedItems}
      loading={loading}
      pagination={{
        ...pagination,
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
}

export default function GroupedRecordingHistory({
  grouping,
  filters,
  roomLabel,
  columns,
  components,
  open,
  hidden,
}: TableLayout & {
  grouping: RecordingGroupBy;
  filters: RecordingFilters;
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
  const byRoom = grouping === "room";

  return (
    <Spin spinning={loading}>
      {result?.items.length ? (
        <Collapse
          className="lr-history-groups"
          key={result.page}
          destroyOnHidden
          items={result.items.map((group) => ({
            key: JSON.stringify([
              group.roomId,
              group.sessionId,
              group.recordingId,
            ]),
            label: (
              <Space>
                <Typography.Text strong>
                  {byRoom
                    ? roomLabel(group)
                    : group.streamTitle || "未命名场次"}
                </Typography.Text>
                <Typography.Text type="secondary">
                  {byRoom ? (
                    `${group.count} 段`
                  ) : (
                    <>
                      {dayjs(group.startedAt).format("MM-DD HH:mm")} ·{" "}
                      {group.count} 段 · {roomLabel(group)}
                    </>
                  )}
                </Typography.Text>
              </Space>
            ),
            children: (
              <RecordingGroupTable
                group={group}
                open={open}
                filters={filters}
                columns={columns}
                components={components}
                hidden={hidden}
              />
            ),
          }))}
        />
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />
      )}
      {!!result?.total && (
        <nav aria-label={byRoom ? "直播间分页" : "场次分页"}>
          <Pagination
            className="lr-history-group-pagination"
            {...pagination}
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
