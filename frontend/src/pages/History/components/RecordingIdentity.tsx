import { memo, useState } from "react";
import RoomAvatar from "../../Monitor/components/RoomAvatar";
import { ChatMark } from "./RecordingSymbols";
import { PLATFORM_LABEL } from "../../../constant/platformDisplayConstants";
import { PlatformIcon } from "../../../components/PlatformLogo";
import type { Recording } from "../../../types/recording";
import { formatDurationChineseMs, formatTime } from "../../../utils/format";

export const RecordingAvatar = memo(function RecordingAvatar({
  platform,
  roomId,
  avatarUrl,
  name,
}: Pick<Recording, "platform" | "roomId"> & {
  avatarUrl?: string | null;
  name: string;
}) {
  const [missingIcon, setMissingIcon] = useState<Recording["platform"]>();
  return (
    <span className="lr-history-avatar">
      <RoomAvatar
        platform={platform}
        roomId={roomId}
        name={name}
        avatarUrl={avatarUrl}
        size={42}
      />
      <span
        className="lr-history-platform"
        data-platform={platform}
        title={PLATFORM_LABEL[platform]}
        onErrorCapture={() => setMissingIcon(platform)}
      >
        {missingIcon === platform ? (
          PLATFORM_LABEL[platform]
        ) : (
          <PlatformIcon platform={platform} />
        )}
      </span>
    </span>
  );
});

export function RecordingTime({
  value,
  end,
}: {
  value: string | null;
  end?: boolean;
}) {
  const [date, time] = formatTime(value).split(" ");
  return (
    <div className="lr-history-time">
      <span className="lr-history-time-label">{end ? "结束" : "开始"}</span>
      <span>{time ? date : null}</span>
      {time && " "}
      <b>{time ?? date}</b>
    </div>
  );
}

export function RecordingDuration({ ms }: { ms?: number | null }) {
  return (
    <div
      className="lr-history-duration"
      data-long={ms != null && ms >= 100 * 3600000}
    >
      {ms == null
        ? "—"
        : Array.from(
            formatDurationChineseMs(ms).matchAll(/(\d+)(\D+)/g),
            ([, digits, unit]) => (
              <span key={unit}>
                <b>{digits}</b>
                {unit}
              </span>
            ),
          )}
    </div>
  );
}

function danmakuLabel({
  hasDanmaku,
  danmakuCount,
  state,
}: Pick<Recording, "hasDanmaku" | "danmakuCount" | "state">) {
  if (hasDanmaku ?? (danmakuCount ?? 0) > 0) return "有弹幕";
  if (hasDanmaku == null && danmakuCount == null) return "弹幕未知";
  return ["recording", "reconnecting", "pending"].includes(state)
    ? "暂无弹幕"
    : "无弹幕";
}

export function RecordingDanmaku({ recording }: { recording: Recording }) {
  const label = danmakuLabel(recording);
  return (
    <div className="lr-history-chat" data-saved={label === "有弹幕"}>
      <ChatMark saved={label === "有弹幕"} unknown={label === "弹幕未知"} />
      {label}
    </div>
  );
}
