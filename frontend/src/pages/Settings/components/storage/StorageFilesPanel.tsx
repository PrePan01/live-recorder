import { useEffect, useRef, useState, type ReactNode } from "react";
import { StorageSectionToggle } from "./StorageSectionToggle";
import { FileSearchOutlined, SafetyCertificateOutlined } from "@ant-design/icons";
import { Alert, App, Button, Space, Switch, Typography } from "antd";
import { fetchRecordings } from "../../../../api/recordings";
import { RecordingPlaybackModal } from "../../../../components/danmuku/RecordingPlaybackModal";
import { StorageActionButton } from "../../../../components/StorageActionButton";
import { availabilityStatus } from "../../../../utils/recording/availability";
import { useStorageStore } from "../../../../stores/storageStore";
import type { StorageRoom } from "../../../../api/storage";
import type { Recording } from "../../../../types/recording";
import { formatBytes } from "../../../../utils/format";
import { fileUnavailable } from "../../../../utils/recording/availability";
import {
  bytesToUnitValue,
  draftToBytes,
  limitSummary,
  type LimitDraft,
} from "../../../../utils/storageLimits";
import { StorageCleanupResults } from "./StorageCleanupResults";
import { StorageEnableConfirmModal } from "./StorageEnableConfirmModal";
import { StorageLimitConfirmModal } from "./StorageLimitConfirmModal";
import type { StorageLimitConfirmState } from "./StorageLimitConfirmModal";
import { StorageLimitEditor } from "./StorageLimitEditor";
import { StorageRoomLimits } from "./StorageRoomLimits";

const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");

