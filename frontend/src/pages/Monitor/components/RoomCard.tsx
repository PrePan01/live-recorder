import { roomLivePageUrl } from "../../../utils/room/roomPlatform";
import { memo, type ComponentProps } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { App, Button, Card, Space, Tag, Tooltip, Typography } from "antd";
import {
  EyeOutlined,
  LinkOutlined,
  ReloadOutlined,
  VideoCameraAddOutlined,
} from "@ant-design/icons";
import { RoomCardTitle, RoomCardExtra } from "./RoomCardHeader";
import RoomStopButton from "../../../components/RoomStopButton";
import RoomWarningMarquee, { type RoomWarning } from "./RoomWarningMarquee";
import RoomCover from "./RoomCover";
import { useAppearanceStore } from "../../../stores/appearanceStore";
import RoomStats from "./RoomStats";
import RoomHealth from "./RoomHealth";
import { monitorLiveStatus } from "../../../utils/room/liveStatus";
import LiveStatusTag from "../../../components/LiveStatusTag";
import { renderRoomPlanTags } from "../../../components/RoomPlanTags";
import { LiveRecordingSize } from "../../../components/LiveRecordingSize";
import LivePredictionBadge from "./LivePredictionBadge";
import { useRoomSortableItem } from "../../../components/RoomSortable";
import type { InsightStore } from "../useRoomInsights";
import { useStore } from "zustand";
import type { Room } from "../../../types/room";
import type { Quality } from "../../../types/settings";

type InsightProps = { store: InsightStore; id: string };

const Prediction = memo(function Prediction({ store, id }: InsightProps) {
  const insight = useStore(store, (state) => state.insights[id]);
  return <LivePredictionBadge insight={insight} />;
});

const Health = memo(function Health({ store, id }: InsightProps) {
  const insight = useStore(store, (state) => state.insights[id]);
  const failed = useStore(store, (state) => state.failed.has(id));
  return (
    <RoomHealth
      insight={insight}
      loading={!insight && !failed}
      failed={failed}
    />
  );
});

type CardProps = ComponentProps<typeof RoomCard>;

export const StaticRoomCardItem = memo(function StaticRoomCardItem(
  props: CardProps,
) {
  return (
    <div
      data-room-id={props.room.id}
      className="lr-sortable-card lr-sortable-card--disabled"
    >
      <RoomCard {...props} />
    </div>
  );
});

export const SortableRoomCardItem = memo(function SortableRoomCardItem(
  props: CardProps,
) {
  const roomId = props.room.id;
  const { setNodeRef, style, disabled, isDragging, listeners } =
    useRoomSortableItem(roomId, "card");
  return (
    <div
      data-room-id={roomId}
      ref={setNodeRef}
      style={style}
      className={`lr-sortable-card ${disabled ? "lr-sortable-card--disabled" : ""} ${isDragging ? "lr-sort-dragging" : ""}`}
      {...listeners}
    >
      <RoomCard {...props} />
    </div>
  );
});

const QUALITY_ORDER = ["original", "1080p", "720p", "540p", "360p"];
const qualityRank = (q: string) => QUALITY_ORDER.indexOf(q);
const qualityLabel = (q: string) => (q === "original" ? "原画" : q);

/** 平台给出的可录清晰度中最高的一档；空数组表示平台没提供，不展示。 */
function bestQuality(qualities: string[]): string | null {
  let best: string | null = null;
  for (const q of qualities) {
    const rank = qualityRank(q);
    if (rank < 0) continue;
    if (best === null || rank < qualityRank(best)) best = q;
  }
  return best;
}

