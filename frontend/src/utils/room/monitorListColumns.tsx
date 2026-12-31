import { monitorLiveStatus } from "./liveStatus";
import { roomLivePageUrl } from "./roomPlatform";
import { Button, Popconfirm, Space, Tag, Typography } from "antd";
import type { App } from "antd";
import type { ColumnsType } from "antd/es/table";
import {
  EyeOutlined,
  LinkOutlined,
  ReloadOutlined,
  StarFilled,
  StarOutlined,
  VideoCameraAddOutlined,
} from "@ant-design/icons";
import { ApiError } from "../../types/error";
import { describeError } from "../error/errorMap";
import { PlatformLogoTag } from "../../components/PlatformLogo";
import RoomAvatar from "../../pages/Monitor/components/RoomAvatar";
import { MonitorStateTag } from "../../components/StatusTags";
import LiveStatusTag from "../../components/LiveStatusTag";
import RecordingStopIcon from "../../components/RecordingStopIcon";
import type { Room } from "../../types/room";

type MessageApi = ReturnType<typeof App.useApp>["message"];

export interface MonitorListColumnsDeps {
  onManageRoom: (id: string) => void;
  favoriteRoom: (id: string, favorited: boolean) => Promise<unknown>;
  checkRoomNow: (id: string) => Promise<unknown>;
  startRoomRecording: (id: string) => Promise<unknown>;
  handleWatch: (room: Room) => void;
  onStopRoom: (room: Room) => void;
  actingRoomId: string | null;
  actingAction: string | null;
  recentStop: Record<string, number>;
  message: MessageApi;
}

export interface MonitorRow {
  room: Room;
  actions: Omit<
    MonitorListColumnsDeps,
    "actingRoomId" | "actingAction" | "recentStop"
  >;
  acting: boolean;
  action: string | null;
  recentlyStopped: boolean;
  relative: string;
}