export function StorageFilesPanel({ active = true }: { active?: boolean }) {
  const { message } = App.useApp();
  const snapshot = useStorageStore((s) => s.snapshot);
  const loading = useStorageStore((s) => s.loading);
  const error = useStorageStore((s) => s.error);
  const init = useStorageStore((s) => s.init);
  const refresh = useStorageStore((s) => s.refresh);
  const saveGlobalLimit = useStorageStore((s) => s.saveGlobalLimit);
  const saveRoomLimit = useStorageStore((s) => s.saveRoomLimit);
  const checkNow = useStorageStore((s) => s.checkNow);
  const resume = useStorageStore((s) => s.resume);
  const setEnabled = useStorageStore((s) => s.setEnabled);
  const restoreProtection = useStorageStore((s) => s.restoreProtection);
  const reviewRecording = useStorageStore((s) => s.reviewRecording);
  const removeItem = useStorageStore((s) => s.removeItem);
  const [globalDraft, setGlobalDraft] = useState<LimitDraft>({
    value: 0,
    unit: "MB",
  });
  const [editingGlobal, setEditingGlobal] = useState(false);
  const [roomDrafts, setRoomDrafts] = useState<Record<string, LimitDraft>>({});
  const [editingRoomId, setEditingRoomId] = useState<string | null>(null);
  const [roomQuery, setRoomQuery] = useState("");
  const [protectedExpanded, setProtectedExpanded] = useState(false);
  const [resultsExpanded, setResultsExpanded] = useState(false);
  const [confirm, setConfirm] = useState<StorageLimitConfirmState | null>(null);
  const [enableConfirmOpen, setEnableConfirmOpen] = useState(false);
  const [missingConfirm, setMissingConfirm] = useState<Record<string, boolean>>({});
  const [blockedExpanded, setBlockedExpanded] = useState(false);
  const [playingRecording, setPlayingRecording] = useState<Recording | null>(
    null,
  );
  const playbackRequest = useRef<AbortController | null>(null);
  if (!active && playingRecording) setPlayingRecording(null);

  useEffect(() => {
    init();
  }, [init]);

  useEffect(() => {
    if (active) return () => playbackRequest.current?.abort();
  }, [active]);

  const openRecording = async (recordingId: string) => {
    playbackRequest.current?.abort();
    const controller = new AbortController();
    playbackRequest.current = controller;
    try {
      const { items } = await fetchRecordings(
        { recordingId, pageSize: 1 },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const recording = items.find((item) => item.id === recordingId);
      if (
        recording?.state !== "completed" ||
        !recording.filePath ||
        recording.trash ||
        fileUnavailable(recording)
      ) {
        message.warning("录像当前无法播放");
        return;
      }
      setPlayingRecording(recording);
    } catch {
      if (!controller.signal.aborted) message.error("读取录像失败，请稍后重试");
    } finally {
      if (playbackRequest.current === controller) playbackRequest.current = null;
    }
  };

  useEffect(() => {
    if (!snapshot) return;
    setGlobalDraft((current) =>
      editingGlobal
        ? current
        : {
            value: bytesToUnitValue(snapshot.global.limitBytes, current.unit),
            unit: current.unit,
          },
    );
    setRoomDrafts((current) => {
      const next: Record<string, LimitDraft> = {};
      for (const room of snapshot.rooms) {
        next[room.id] = current[room.id] ?? {
          value: bytesToUnitValue(room.limitBytes, "MB"),
          unit: "MB",
        };
      }
      return next;
    });
  }, [snapshot, editingGlobal]);

  const startGlobalEdit = () => {
    if (!snapshot) return;
    setGlobalDraft((current) => ({
      value: bytesToUnitValue(snapshot.global.limitBytes, current.unit),
      unit: current.unit,
    }));
    setEditingGlobal(true);
  };

  const applyGlobal = async (confirmValue = false) => {
    const limitBytes = draftToBytes(globalDraft.value, globalDraft.unit);
    try {
      const result = await saveGlobalLimit(limitBytes, confirmValue);
      if (result.status === "confirmation_required") {
        setConfirm({
          scope: "global",
          valueMb: limitBytes,
          confirmation: result,
        });
        return;
      }
      setEditingGlobal(false);
      message.success("全局存储上限已保存");
    } catch {
      // 保存失败由 store.error 展示，保留编辑状态方便重试。
    }
  };

  const draftForRoom = (room: StorageRoom): LimitDraft =>
    roomDrafts[room.id] ?? {
      value: bytesToUnitValue(room.limitBytes, "MB"),
      unit: "MB",
    };

  const startRoomEdit = (room: StorageRoom) => {
    const draft = draftForRoom(room);
    setRoomDrafts((current) => ({
      ...current,
      [room.id]: {
        value: bytesToUnitValue(room.limitBytes, draft.unit),
        unit: draft.unit,
      },
    }));
    setEditingRoomId(room.id);
  };

  const applyRoom = async (room: StorageRoom, confirmValue = false) => {
    const draft = draftForRoom(room);
    const limitBytes = draftToBytes(draft.value, draft.unit);
    try {
      const result = await saveRoomLimit(room.id, limitBytes, confirmValue);
      if (result.status === "confirmation_required") {
        setConfirm({
          scope: "room",
          roomId: room.id,
          roomName: room.name,
          valueMb: limitBytes,
          confirmation: result,
        });
        return;
      }
      setEditingRoomId((current) => (current === room.id ? null : current));
      message.success("直播间存储上限已保存");
    } catch {
      // 保存失败由 store.error 展示，保留编辑状态方便重试。
    }
  };

  const handleReview = async (
    recordingId: string,
    action?: "confirm-missing",
  ) => {
    try {
      const result =
        action === "confirm-missing"
          ? await reviewRecording(recordingId, action)
          : await reviewRecording(recordingId);
      if (result.resolved) {
        setMissingConfirm((current) => {
          const next = { ...current };
          delete next[recordingId];
          return next;
        });
        message.success(
          action === "confirm-missing"
            ? "已人工确认原位置缺失并解除异常保护"
            : "已重新核对，录像已解除异常保护",
        );
      } else {
        setMissingConfirm((current) => {
          const next = { ...current };
          if (result.canConfirmMissing) next[recordingId] = true;
          else delete next[recordingId];
          return next;
        });
        message.warning(result.reason ?? "无法确认文件身份或完整性，已继续保护");
      }
    } catch {
      // 错误由 store.error 展示。
    }
  };

  const confirmSave = async () => {
    if (!confirm) return;
    let keepOpen = false;
    try {
      // 确认必须绑定用户实际看到的候选快照；名单变化时后端会要求重新预览。
      const confirmationId = confirm.confirmation.confirmationId;
      const result =
        confirm.scope === "global"
          ? await saveGlobalLimit(confirm.valueMb, true, confirmationId)
          : confirm.roomId
            ? await saveRoomLimit(
                confirm.roomId,
                confirm.valueMb,
                true,
                confirmationId,
              )
            : null;
      if (!result) return;
      if (result.status === "confirmation_required") {
        keepOpen = true;
        setConfirm({ ...confirm, confirmation: result, changed: true });
        message.warning("清理名单已变化，请重新核对后再确认");
        return;
      }
      if (confirm.scope === "global") {
        setEditingGlobal(false);
        message.success("全局存储上限已保存");
      } else if (confirm.roomId) {
        setEditingRoomId((current) =>
          current === confirm.roomId ? null : current,
        );
        message.success("直播间存储上限已保存");
      }
    } catch {
      // 保存失败由 store.error 展示。
    } finally {
      if (!keepOpen) setConfirm(null);
    }
  };

  if (!snapshot) {
    return (
      <div className="lr-storage-panel">
        {error && <Alert type="error" showIcon title={error} />}
        <div className="lr-storage-toolbar">
          <span className="lr-settings-note">正在读取存储占用…</span>
          <Button onClick={() => void refresh()}>重新读取</Button>
        </div>
      </div>
    );
  }

  const enabled = snapshot.enabled;
  const occupied = snapshot.occupancy;
  const pendingItems = snapshot.batch?.items.length
    ? snapshot.batch.items
    : (snapshot.preview ?? []);
  const executing = snapshot.batch?.status === "executing";
  const globalSummary = limitSummary(snapshot.global.limitBytes, globalDraft);
  const blockedLines = snapshot.blocked.map((item) => (
    <li key={item.scope + item.overBytes}>
      {`${
        item.scope === "global"
          ? "全局"
          : (snapshot.rooms.find((room) => "room:" + room.id === item.scope)
              ?.name ?? item.scope)
      }：超出 ${formatBytes(item.overBytes)}`}
    </li>
  ));
  const hiddenBlockedCount = Math.max(0, blockedLines.length - 2);
  const blockedReasons = snapshot.blocked.map((item) => item.reason);
  const blockedHasProtected = blockedReasons.some((reason) =>
    reason.includes("部分旧录像已加入保护"),
  );
  const blockedHasLegacy = blockedReasons.some((reason) =>
    reason.includes("部分旧录像无法自动清理"),
  );
  const blockedHasActive = blockedReasons.some(
    (reason) => reason.includes("正在录制") || reason.includes("处理"),
  );
  const blockedTitles = [
    blockedHasProtected || blockedHasLegacy ? "部分旧录像无法自动清理" : "",
    blockedHasProtected ? "存在加入保护的录像" : "",
  ].filter(Boolean);
  if (blockedHasActive && blockedTitles.length)
    blockedTitles.push("部分录像正在录制/处理");
  const blockedTitle = blockedTitles.join("，") || "正在录制/处理";
  type StorageNotice = {
    key: string;
    tone: "error" | "warning" | "info";
    title: string;
    detail?: ReactNode;
    action?: ReactNode;
  };
  const notices: StorageNotice[] = [];
  const autoCleanupNotices: StorageNotice[] = [];
  if (enabled && snapshot.paused) {
    autoCleanupNotices.push({
      key: "paused",
      tone: "warning",
      title: "自动清理已暂停",
      action: (
        <Button loading={loading} onClick={() => void resume()}>
          恢复自动清理
        </Button>
      ),
    });
  }
  if (enabled && !snapshot.native.available) {
    autoCleanupNotices.push({
      key: "native",
      tone: "error",
      title: "本机系统回收站不可用，自动清理不会执行",
      detail:
        snapshot.native.reason ??
        "没有可用的原生回收站能力，录像不会被移动或永久删除。",
    });
  }
  if (error) {
    notices.push({ key: "error", tone: "error", title: error });
  }
  if (enabled && blockedLines.length > 0) {
    autoCleanupNotices.push({
      key: "blocked",
      tone: "warning",
      title: blockedTitle,
      detail: (
        <div className="lr-storage-notice__blocked">
          <ul className="lr-storage-notice__list">
            {blockedExpanded ? blockedLines : blockedLines.slice(0, 2)}
          </ul>
          {hiddenBlockedCount > 0 && (
            <Button
              type="link"
              size="small"
              className="lr-storage-notice__more"
              onClick={() => setBlockedExpanded((expanded) => !expanded)}
            >
              {blockedExpanded ? "收起" : `展开其余 ${hiddenBlockedCount} 项`}
            </Button>
          )}
        </div>
      ),
    });
  }
  // Avoid repeating the native trash failure that is already shown above.
  const shownReasons = new Set<string>();
  if (enabled && !snapshot.native.available && snapshot.native.reason) {
    shownReasons.add(snapshot.native.reason);
  }
  if (
    enabled &&
    snapshot.lastReason &&
    !snapshot.paused &&
    !shownReasons.has(snapshot.lastReason)
  ) {
    autoCleanupNotices.push({
      key: "lastReason",
      tone: "info",
      title: snapshot.lastReason,
    });
  }
  if (occupied.unavailableBytes > 0) {
    notices.push({
      key: "unavailable",
      tone: "warning",
      title: `暂不可用 ${size(occupied.unavailableBytes)}`,
      detail:
        "部分视频文件当前无法访问，请检查磁盘连接或访问权限；这部分空间仍计入应用占用和存储上限。",
    });
  }
  const renderNotices = (items: StorageNotice[]) =>
    items.length === 0 ? null : (
      <div className="lr-storage-notices" role="status" aria-live="polite">
        {items.map((notice) => (
          <div
            key={notice.key}
            className={`lr-storage-notice lr-storage-notice--${notice.tone}${notice.key === "paused" ? " lr-storage-notice--paused" : ""}`}
          >
            <span className="lr-storage-notice__mark" aria-hidden="true" />
            <div className="lr-storage-notice__body">
              <span className="lr-storage-notice__title">{notice.title}</span>
              {notice.detail && (
                <div className="lr-storage-notice__detail">
                  {notice.detail}
                </div>
              )}
            </div>
            {notice.action && (
              <div className="lr-storage-notice__action">{notice.action}</div>
            )}
          </div>
        ))}
      </div>
    );

  return (
    <div className="lr-storage-panel">
      <div className="lr-storage-toolbar">
        <div className="lr-storage-context">
          <strong>{occupied.files} 个视频文件</strong>
        </div>
        <Button
          icon={<FileSearchOutlined aria-hidden="true" />}
          loading={loading}
          disabled={snapshot.paused}
          onClick={() => {
            void checkNow().catch(() => undefined);
          }}
        >
          立即检查
        </Button>
      </div>
      {renderNotices(notices)}

      <div className="lr-storage-occupancy" aria-label="应用视频占用">
        <div>
          <span>录像总大小</span>
          <strong>{size(occupied.heldBytes)}</strong>
        </div>
        <div>
          <span>已完成</span>
          <strong>{size(occupied.completedBytes)}</strong>
        </div>
        <div>
          <span>录制中</span>
          <strong>{size(occupied.recordingBytes)}</strong>
        </div>
      </div>
      {snapshot.pendingReview.length > 0 && (
        <div className="lr-storage-section">
          <Typography.Text strong>待核对录像</Typography.Text>
          <ul className="lr-storage-protected">
            {snapshot.pendingReview.map((item) => (
              <li key={item.recordingId}>
                <div>
                  <strong>{item.title || item.recordingId}</strong>
                  <span className="lr-settings-note">{item.roomName}</span>
                  <span className="lr-settings-note">{item.reason}</span>
                </div>
                <Space size="small" wrap>
                  <StorageActionButton
                    action="review"
                    target={item.title || item.recordingId}
                    loading={loading}
                    onClick={() => void handleReview(item.recordingId)}
                  />
                  {missingConfirm[item.recordingId] && (
                    <Button
                      size="small"
                      danger
                      loading={loading}
                      onClick={() =>
                        void handleReview(item.recordingId, "confirm-missing")
                      }
                    >
                      确认原位置缺失
                    </Button>
                  )}
                </Space>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="lr-storage-enable-row">
        <span className="lr-settings-row__label">启用自动清理</span>
        <Switch
          aria-label="启用自动清理"
          checked={enabled}
          loading={loading}
          onChange={(checked) => {
            if (checked) {
              setEnableConfirmOpen(true);
              return;
            }
            void setEnabled(false);
          }}
        />
      </div>
      {renderNotices(autoCleanupNotices)}
      {enabled && (
        <>
          <div className="lr-storage-limit-row">
            <h3 className="lr-storage-limit-title">全局存储上限</h3>
            {editingGlobal ? (
              <StorageLimitEditor
                draft={globalDraft}
                onChange={setGlobalDraft}
                onApply={() => void applyGlobal()}
                loading={loading}
                ariaLabel="全局存储上限"
                unitAriaLabel="全局存储上限单位"
              />
            ) : (
              <div className="lr-storage-limit-row__display">
                <span
                  title={globalSummary}
                  className={
                    snapshot.global.limitBytes > 0
                      ? "lr-settings-error"
                      : "lr-settings-note"
                  }
                >
                  {globalSummary}
                </span>
                <StorageActionButton
                  action="edit"
                  target="全局存储上限"
                  disabled={loading}
                  onClick={startGlobalEdit}
                />
              </div>
            )}
          </div>

          <StorageRoomLimits
            rooms={snapshot.rooms}
            pendingItems={pendingItems}
            uncleanable={snapshot.uncleanable ?? []}
            protectedIds={
              new Set(snapshot.protected.map((item) => item.recordingId))
            }
            executing={executing}
            drafts={roomDrafts}
            editingRoomId={editingRoomId}
            loading={loading}
            roomQuery={roomQuery}
            onRoomQueryChange={setRoomQuery}
            onStartEdit={startRoomEdit}
            onDraftChange={(roomId, draft) =>
              setRoomDrafts((current) => ({ ...current, [roomId]: draft }))
            }
            onApply={(room) => void applyRoom(room)}
            onPlay={(recordingId) => void openRecording(recordingId)}
            onRemoveItem={(recordingId) => void removeItem(recordingId)}
          />
          {playingRecording && (
            <RecordingPlaybackModal
              recording={playingRecording}
              onClose={() => setPlayingRecording(null)}
            />
          )}

          <div>
            {snapshot.protected.length > 0 && (
              <div className="lr-storage-section lr-storage-history">
                <StorageSectionToggle
                  icon={<SafetyCertificateOutlined aria-hidden="true" />}
                  title="受保护的录像"
                  count={snapshot.protected.length}
                  controls="storage-protected-recordings"
                  expanded={protectedExpanded}
                  onToggle={() => setProtectedExpanded((expanded) => !expanded)}
                />
                {protectedExpanded && (
                  <ul id="storage-protected-recordings" className="lr-storage-protected">
                    {snapshot.protected.map((item) => (
                      <li key={item.recordingId}>
                        <div>
                          <strong>
                            {item.title || item.recordingId}({size(item.sizeBytes)})
                          </strong>
                          <span className="lr-settings-note">
                            {item.roomName}
                            {item.availability && item.availability !== "available" &&
                              ` · ${availabilityStatus[item.availability].label}`}
                          </span>
                        </div>
                        <StorageActionButton
                          action="restore"
                          target={item.title || item.recordingId}
                          loading={loading}
                          onClick={() => void restoreProtection(item.recordingId)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <StorageCleanupResults
              results={snapshot.results}
              expanded={resultsExpanded}
              onToggle={() => setResultsExpanded((expanded) => !expanded)}
            />
          </div>
        </>
      )}

      <StorageEnableConfirmModal
        open={enableConfirmOpen}
        loading={loading}
        onCancel={() => setEnableConfirmOpen(false)}
        onConfirm={() => {
          setEnableConfirmOpen(false);
          void setEnabled(true);
        }}
      />

      <StorageLimitConfirmModal
        confirm={confirm}
        onCancel={() => setConfirm(null)}
        onConfirm={confirmSave}
      />
    </div>
  );
}
