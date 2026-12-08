import { useCallback, useEffect, useState, type ComponentProps } from "react";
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
import dayjs from "dayjs";
import { fetchRecordingGroups, fetchRecordings } from "../../../api/recordings";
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
>;
type LoadPage<T> = (
  page: number,
  pageSize: number,
  signal: AbortSignal,
) => Promise<RecordingPage<T>>;

function useRecordingPage<T>(loadPage: LoadPage<T>, errorMessage: string) {
  const { message } = App.useApp();
  const revision = useRecordingStore((s) => s.groupedHistoryRevision);
  const [request, setRequest] = useState({ page: 1, pageSize: 20 });
  const [result, setResult] = useState<RecordingPage<T>>();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const { page, pageSize } = request;
    const controller = new AbortController();
    void loadPage(page, pageSize, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        const lastPage = Math.max(1, Math.ceil(next.total / next.pageSize));
        if (next.page > lastPage) {
          setRequest({ page: lastPage, pageSize });
          return;
        }
        if (next.page !== page) setRequest({ page: next.page, pageSize });
        setResult(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) message.error(errorMessage);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loadPage, request, revision, errorMessage, message]);

  return {
    result,
    loading,
    pagination: {
      current: result?.page ?? request.page,
      pageSize: result?.pageSize ?? request.pageSize,
      total: result?.total ?? 0,
      onChange: (nextPage: number, nextPageSize: number) => {
        setLoading(true);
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
}: TableLayout & { filters: RecordingFilters; group: RecordingGroup }) {
  const { roomId, sessionId, recordingId } = group;
  const loadPage = useCallback<LoadPage<Recording>>(
    (page, pageSize, signal) =>
      fetchRecordings(
        {
          ...filters,
          roomId,
          sessionId: sessionId ?? filters.sessionId,
          recordingId: recordingId ?? undefined,
          page,
          pageSize,
        },
        signal,
      ),
    [filters, roomId, sessionId, recordingId],
  );
  const { result, loading, pagination } = useRecordingPage(
    loadPage,
    "组内录制加载失败，请稍后重试",
  );

  return (
    <Table
      rowKey="id"
      size="small"
      columns={columns}
      components={components}
      dataSource={result?.items}
      loading={loading}
      pagination={{
        ...pagination,
        hideOnSinglePage: true,
        showSizeChanger: false,
      }}
      sticky={{ offsetScroll: 8 }}
      scroll={{ x: 1400 }}
    />
  );
}

export default function GroupedRecordingHistory({
  grouping,
  filters,
  roomLabel,
  columns,
  components,
}: TableLayout & {
  grouping: RecordingGroupBy;
  filters: RecordingFilters;
  roomLabel: (group: Pick<RecordingGroup, "roomId" | "roomName">) => string;
}) {
  const loadPage = useCallback<LoadPage<RecordingGroup>>(
    (page, pageSize, signal) =>
      fetchRecordingGroups(
        {
          ...filters,
          groupBy: grouping,
          page,
          pageSize,
        },
        signal,
      ),
    [filters, grouping],
  );
  const { result, loading, pagination } = useRecordingPage(
    loadPage,
    "录制分组加载失败，请稍后重试",
  );
  const byRoom = grouping === "room";

  return (
    <Spin spinning={loading}>
      {result?.items.length ? (
        <Collapse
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
                filters={filters}
                columns={columns}
                components={components}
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
