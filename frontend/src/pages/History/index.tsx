import { retryableLazy } from "../../routes/retryableLazy";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { App, Switch, Typography } from "antd";
import { useLocation } from "react-router-dom";
import MemphisRadioGroup from "../../components/MemphisRadioGroup";
import RouteLoading from "../../components/RouteLoading";
import { useDeferredContentRender } from "../../hooks/useDeferredContentRender";
import { getRouteLoader, preloadRoute } from "../../routes/preload";
import { useRecordingStore } from "../../stores/recordingStore";
import { useRoomStore } from "../../stores/roomStore";
import type { RecordingFilters } from "../../types/recording";
import type { RecordingGrouping } from "./components/RoomRecordingHistory";

const RoomRecordingHistory = retryableLazy(getRouteLoader("/history"));
const WallRecordingHistory = retryableLazy(() => import("./components/WallRecordingHistory"));

export default function History() {
  const { message } = App.useApp();
  const { search } = useLocation();
  const roomIdFromLink = new URLSearchParams(search).get("roomId") ?? undefined;
  const [category, setCategory] = useState<"rooms" | "wall">("rooms");
  const [grouping, setGrouping] = useState<RecordingGrouping>("none");
  const canRenderContent = useDeferredContentRender();
  const [linkedRoomId, setLinkedRoomId] = useState(roomIdFromLink);
  const [filters, setFilters] = useState<RecordingFilters>({ roomId: roomIdFromLink });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(() => useRecordingStore.getState().pageSize);

  const query = useMemo(() => ({ ...filters, page, pageSize }), [filters, page, pageSize]);

  // Deep links can replace the room filter without remounting the page.
  if (linkedRoomId !== roomIdFromLink) {
    setLinkedRoomId(roomIdFromLink);
    setFilters((current) => ({ ...current, roomId: roomIdFromLink }));
    setPage(1);
  }

  const changeFilters = useCallback((patch: RecordingFilters) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }, []);

  const changePage = useCallback((nextPage: number, nextPageSize: number) => {
    setPage(nextPage);
    setPageSize(nextPageSize);
  }, []);

  function changeGrouping(next: RecordingGrouping) {
    setGrouping(next);
    setPage(1);
  }

  useEffect(() => {
    const controller = new AbortController();
    preloadRoute("/history");
    const rooms = useRoomStore.getState();
    if (!rooms.rooms.length) void rooms.fetchRooms(false, controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (category !== "rooms" || grouping !== "none") return;
    const controller = new AbortController();
    void useRecordingStore.getState()
      .fetchHistory(query, { signal: controller.signal, replaceQuery: true })
      .catch(() => {
        if (!controller.signal.aborted) message.error("历史列表加载失败，请稍后重试");
      });
    return () => controller.abort();
  }, [category, grouping, query, message]);

  return (
    <div className="lr-page lr-history-page">
      <div className="lr-page-header lr-history-header">
        <div className="lr-history-header__title">
          <Typography.Title level={4}>录制历史</Typography.Title>
          <MemphisRadioGroup
            aria-label="录像分类"
            name="recording-history-category"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            options={[
              { label: "直播间", value: "rooms" },
              { label: "直播墙", value: "wall" },
            ]}
          />
        </div>
        {category === "rooms" && (
          <div className="lr-history-header__groups">
            <label
              className="lr-history-header__group"
              htmlFor="recording-history-group"
            >
              按场次分组
              <Switch
                id="recording-history-group"
                aria-label="按场次分组"
                checked={grouping === "session"}
                disabled={grouping === "room"}
                onChange={(checked) => changeGrouping(checked ? "session" : "none")}
              />
            </label>
            <label
              className="lr-history-header__group"
              htmlFor="recording-history-group-room"
            >
              按直播间分组
              <Switch
                id="recording-history-group-room"
                aria-label="按直播间分组"
                checked={grouping === "room"}
                disabled={grouping === "session"}
                onChange={(checked) => changeGrouping(checked ? "room" : "none")}
              />
            </label>
          </div>
        )}
      </div>
      {canRenderContent ? (
        <>
          <Suspense fallback={category === "rooms" ? <RouteLoading /> : null}>
            <RoomRecordingHistory
              grouping={grouping}
              hidden={category !== "rooms"}
              filters={filters}
              requested={query}
              onFilterChange={changeFilters}
              onPageChange={changePage}
            />
          </Suspense>
          {category === "wall" && (
            <Suspense fallback={<RouteLoading />}>
              <WallRecordingHistory />
            </Suspense>
          )}
        </>
      ) : (
        <RouteLoading />
      )}
    </div>
  );
}
