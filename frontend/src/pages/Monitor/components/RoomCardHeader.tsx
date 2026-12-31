import { memo } from "react";
import { Button, Popover, Space, Tooltip, Typography } from "antd";
import { StarFilled, StarOutlined } from "@ant-design/icons";
import { PlatformLogoTag } from "../../../components/PlatformLogo";
import { RoomQualityLight } from "../../../components/QualityLight";
import type { Room } from "../../../types/room";
import RoomAvatar from "./RoomAvatar";

export const RoomCardTitle = memo(function RoomCardTitle({
  id,
  displayName,
  avatarUrl,
  platform,
  onAir,
  onManageRoom,
}: Pick<Room, "id" | "displayName" | "avatarUrl" | "platform"> & {
  onAir: boolean;
  onManageRoom: (id: string) => void;
}) {
  return (
    <>
      <div className="lr-room-card__corner">
        <div className="lr-room-card__corner-rot">
          <Popover
            content={
              <div className="lr-room-card__avatar-preview">
                <RoomAvatar
                  platform={platform}
                  roomId={id}
                  avatarUrl={avatarUrl}
                  name={displayName}
                  live={onAir}
                  size={120}
                />
              </div>
            }
            mouseEnterDelay={0.15}
            placement="rightTop"
            trigger="hover"
          >
            <span
              className="lr-room-card__avatar-trigger"
              aria-label="查看高清头像"
            >
              <RoomAvatar
                platform={platform}
                roomId={id}
                avatarUrl={avatarUrl}
                name={displayName}
                live={onAir}
                size={40}
              />
            </span>
          </Popover>
          <span className="lr-room-card__corner-logo">
            <PlatformLogoTag platform={platform} />
          </span>
        </div>
      </div>
      <Space className="lr-room-card__title-row" align="center">
        <Tooltip title={displayName}>
          <button
            type="button"
            className="lr-monitor-room-title"
            onClick={() => onManageRoom(id)}
          >
            <Typography.Text className="lr-room-card__title" strong ellipsis>
              {displayName}
            </Typography.Text>
          </button>
        </Tooltip>
      </Space>
    </>
  );
});

export const RoomCardExtra = memo(function RoomCardExtra({
  id,
  favorited,
  recording,
  recordingId,
  onAir,
  floatingReady,
  floatingEnabled,
  onEnableFloating,
  onFavorite,
}: {
  id: string;
  favorited: boolean;
  recording: boolean;
  recordingId?: string;
  onAir: boolean;
  floatingReady: boolean;
  floatingEnabled: boolean;
  onEnableFloating: (id: string) => void;
  onFavorite: (id: string, value: boolean) => void;
}) {
  return (
    <Space size={0} className="lr-room-card__header-actions">
      {recording ? <RoomQualityLight recordingId={recordingId} /> : null}
      {onAir ? (
        <Tooltip
          title={
            floatingReady
              ? `${floatingEnabled ? "关闭" : "启用"}录制按钮`
              : "正在加载录制按钮设置…"
          }
        >
          <Button
            type="text"
            aria-label={floatingEnabled ? "关闭录制按钮" : "启用录制按钮"}
            className={`lr-floating-recorder-toggle ${floatingEnabled ? "lr-floating-recorder-toggle--enabled" : ""}`}
            disabled={!floatingReady}
            onClick={() => onEnableFloating(id)}
          >
            <span
              className="lr-floating-recorder-toggle__ring"
              aria-hidden="true"
            >
              <span />
            </span>
          </Button>
        </Tooltip>
      ) : null}
      <Button
        type="text"
        size="small"
        aria-label={favorited ? "取消收藏" : "收藏"}
        icon={
          favorited ? (
            <StarFilled style={{ color: "#faad14" }} />
          ) : (
            <StarOutlined />
          )
        }
        onClick={() => onFavorite(id, !favorited)}
      />
    </Space>
  );
});