export const RoomCard = memo(function RoomCard({
  room,
  selectedTagIds,
  onToggleTagFilter,
  onManageRoom,
  onWatch,
  onCheck,
  onStop,
  onRecord,
  onFavorite,
  onEnableFloating,
  layout,
  actingAction,
  acting,
  recentlyStopped,
  autoRecordEnabled,
  insightStore,
  defaultQuality,
  bilibiliAuthorized,
  floatingEnabled,
  floatingReady,
}: {
  room: Room;
  selectedTagIds: string[];
  onToggleTagFilter: (tagId: string) => void;
  onManageRoom: (id: string) => void;
  onWatch: (r: Room) => void;
  onCheck: (id: string) => void;
  onStop: (r: Room) => void;
  onRecord: (id: string) => void;
  onFavorite: (id: string, favorited: boolean) => void;
  onEnableFloating: (id: string) => void;
  layout: "card" | "list";
  actingAction?: "check" | "record" | "stop";
  acting?: boolean;
  recentlyStopped?: boolean;
  autoRecordEnabled: boolean;
  insightStore?: InsightStore;
  defaultQuality: Quality | null;
  bilibiliAuthorized: boolean;
  floatingEnabled: boolean;
  floatingReady: boolean;
}) {
  const { message } = App.useApp();
  const showLiveRoomCover = useAppearanceStore((s) => s.showLiveRoomCover);
  const copyStreamTitle = async (title: string) => {
    try {
      if (isTauri()) {
        await writeText(title);
      } else {
        await navigator.clipboard.writeText(title);
      }
      message.success("已复制直播标题");
    } catch {
      message.error("复制直播标题失败");
    }
  };
  const recording =
    room.monitorState === "recording" || room.monitorState === "reconnecting";
  const onAir = room.lastLiveStatus === "live";
  const streamTitle = room.currentStreamTitle?.trim();
  const bestAvailable = bestQuality(room.availableQualities);
  const qualityPreference =
    room.effective?.quality.value ?? room.quality ?? defaultQuality;
  const qualityShortfall =
    room.platform === "bilibili" &&
    bestAvailable !== null &&
    qualityPreference !== null &&
    qualityRank(bestAvailable) > qualityRank(qualityPreference);
  const offerBilibiliLogin = qualityShortfall && !bilibiliAuthorized;
  const warnings: RoomWarning[] = [];
  if (room.lastError) {
    const needsAuthorization =
      room.lastError.code === "PLATFORM_ACCESS_RESTRICTED" ||
      (room.platform === "douyin" &&
        room.lastError.code === "DOUYIN_COOKIE_EXPIRED");
    warnings.push(
      needsAuthorization
        ? {
            text: `平台访问受限，请`,
            action: {
              label: "检查授权",
              to: `/settings#${room.platform}-cookie`,
            },
          }
        : { text: room.lastError.message },
    );
  }
  if (qualityShortfall && bestAvailable) {
    warnings.push({
      text: `当前最高可观看、录制 ${qualityLabel(bestAvailable)}${offerBilibiliLogin ? "，" : ""}`,
      ...(offerBilibiliLogin
        ? {
            action: { label: "登录B站", to: "/settings#bilibili-cookie" },
            suffix: "可尝试获取更高画质",
          }
        : {}),
    });
  }
  return (
    <div className="lr-room-card__container">
      <Card
        className={`lr-room-card ${onAir ? "lr-room-card--live" : "lr-room-card--offline"} ${layout === "list" ? "lr-room-card--list" : ""}`}
        cover={
          warnings.length > 0 ? (
            <RoomWarningMarquee messages={warnings} />
          ) : undefined
        }
        title={
          <RoomCardTitle
            id={room.id}
            displayName={room.displayName}
            avatarUrl={room.avatarUrl}
            platform={room.platform}
            onAir={onAir}
            onManageRoom={onManageRoom}
          />
        }
        extra={
          <RoomCardExtra
            id={room.id}
            favorited={room.favorited}
            recording={recording}
            recordingId={room.activeRecording?.recordingId}
            onAir={onAir}
            floatingReady={floatingReady}
            floatingEnabled={floatingEnabled}
            onEnableFloating={onEnableFloating}
            onFavorite={onFavorite}
          />
        }
      >
        {showLiveRoomCover && onAir && layout === "card" ? (
          <>
            <RoomCover key={room.id} room={room} onWatch={onWatch} />
          </>
        ) : null}
        <Space className="lr-room-card__status" style={{ marginBottom: 10 }}>
          <LiveStatusTag
            status={monitorLiveStatus(room, acting && actingAction === "check")}
          />
          {autoRecordEnabled ? (
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              自动录制
            </Tag>
          ) : null}
          {renderRoomPlanTags(room.enabledPlans)}
          {onAir ? (
            <LiveStatusTag
              status="live"
              streamTitle={streamTitle || "直播标题暂未获取"}
              onTitleClick={streamTitle ? copyStreamTitle : undefined}
              titleOnly
            />
          ) : insightStore && !recording ? (
            <Prediction store={insightStore} id={room.id} />
          ) : (
            <LivePredictionBadge hidden={recording} />
          )}
          {room.tags.map((tag) => {
            const selected = selectedTagIds.includes(tag.id);
            const label = `按标签筛选：${tag.name}`;
            return (
              <button
                key={tag.id}
                type="button"
                className="lr-room-card__tag-filter"
                aria-label={label}
                aria-pressed={selected}
                title={label}
                onClick={() => onToggleTagFilter(tag.id)}
              >
                <Tag
                  color={tag.color}
                  variant={selected ? "outlined" : undefined}
                  style={{ marginInlineEnd: 0 }}
                >
                  {tag.name}
                </Tag>
              </button>
            );
          })}
        </Space>
        <div
          className="lr-room-card__stats"
          style={{ marginBottom: 10, width: "100%" }}
        >
          <RoomStats
            lastCheckedAt={room.lastCheckedAt}
            startedAt={
              recording && room.activeRecording
                ? room.activeRecording.startedAt
                : null
            }
            state={room.monitorState}
          />
        </div>
        <div className="lr-room-card__health" style={{ marginBottom: 10 }}>
          {recording ? (
            <>
              <Typography.Text type="secondary">
                当前录制文件大小
              </Typography.Text>{" "}
              <Typography.Text strong>
                {room.activeRecording ? (
                  <LiveRecordingSize
                    recordingId={room.activeRecording.recordingId}
                  />
                ) : (
                  "-"
                )}
              </Typography.Text>
            </>
          ) : insightStore ? (
            <Health store={insightStore} id={room.id} />
          ) : (
            <RoomHealth />
          )}
        </div>
        <div
          className={`lr-room-card__actions ${(onAir || recording) && layout === "card" ? "lr-room-card__actions--live" : ""}`}
        >
          <CheckAndOpen
            id={room.id}
            url={roomLivePageUrl(room)}
            loading={acting && actingAction === "check"}
            disabled={acting || room.monitorState === "checking" || recording}
            onCheck={onCheck}
          />
          {onAir || recording ? (
            <Tooltip title="观看直播">
              <Button
                size="middle"
                type="default"
                aria-label="观看"
                icon={<EyeOutlined />}
                onClick={() => onWatch(room)}
              >
                <span className="lr-room-card__action-label">观看</span>
              </Button>
            </Tooltip>
          ) : null}
          {room.monitorState === "recording" ||
          room.monitorState === "reconnecting" ? (
            <RoomStopButton
              key={room.activeRecording?.recordingId}
              room={room}
              loading={!!acting && actingAction === "stop"}
              onStop={onStop}
            />
          ) : onAir ? (
            <Tooltip title="开始录制">
              <Button
                size="middle"
                type="primary"
                aria-label="开始录制"
                icon={<VideoCameraAddOutlined />}
                loading={acting && actingAction === "record"}
                disabled={acting || recentlyStopped || !onAir}
                onClick={() => onRecord(room.id)}
              >
                <span className="lr-room-card__action-label">开始录制</span>
              </Button>
            </Tooltip>
          ) : null}
        </div>
      </Card>
    </div>
  );
});

const CheckAndOpen = memo(function CheckAndOpen({
  id,
  url,
  loading,
  disabled,
  onCheck,
}: {
  id: string;
  url: ReturnType<typeof roomLivePageUrl>;
  loading?: boolean;
  disabled: boolean;
  onCheck: (id: string) => void;
}) {
  return (
    <>
      {" "}
      <Tooltip title="立即检测">
        <Button
          size="middle"
          aria-label="立即检测"
          icon={<ReloadOutlined />}
          loading={loading}
          disabled={disabled}
          onClick={() => onCheck(id)}
        >
          <span className="lr-room-card__action-label">立即检测</span>
        </Button>
      </Tooltip>
      <Tooltip title="打开直播间">
        <Button
          size="middle"
          aria-label="打开直播间"
          icon={<LinkOutlined />}
          href={url}
          disabled={!url}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className="lr-room-card__action-label">直播间</span>
        </Button>
      </Tooltip>
    </>
  );
});
