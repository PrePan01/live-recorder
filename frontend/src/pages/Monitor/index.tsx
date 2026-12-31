import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import { useRef, useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useNavigate } from "react-router-dom";
import { Alert, App, Button, Empty } from "antd";
import { bridge } from "../../stores/bootStore";
import { useRoomStore } from "../../stores/roomStore";
import { useTagStore } from "../../stores/tagStore";
import { usePreviewStore } from "../../stores/previewStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { useServiceStore } from "../../stores/serviceStore";
import { isDirectoryUnavailable } from "../../utils/diskDisplay";
import { checkEnabledRooms } from "../../api/rooms";
import { useMonitorRoomState } from "./useMonitorRoomState";
import { useRoomInsights } from "./useRoomInsights";
import {
  fetchBilibiliCookieStatus,
  type BilibiliCookieStatus,
} from "../../api/settings";
import { credentialStatus } from "../../utils/credentialStatus";
import { ApiError } from "../../types/error";
import { describeError } from "../../utils/error/errorMap";
import { PLATFORM_OPTIONS } from "../../constant/platformDisplayConstants";
import type { MonitorStatusFilter, Platform, Room } from "../../types/room";
import RoomMasonry from "./components/RoomMasonry";
import RoomGrid from "./components/RoomGrid";
import {
  isMonitorSort,
  sortMonitorRooms,
  type MonitorSort,
} from "../../utils/room/monitorSort";
import {
  StaticRoomCardItem,
  SortableRoomCardItem,
} from "./components/RoomCard";
import { MonitorTable } from "./components/MonitorTable";
import { MonitorToolbar } from "./components/MonitorToolbar";
import { RoomSortableProvider } from "../../components/RoomSortable";

let startupLiveCheck: Promise<void> | null = null;

type SavedMonitorFilters = {
  sort?: MonitorSort;
  filter?: MonitorStatusFilter;
  platformFilter?: "全部" | Platform;
  tagIds?: string[];
};

function readSavedMonitorFilters(): SavedMonitorFilters {
  const STATUS_FILTERS: readonly MonitorStatusFilter[] = [
    "全部",
    "开播中",
    "录制中",
    "收藏",
  ];
  const PLATFORM_FILTERS: readonly ("全部" | Platform)[] = [
    "全部",
    ...PLATFORM_OPTIONS.map(({ value }) => value),
  ];
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEYS.monitorFilters);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: SavedMonitorFilters = {};
    if (isMonitorSort(parsed.sort)) out.sort = parsed.sort;
    const filter = STATUS_FILTERS.find((status) => status === parsed.filter);
    if (filter !== undefined) out.filter = filter;
    const platformFilter = PLATFORM_FILTERS.find(
      (platform) => platform === parsed.platformFilter,
    );
    if (platformFilter !== undefined) out.platformFilter = platformFilter;
    if (
      Array.isArray(parsed.tagIds) &&
      parsed.tagIds.every((t) => typeof t === "string")
    ) {
      out.tagIds = parsed.tagIds;
    }
    return out;
  } catch {
    return {};
  }
}

function isRecordingRoom(room: Room): boolean {
  return (
    room.monitorState === "recording" || room.monitorState === "reconnecting"
  );
}

