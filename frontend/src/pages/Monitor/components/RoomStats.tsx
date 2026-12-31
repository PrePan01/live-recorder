import { memo, useEffect, useMemo, useState } from "react";
import dayjs from "dayjs";
import StatCard from "./StatCard";
import {
  useDisplayText,
  useElementVisible,
} from "../../../hooks/useDisplayClock";

function agoValue(checkedAt: number | null, now: number): string {
  if (checkedAt === null) return "尚未检测";
  const diff = Math.max(Math.trunc((now - checkedAt) / 1000), 0);
  if (diff < 10) return "刚刚";
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

function durationValue(startedAt: number | null, now: number): string {
  if (startedAt === null) return "—";
  const sec = Math.max(Math.trunc((now - startedAt) / 1000), 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}h${m}m` : m > 0 ? `${m}m${s}s` : `${s}s`;
}

const RollingDigit = memo(function RollingDigit({ value }: { value: string }) {
  const [rolling, setRolling] = useState<{
    current: string;
    previous: string | null;
  }>({
    current: value,
    previous: null,
  });

  if (rolling.current !== value) {
    setRolling({ current: value, previous: rolling.current });
  }
  useEffect(() => {
    if (rolling.previous === null) return;
    const timer = window.setTimeout(() => {
      setRolling({ current: rolling.current, previous: null });
    }, 260);
    return () => window.clearTimeout(timer);
  }, [rolling]);

  return (
    <span className="lr-stat__rolling-digit">
      {rolling.previous ? (
        <span className="lr-stat__value--rolling-old">{rolling.previous}</span>
      ) : null}
      <span
        className={rolling.previous ? "lr-stat__value--rolling-new" : undefined}
      >
        {rolling.current}
      </span>
    </span>
  );
});

function RollingNumber({ value }: { value: string }) {
  return (
    <span className="lr-stat__rolling-number">
      {[...value].map((digit, index) => (
        <RollingDigit key={index} value={digit} />
      ))}
    </span>
  );
}

const RollingDuration = memo(function RollingDuration({
  value,
}: {
  value: string;
}) {
  const parts = value.match(/\d+|[^\d]+/g) ?? [value];
  return (
    <div className="lr-stat__value lr-stat__value--recording lr-stat__value--rolling">
      {parts.map((part, index) =>
        /^\d+$/.test(part) ? (
          <RollingNumber key={`number-${index}`} value={part} />
        ) : (
          <span key={`unit-${index}`}>{part}</span>
        ),
      )}
    </div>
  );
});

const RoomStats = memo(function RoomStats({
  lastCheckedAt,
  startedAt,
  state,
}: {
  lastCheckedAt: string | null;
  startedAt: string | null;
  state:
    | "recording"
    | "reconnecting"
    | "checking"
    | "failed"
    | "idle"
    | "completed"
    | "disabled";
}) {
  const [ref, visible] = useElementVisible<HTMLDivElement>();
  const checked = useMemo(
    () => (lastCheckedAt ? dayjs(lastCheckedAt).valueOf() : null),
    [lastCheckedAt],
  );
  const started = useMemo(
    () => (startedAt ? dayjs(startedAt).valueOf() : null),
    [startedAt],
  );

  const recording = state === "recording" || state === "reconnecting";
  const tone =
    state === "failed"
      ? "failed"
      : recording
        ? "recording"
        : state === "checking"
          ? "checking"
          : "default";
  const ago = useDisplayText(visible && checked !== null, (now) =>
    agoValue(checked, now),
  );
  const duration = useDisplayText(
    visible && recording && started !== null,
    (now) => durationValue(started, now),
  );
  return (
    <div ref={ref} className="lr-room-stats">
      <StatCard label="最近检测" value={ago} tone={tone} />
      {recording ? (
        <div className="lr-stat lr-stat--duration lr-stat--duration-visible">
          <div className="lr-stat__label lr-stat__recording-label">
            <span className="lr-stat__recording-dot" aria-hidden="true" />
            {state === "reconnecting" ? "重连中" : "录制时长"}
          </div>
          <RollingDuration value={duration} />
        </div>
      ) : null}
    </div>
  );
});

export default RoomStats;