// Ant caches render results across updates. Include every external dependency
// in the row so an old closure cannot keep a stale action or cooldown.
export const monitorColumns: ColumnsType<MonitorRow> = [
  {
    title: "收藏",
    dataIndex: ["room", "favorited"],
    shouldCellUpdate: (a, b) =>
      a.room.favorited !== b.room.favorited ||
      a.room.platform !== b.room.platform ||
      a.actions !== b.actions,
    width: 60,
    render: (v: boolean, { room, actions: { favoriteRoom, message } }) => (
      <Button
        type="text"
        size="small"
        icon={
          v ? <StarFilled style={{ color: "#faad14" }} /> : <StarOutlined />
        }
        onClick={() =>
          void favoriteRoom(room.id, !v).catch((e) =>
            message.error(
              e instanceof ApiError
                ? describeError(e.code, e.message, room.platform)
                : "操作失败",
            ),
          )
        }
      />
    ),
  },
  {
    title: "平台",
    dataIndex: ["room", "platform"],
    shouldCellUpdate: (a, b) => a.room.platform !== b.room.platform,
    width: 80,
    render: (p) => <PlatformLogoTag platform={p} />,
  },
  {
    title: "显示名",
    dataIndex: ["room", "displayName"],
    shouldCellUpdate: (a, b) =>
      a.room.displayName !== b.room.displayName ||
      a.room.avatarUrl !== b.room.avatarUrl ||
      a.room.platform !== b.room.platform ||
      a.room.lastLiveStatus !== b.room.lastLiveStatus ||
      a.room.titleFallbackUsed !== b.room.titleFallbackUsed ||
      a.actions !== b.actions,
    ellipsis: true,
    render: (v: string, { room, actions: { onManageRoom } }) => (
      <Space size={4}>
        <RoomAvatar
          platform={room.platform}
          roomId={room.id}
          avatarUrl={room.avatarUrl}
          name={v}
          live={room.lastLiveStatus === "live"}
          size={22}
        />
        <button
          type="button"
          className="lr-monitor-room-title"
          onClick={() => onManageRoom(room.id)}
        >
          {v}
        </button>
        {room.titleFallbackUsed ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            （回退）
          </Typography.Text>
        ) : null}
      </Space>
    ),
  },
  {
    title: "标签",
    dataIndex: ["room", "tags"],
    shouldCellUpdate: (a, b) => a.room.tags !== b.room.tags,
    width: 160,
    render: (ts: Room["tags"]) =>
      ts.length === 0 ? (
        "-"
      ) : (
        <Space size={[4, 4]} wrap>
          {ts.map((t) => (
            <Tag key={t.id} color={t.color} style={{ marginInlineEnd: 0 }}>
              {t.name}
            </Tag>
          ))}
        </Space>
      ),
  },
  {
    title: "直播状态",
    dataIndex: ["room", "lastLiveStatus"],
    shouldCellUpdate: (a, b) =>
      a.action !== b.action ||
      a.room.lastLiveStatus !== b.room.lastLiveStatus ||
      a.room.monitorState !== b.room.monitorState,
    width: 100,
    render: (_, { room, action }) => (
      <LiveStatusTag status={monitorLiveStatus(room, action === "check")} />
    ),
  },
  {
    title: "监控状态",
    dataIndex: ["room", "monitorState"],
    shouldCellUpdate: (a, b) => a.room.monitorState !== b.room.monitorState,
    width: 100,
    render: (s) => <MonitorStateTag state={s} />,
  },
  {
    title: "最近检测",
    dataIndex: "relative",
    shouldCellUpdate: (a, b) => a.relative !== b.relative,
    width: 110,
  },
  {
    title: "操作",
    width: 300,
    fixed: "right" as const,
    shouldCellUpdate: (a, b) =>
      a.room !== b.room ||
      a.acting !== b.acting ||
      a.action !== b.action ||
      a.recentlyStopped !== b.recentlyStopped ||
      a.actions !== b.actions,
    render: (_, { room, acting, action, recentlyStopped, actions }) => {
      const {
        checkRoomNow,
        handleWatch,
        onStopRoom,
        startRoomRecording,
        message,
      } = actions;
      const recording =
        room.monitorState === "recording" ||
        room.monitorState === "reconnecting";
      const onAir = room.lastLiveStatus === "live";

      return (
        <Space size={0} wrap>
          <Button
            size="small"
            type="link"
            icon={<ReloadOutlined />}
            loading={acting && action === "check"}
            disabled={acting || room.monitorState === "checking" || recording}
            onClick={() =>
              void checkRoomNow(room.id).catch((e) =>
                message.error(
                  e instanceof ApiError
                    ? describeError(e.code, e.message, room.platform)
                    : "检测失败",
                ),
              )
            }
          >
            检测
          </Button>
          <Button
            size="small"
            type="link"
            icon={<EyeOutlined />}
            disabled={!onAir && !recording}
            onClick={() => handleWatch(room)}
          >
            观看
          </Button>
          {recording ? (
            <Popconfirm
              title="确定停止当前录制？"
              onConfirm={() => onStopRoom(room)}
            >
              <Button
                size="small"
                type="link"
                danger
                className="lr-record-stop-button"
                icon={<RecordingStopIcon />}
                loading={acting && action === "stop"}
              >
                停止
              </Button>
            </Popconfirm>
          ) : (
            <Button
              size="small"
              type="link"
              icon={<VideoCameraAddOutlined />}
              disabled={acting || !onAir || recentlyStopped}
              onClick={() =>
                void startRoomRecording(room.id).catch((e) =>
                  message.error(
                    e instanceof ApiError
                      ? describeError(e.code, e.message, room.platform)
                      : "录制失败",
                  ),
                )
              }
            >
              录制
            </Button>
          )}
          <Button
            size="small"
            type="link"
            icon={<LinkOutlined />}
            href={roomLivePageUrl(room)}
            disabled={!roomLivePageUrl(room)}
            target="_blank"
            rel="noopener noreferrer"
          >
            直播间
          </Button>
        </Space>
      );
    },
  },
];
