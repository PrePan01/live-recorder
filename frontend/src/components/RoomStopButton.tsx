import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { App, Button, Input, Popconfirm, Popover, Space } from "antd";
import RecordingStopIcon from "./RecordingStopIcon";
import { setDelayedStop } from "../api/rooms";
import { useRoomStore } from "../stores/roomStore";
import { useSettingsStore } from "../stores/settingsStore";
import type { Room } from "../types/room";

const durationInputStyle = { width: 64, height: 28, minHeight: 28 };

function stopTime(at: string) {
  return new Date(at).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function StopCountdown({ at }: { at: string }) {
  const deadline = Date.parse(at);
  const [remaining, setRemaining] = useState(() => deadline - Date.now());

  useEffect(() => {
    let timer: number;
    function refresh() {
      window.clearTimeout(timer);
      const ms = deadline - Date.now();
      setRemaining(ms);
      // 按截止时间对齐秒边界，切回页面时重新校准。
      if (ms > 0) timer = window.setTimeout(refresh, ms % 1_000 || 1_000);
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [deadline]);

  const total = Math.max(0, Math.ceil(remaining / 1_000));
  const hours = Math.floor(total / 3600);
  const parts = [Math.floor(total / 60) % 60, total % 60];
  if (hours) parts.unshift(hours);
  const time = parts.map((value) => String(value).padStart(2, "0")).join(":");
  return (
    <span className="lr-room-stop__countdown" data-hours={hours > 0}>
      {time}后停止录制
    </span>
  );
}

export type StopPanel = "now" | "later" | null;

export default function RoomStopButton({
  room,
  loading,
  onStop,
  preview,
}: {
  room: Room;
  loading: boolean;
  onStop: (room: Room) => void;
  preview?: {
    elapsed: string;
    shortcutTitle: string;
    disabled: boolean;
    panel: StopPanel;
    setPanel: Dispatch<SetStateAction<StopPanel>>;
  };
}) {
  const { message } = App.useApp();
  const [localPanel, setLocalPanel] = useState<StopPanel>(null);
  const panel = preview ? preview.panel : localPanel;
  const setPanel = preview?.setPanel ?? setLocalPanel;
  const disabled = loading || !!preview?.disabled;
  const [hours, setHours] = useState("");
  const [minutes, setMinutes] = useState("");
  const [saving, setSaving] = useState(false);
  const active = room.activeRecording;
  const enabled = useSettingsStore((s) => s.settings?.delayedStopEnabled === true);
  const at = enabled ? active?.scheduledStopAt : undefined;
  useEffect(() => {
    if (!enabled && panel === "later") setPanel(null);
  }, [enabled, panel, setPanel]);
  const total = Number(hours) * 60 + Number(minutes);
  const valid =
    /^\d{0,2}$/.test(hours) &&
    /^\d{0,2}$/.test(minutes) &&
    Number(minutes) < 60 &&
    total > 0;

  async function save(delay: number | null) {
    if (!active || saving || disabled) return;
    setSaving(true);
    try {
      const result = await setDelayedStop(room.id, active.recordingId, delay);
      if (!useSettingsStore.getState().settings?.delayedStopEnabled) return;
      // 事件推送可能先于请求返回，避免覆盖更新的计划或下一次录制。
      const store = useRoomStore.getState();
      const current = store.rooms.find((item) => item.id === room.id);
      const recording = current?.activeRecording;
      if (
        current &&
        recording?.recordingId === active.recordingId &&
        recording.scheduledStopAt === at &&
        at !== (result ?? undefined)
      ) {
        store.upsertRoom({
          ...current,
          activeRecording: {
            ...recording,
            scheduledStopAt: result ?? undefined,
          },
        });
      }
      message.success(
        result ? `将在 ${stopTime(result)} 停止录制` : "已取消延迟停止",
      );
      setPanel((prev) => (prev === "later" ? null : prev));
    } catch {
      message.error("设置失败，请检查当前录制状态后重试");
    } finally {
      setSaving(false);
    }
  }

  const stopButton = (
    <Button
      size={preview ? "small" : "middle"}
      danger
      className="lr-record-stop-button"
      tabIndex={enabled ? -1 : undefined}
      aria-hidden={enabled}
      loading={loading}
      disabled={disabled || saving}
      icon={at ? undefined : <RecordingStopIcon />}
    >
      {at ? (
        <StopCountdown key={at} at={at} />
      ) : preview ? (
        <span>停止录制（{preview.elapsed}）</span>
      ) : (
        <span className="lr-room-card__action-label">停止录制</span>
      )}
    </Button>
  );
  const confirmStop = (trigger: React.ReactElement) => (
    <Popconfirm
      title="确定停止当前录制？"
      open={panel === "now"}
      destroyOnHidden={!!preview}
      cancelButtonProps={preview ? { autoFocus: true } : undefined}
      onOpenChange={(open) =>
        setPanel((prev) => (open ? "now" : prev === "now" ? null : prev))
      }
      onConfirm={() => onStop(room)}
    >
      {trigger}
    </Popconfirm>
  );

  if (!enabled) {
    return (
      <div className="lr-room-stop" title={preview?.shortcutTitle}>
        {confirmStop(stopButton)}
      </div>
    );
  }

  return (
    <div
      className="lr-room-stop"
      data-open={panel !== null}
      data-loading={disabled}
      data-delayed="true"
      title={preview?.shortcutTitle}
    >
      {stopButton}
      <div
        className="lr-room-stop__choices ant-btn ant-btn-dangerous lr-record-stop-button"
        role="group"
        aria-label={at ? `停止录制，计划于 ${stopTime(at)} 停止` : "停止录制"}
      >
        {confirmStop(
          <button type="button" disabled={disabled || saving}>
            <span>
              立即
              <wbr />
              停止
            </span>
          </button>
        )}
        <Popover
          trigger="click"
          title="多久后停止录像"
          open={panel === "later"}
          onOpenChange={(open) => {
            if (open) {
              setHours("");
              setMinutes("");
            }
            setPanel((prev) =>
              open ? "later" : prev === "later" ? null : prev,
            );
          }}
          content={
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (valid) void save(total);
              }}
            >
              <Space orientation="vertical">
                {at && (
                  <span>
                    将于 {new Date(at).toLocaleString("zh-CN")} 停止录制
                  </span>
                )}
                <Space>
                  <Input
                    aria-label="小时"
                    inputMode="numeric"
                    placeholder="0"
                    style={durationInputStyle}
                    value={hours}
                    onChange={(event) => setHours(event.target.value)}
                  />
                  小时
                  <Input
                    aria-label="分钟"
                    inputMode="numeric"
                    placeholder="0"
                    style={durationInputStyle}
                    value={minutes}
                    onChange={(event) => setMinutes(event.target.value)}
                  />
                  分钟
                </Space>
                {!valid && (hours || minutes) && (
                  <span role="alert">0–99小时，0–59分钟，至少 1 分钟</span>
                )}
                <Space>
                  <Button
                    type="primary"
                    htmlType="submit"
                    disabled={!valid || disabled}
                    loading={saving}
                  >
                    {at ? "更新" : "确定"}
                  </Button>
                  {at && (
                    <Button
                      disabled={saving || disabled}
                      onClick={() => void save(null)}
                    >
                      取消
                    </Button>
                  )}
                </Space>
              </Space>
            </form>
          }
        >
          <button type="button" disabled={!active || disabled || saving}>
            <span>
              延迟
              <wbr />
              停止
            </span>
          </button>
        </Popover>
      </div>
    </div>
  );
}