export default function Monitor() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const { rooms, loading, actingRoomId, actingAction, reorderBusy } =
    useMonitorRoomState();
  const {
    fetchRooms,
    checkRoomNow,
    startRoomRecording,
    stopRoomRecording,
    favoriteRoom,
    reorderRooms,
  } = useRoomStore.getState();
  const openPreviewModal = usePreviewStore((s) => s.openModal);
  const { settingsReady, hasCookie, autoRecord, quality } = useSettingsStore(
    useShallow(({ settings }) => ({
      settingsReady: settings !== null,
      hasCookie: settings?.bilibiliCookie.hasCookie ?? false,
      autoRecord: settings?.autoRecord ?? false,
      quality: settings?.quality ?? null,
    })),
  );
  const loadSettings = useSettingsStore((s) => s.load);
  const directoryAvailable = useServiceStore(
    (s) => s.status?.directoryAvailable,
  );
  const fetchServiceStatus = useServiceStore((s) => s.fetchStatus);
  const directoryUnavailable = isDirectoryUnavailable(directoryAvailable);
  const [bilibiliCookieStatus, setBilibiliCookieStatus] =
    useState<BilibiliCookieStatus | null>(null);
  const [view, setView] = useState<"卡片" | "列表">(() =>
    localStorage.getItem(LOCAL_STORAGE_KEYS.monitorView) === "列表"
      ? "列表"
      : "卡片",
  );
  const [savedFilters] = useState(readSavedMonitorFilters);
  const [filter, setFilter] = useState<MonitorStatusFilter>(
    savedFilters.filter ?? "全部",
  );
  const [platformFilter, setPlatformFilter] = useState<"全部" | Platform>(
    savedFilters.platformFilter ?? "全部",
  );
  const [tagIds, setTagIds] = useState<string[]>(savedFilters.tagIds ?? []);
  const toggleTagFilter = useCallback((tagId: string) => {
    setTagIds((current) =>
      current.includes(tagId)
        ? current.filter((id) => id !== tagId)
        : [...current, tagId],
    );
  }, []);
  const [keyword, setKeyword] = useState("");
  const [sort, setSort] = useState<MonitorSort>(savedFilters.sort ?? "manual");
  const manualSort = sort === "manual";
  const CardItem = manualSort ? SortableRoomCardItem : StaticRoomCardItem;
  const CardLayout = manualSort ? RoomGrid : RoomMasonry;
  const tags = useTagStore((st) => st.tags);
  const loadTags = useTagStore((st) => st.load);
  useEffect(() => {
    void loadTags().catch(() => undefined);
  }, [loadTags]);
  const restoredTagsRef = useRef(false);
  useEffect(() => {
    if (restoredTagsRef.current || tags.length === 0) return;
    restoredTagsRef.current = true;
    setTagIds((prev) => {
      if (prev.length === 0) return prev;
      const known = prev.filter((id) => tags.some((t) => t.id === id));
      return known.length === prev.length ? prev : known;
    });
  }, [tags]);
  useEffect(() => {
    try {
      localStorage.setItem(
        LOCAL_STORAGE_KEYS.monitorFilters,
        JSON.stringify({ filter, platformFilter, tagIds, sort }),
      );
    } catch {
      /* 存储不可用时筛选仍可用，仅不跨刷新记忆 */
    }
  }, [filter, platformFilter, tagIds, sort]);
  const [refreshing, setRefreshing] = useState(false);
  const [recentStop, setRecentStop] = useState<Record<string, number>>({});
  const {
    store: insightStore,
    order,
    failed,
    refreshInsights,
  } = useRoomInsights(rooms, view === "卡片" || !manualSort, sort);
  const [floatingRoomId, setFloatingRoomId] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge.isDesktop) return;
    void bridge
      .getFloatingRecorderTarget()
      .then(setFloatingRoomId)
      .catch(() => undefined);
    return bridge.onFloatingRecorderTarget(setFloatingRoomId);
  }, []);

  useEffect(() => {
    const ids = Object.keys(recentStop);
    if (ids.length === 0) return;
    const timer = setTimeout(() => {
      setRecentStop((prev) => {
        const now = Date.now();
        const next = { ...prev };
        for (const id of Object.keys(next)) {
          if (now - next[id] >= 1200) delete next[id];
        }
        return next;
      });
    }, 1200);
    return () => clearTimeout(timer);
  }, [recentStop]);

  const onStopRoom = useCallback(
    (room: Room) => {
      setRecentStop((prev) => ({ ...prev, [room.id]: Date.now() }));
      void stopRoomRecording(room.id).catch(() => {
        setRecentStop((prev) => {
          const next = { ...prev };
          delete next[room.id];
          return next;
        });
        message.error("停止请求失败");
      });
    },
    [message, stopRoomRecording],
  );

  useEffect(() => {
    void fetchServiceStatus();
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetchServiceStatus();
    }, 30_000);
    return () => clearInterval(timer);
  }, [fetchServiceStatus]);

  useEffect(() => {
    let disposed = false;
    function triggerStartupLiveCheck(): Promise<void> {
      if (!startupLiveCheck) {
        const request = checkEnabledRooms().then(() => undefined);
        startupLiveCheck = request;
        void request.catch(() => {
          if (startupLiveCheck === request) startupLiveCheck = null;
        });
      }
      return startupLiveCheck;
    }

    // check-enabled only enqueues checks. SSE delivers the results and
    // reconciles its own snapshot on reconnect. Retry a failed initial read.
    const snapshot = fetchRooms(true);
    const check = triggerStartupLiveCheck();
    void check.catch(() => {
      if (!disposed) message.error("启动时开播检测失败，请稍后重试");
    });
    void snapshot.catch(async () => {
      if (disposed) return;
      message.error("房间列表加载失败");
      try {
        await check;
        if (!disposed) await fetchRooms(true);
      } catch {
        // The initial read and check already report their errors.
      }
    });
    return () => {
      disposed = true;
    };
  }, [fetchRooms, message]);

  useEffect(() => {
    if (!settingsReady) void loadSettings();
  }, [settingsReady, loadSettings]);

  useEffect(() => {
    let disposed = false;
    void fetchBilibiliCookieStatus()
      .then((status) => {
        if (!disposed) setBilibiliCookieStatus(status);
      })
      .catch(() => {
        if (!disposed) setBilibiliCookieStatus("unknown");
      });
    return () => {
      disposed = true;
    };
  }, []);

  const bilibiliAuthorized =
    credentialStatus(bilibiliCookieStatus, hasCookie) === "authorized";

  const normalizedKeyword = keyword.trim().toLowerCase();
  const hasActiveFilters =
    platformFilter !== "全部" ||
    tagIds.length > 0 ||
    normalizedKeyword.length > 0;
  const { matchingRooms, liveCount, recordingCount } = useMemo(() => {
    const selectedTags = new Set(tagIds);
    const matchingRooms = rooms.filter(
      (room) =>
        room.enabled &&
        (platformFilter === "全部" || room.platform === platformFilter) &&
        (!normalizedKeyword ||
          room.displayName.toLowerCase().includes(normalizedKeyword) ||
          room.url.toLowerCase().includes(normalizedKeyword)) &&
        (selectedTags.size === 0 ||
          room.tags.some((tag) => selectedTags.has(tag.id))),
    );
    return {
      matchingRooms,
      liveCount: matchingRooms.filter((room) => room.lastLiveStatus === "live")
        .length,
      recordingCount: matchingRooms.filter(isRecordingRoom).length,
    };
  }, [rooms, platformFilter, normalizedKeyword, tagIds]);
  const monitorRooms = useMemo(() => {
    const filteredRooms = matchingRooms.filter((room) => {
      if (filter === "开播中") return room.lastLiveStatus === "live";
      if (filter === "录制中") return isRecordingRoom(room);
      if (filter === "收藏") return room.favorited;
      return true;
    });
    return sortMonitorRooms(filteredRooms, order, sort);
  }, [matchingRooms, filter, order, sort]);

  const commitRoomOrder = useCallback(
    async (roomIds: string[]) => {
      if (!manualSort) return;
      try {
        await reorderRooms(roomIds);
      } catch {
        message.error("排序保存失败，已恢复");
      }
    },
    [message, reorderRooms, manualSort],
  );

  const [shown, setShown] = useState(20);
  useEffect(() => {
    if (view !== "卡片") return;
    if (shown >= monitorRooms.length) return;
    let raf = 0;
    const timer = setTimeout(() => {
      raf = requestAnimationFrame(() =>
        setShown((s) => Math.min(s + 6, monitorRooms.length)),
      );
    }, 50);
    return () => {
      clearTimeout(timer);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [shown, monitorRooms.length, view]);

  const handleWatch = useCallback(
    (room: Room) => {
      if (!openPreviewModal({ roomId: room.id })) {
        message.warning(describeError("PREVIEW_LIMIT_REACHED"));
        return;
      }
    },
    [message, openPreviewModal],
  );

  const onCheckRoom = useCallback(
    (id: string) => {
      void checkRoomNow(id).catch((e) =>
        message.error(
          e instanceof ApiError
            ? describeError(e.code, e.message)
            : "检测请求失败",
        ),
      );
    },
    [checkRoomNow, message],
  );

  const onRecordRoom = useCallback(
    (id: string) => {
      void startRoomRecording(id).catch((e) =>
        message.error(
          e instanceof ApiError
            ? describeError(e.code, e.message)
            : "录制请求失败",
        ),
      );
    },
    [message, startRoomRecording],
  );

  const onFavoriteRoom = useCallback(
    (id: string, favorited: boolean) => {
      void favoriteRoom(id, favorited).catch((e) =>
        message.error(
          e instanceof ApiError
            ? describeError(e.code, e.message)
            : "收藏操作失败",
        ),
      );
    },
    [favoriteRoom, message],
  );

  const onEnableFloating = useCallback(
    (id: string) => {
      if (!bridge.isDesktop) {
        message.info("全局录制按钮仅限桌面客户端");
        return;
      }
      const currentSettings = useSettingsStore.getState().settings;
      if (!currentSettings) {
        message.info("正在加载录制按钮设置，请稍后重试");
        return;
      }
      if (floatingRoomId === id) {
        void bridge
          .hideFloatingRecorder(true)
          .then(() => setFloatingRoomId(null))
          .catch(() => message.error("无法隐藏全局录制按钮"));
        return;
      }
      void bridge
        .showFloatingRecorder(id, currentSettings.floatingRecorderSize ?? 36)
        .then(() => setFloatingRoomId(id))
        .catch(() => message.error("无法启用全局录制按钮"));
    },
    [floatingRoomId, message],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await checkEnabledRooms();
      await fetchRooms(true);
      refreshInsights();
    } catch (error) {
      message.error(
        error instanceof ApiError
          ? describeError(error.code, error.message)
          : "刷新或开播检测失败，请稍后重试",
      );
    } finally {
      setRefreshing(false);
    }
  }, [fetchRooms, message, refreshInsights]);

  const onManageRoom = useCallback(
    (id: string) => navigate(`/rooms?focus=${encodeURIComponent(id)}`),
    [navigate],
  );

  return (
    <div className="lr-page lr-monitor-page">
      <MonitorToolbar
        sort={sort}
        setSort={setSort}
        filter={filter}
        setFilter={setFilter}
        platformFilter={platformFilter}
        setPlatformFilter={setPlatformFilter}
        view={view}
        setView={setView}
        keyword={keyword}
        tagIds={tagIds}
        setTagIds={setTagIds}
        tags={tags}
        setKeyword={setKeyword}
        liveCount={liveCount}
        recordingCount={recordingCount}
        loading={loading}
        refreshing={refreshing}
        handleRefresh={handleRefresh}
      />
      {failed ? (
        <Alert
          type="warning"
          showIcon
          message="部分房间排序数据刷新失败，正在重试"
          style={{ marginBottom: 16 }}
        />
      ) : null}
      {directoryUnavailable ? (
        <Alert
          className="lr-directory-warning"
          type="warning"
          showIcon
          message="当前设置的保存目录不可用"
          action={
            <Button size="small" onClick={() => navigate("/settings")}>
              前往设置
            </Button>
          }
        />
      ) : null}
      {monitorRooms.length === 0 && !loading ? (
        hasActiveFilters ? (
          <Empty description="当前筛选无匹配">
            <Button
              onClick={() => {
                setPlatformFilter("全部");
                setTagIds([]);
                setKeyword("");
              }}
            >
              清除筛选
            </Button>
          </Empty>
        ) : (
          <Empty description="暂无内容" />
        )
      ) : view === "列表" ? (
        <MonitorTable
          rooms={rooms}
          monitorRooms={monitorRooms}
          manualSort={manualSort}
          loading={loading}
          reorderBusy={reorderBusy}
          commitRoomOrder={commitRoomOrder}
          onManageRoom={onManageRoom}
          favoriteRoom={favoriteRoom}
          checkRoomNow={checkRoomNow}
          startRoomRecording={startRoomRecording}
          handleWatch={handleWatch}
          onStopRoom={onStopRoom}
          actingRoomId={actingRoomId}
          actingAction={actingAction}
          recentStop={recentStop}
          message={message}
        />
      ) : (
        <RoomSortableProvider
          allRooms={rooms}
          visibleRooms={monitorRooms}
          mode="card"
          disabled={reorderBusy}
          sortable={manualSort}
          onReorder={commitRoomOrder}
        >
          <CardLayout>
            {monitorRooms.slice(0, shown).map((room) => (
              <CardItem
                key={room.id}
                room={room}
                selectedTagIds={tagIds}
                onToggleTagFilter={toggleTagFilter}
                onManageRoom={onManageRoom}
                acting={actingRoomId === room.id}
                actingAction={
                  actingRoomId === room.id
                    ? (actingAction ?? undefined)
                    : undefined
                }
                onWatch={handleWatch}
                onCheck={onCheckRoom}
                onStop={onStopRoom}
                recentlyStopped={recentStop[room.id] !== undefined}
                autoRecordEnabled={room.autoRecord ?? autoRecord}
                insightStore={insightStore}
                defaultQuality={quality}
                bilibiliAuthorized={bilibiliAuthorized}
                floatingEnabled={floatingRoomId === room.id}
                floatingReady={settingsReady}
                onRecord={onRecordRoom}
                onFavorite={onFavoriteRoom}
                onEnableFloating={onEnableFloating}
                layout="card"
              />
            ))}
          </CardLayout>
        </RoomSortableProvider>
      )}
    </div>
  );
}
