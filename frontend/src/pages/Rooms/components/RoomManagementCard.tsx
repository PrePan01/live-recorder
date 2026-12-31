import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Input, Select, Tag, Tooltip, Typography } from "antd";
import {
  DeleteOutlined,
  EditOutlined,
  HolderOutlined,
  ScheduleOutlined,
  StarFilled,
  StarOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import type { Room } from "../../../types/room";
import { useRoomStore } from "../../../stores/roomStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useRoomSortableItem } from "../../../components/RoomSortable";
import DirectoryPicker from "../../../components/DirectoryPicker";
import { PlatformLogoTag } from "../../../components/PlatformLogo";
import { MonitorStateTag } from "../../../components/StatusTags";
import { renderRoomPlanTags } from "../../../components/RoomPlanTags";
import RoomAvatar from "../../Monitor/components/RoomAvatar";
import { ApiError } from "../../../types/error";
import { describeError } from "../../../utils/error/errorMap";
import { roomListState } from "../utils/filterRooms";
import {
  roomPolicy,
  DEFAULT_ROOM_POLICY,
  isDefaultPolicy,
  roomPolicyPatch,
  type RoomPolicy,
} from "../utils/roomPolicy";
import RoomPolicyFields, { RoomEnabledControl } from "./RoomPolicyFields";

const errorText = (error: unknown) =>
  error instanceof ApiError
    ? describeError(error.code, error.message)
    : "保存失败，请重试";

const DIRECTORY_OPTIONS = [
  { value: "default", label: "默认路径" },
  { value: "custom", label: "自定义路径" },
];

export default memo(function RoomManagementCard({
  room,
  selected,
  onSelect,
  onEdit,
  onPlans,
  onDelete,
}: {
  room: Room;
  selected: boolean;
  onSelect: (id: string, selected: boolean) => void;
  onEdit: (room: Room) => void;
  onPlans: (room: Room) => void;
  onDelete: (rooms: Room[]) => void;
}) {
  const settings = useSettingsStore((s) => s.settings);
  const { message } = App.useApp();
  const editRoom = useRoomStore((s) => s.editRoom);
  const favoriteRoom = useRoomStore((s) => s.favoriteRoom);
  const [draft, setDraft] = useState<RoomPolicy>({});
  const pendingDraft = useRef<RoomPolicy>({});
  const policySaveVersion = useRef(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState<string | null>(null);
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [favoriteError, setFavoriteError] = useState("");
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directorySaving, setDirectorySaving] = useState(false);
  const recordingDirectory = room.recordingDirectory ?? null;
  const directoryPath = recordingDirectory ?? settings?.recordingDirectory;
  const directoryLocked = Boolean(room.activeRecording) ||
    room.monitorState === "recording" || room.monitorState === "reconnecting";
  const { setNodeRef, style, attributes, listeners } = useRoomSortableItem(
    room.id,
    "management",
  );
  const policy: RoomPolicy = { ...roomPolicy(room), ...draft };
  useEffect(() => {
    if (
      saving ||
      error ||
      pendingDraft.current !== draft ||
      !Object.keys(draft).length
    )
      return;
    const confirmed = roomPolicy(room);
    if (
      (Object.keys(draft) as (keyof RoomPolicy)[]).every(
        (key) => draft[key] === confirmed[key],
      )
    ) {
      pendingDraft.current = {};
      setDraft({});
    }
  }, [room, draft, saving, error]);
  const tagsRef = useRef<HTMLDivElement>(null);
  const [visibleTagCount, setVisibleTagCount] = useState(room.tags.length);
  useLayoutEffect(() => {
    const el = tagsRef.current;
    if (!el) return;
    const measure = () => {
      const nodes = Array.from(
        el.querySelectorAll<HTMLElement>("[data-tag-index]"),
      );
      if (nodes.length === 0) {
        setVisibleTagCount(0);
        return;
      }
      const gap = 4;
      let used = 0;
      let fits = 0;
      for (let i = 0; i < nodes.length; i++) {
        const width = nodes[i].offsetWidth + (i > 0 ? gap : 0);
        if (used + width > el.clientWidth) break;
        used += width;
        fits++;
      }
      setVisibleTagCount(Math.max(Math.min(fits, nodes.length), 1));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [room.tags]);
  const hiddenTags = room.tags.slice(visibleTagCount);
  const save = async (patch: RoomPolicy) => {
    const version = ++policySaveVersion.current;
    const next = roomPolicyPatch({ ...pendingDraft.current, ...patch }, settings);
    pendingDraft.current = next;
    setDraft(next);
    setSaving(true);
    setError("");
    try {
      await editRoom(room.id, next);
    } catch (error) {
      if (version === policySaveVersion.current) setError(errorText(error));
    } finally {
      if (version === policySaveVersion.current) setSaving(false);
    }
  };
  const saveName = async () => {
    if (name === null || nameSaving) return;
    if (name.trim() === room.displayName) {
      setName(null);
      return;
    }
    setNameSaving(true);
    setNameError("");
    try {
      await editRoom(room.id, { displayName: name.trim() });
      setName(null);
    } catch (error) {
      setNameError(errorText(error));
    } finally {
      setNameSaving(false);
    }
  };
  const saveDirectory = async (directory: string | null) => {
    if (directory === recordingDirectory || directorySaving) return;
    if (directoryLocked) {
      void message.error("录制期间无法更改录像保存目录");
      return;
    }
    setDirectorySaving(true);
    try {
      await editRoom(room.id, { recordingDirectory: directory });
    } catch (error) {
      void message.error(errorText(error));
    } finally {
      setDirectorySaving(false);
    }
  };
  const directorySelect = (
    <Select
      className="lr-room-directory-select"
      aria-label="录像保存目录"
      value={recordingDirectory ? "custom" : "default"}
      options={DIRECTORY_OPTIONS}
      disabled={directoryLocked || directorySaving}
      popupMatchSelectWidth={false}
      onSelect={(next) => {
        if (next === "custom") setDirectoryPickerOpen(true);
        else void saveDirectory(null);
      }}
    />
  );
  const directoryControl = (
    <div className="lr-room-policy-field lr-policy-sentence">
      <span>录像保存至</span>
      <Tooltip
        title={directoryPath ? <span className="lr-room-directory-path">{directoryPath}</span> : undefined}
        trigger={["hover", "focus"]}
      >
        <span
          className="lr-room-directory-trigger"
          tabIndex={directoryPath && (directoryLocked || directorySaving) ? 0 : undefined}
        >
          {directorySelect}
        </span>
      </Tooltip>
    </div>
  );
  return (
    <article
      ref={setNodeRef}
      style={style}
      data-room-id={room.id}
      aria-busy={saving}
      className={`lr-room-management-card lr-broadcast-channel${selected ? " is-selected" : ""}${policy.enabled ? "" : " is-disabled"}${room.monitorState === "recording" ? " is-recording" : ""}`}
    >
      <div className="lr-room-policy-identity">
        <div className="lr-room-policy-identity-top">
          <Checkbox
            aria-label={`选择 ${room.displayName}`}
            checked={selected}
            onChange={(event) => onSelect(room.id, event.target.checked)}
          />
          <button
            type="button"
            className="lr-room-policy-drag"
            aria-label={`拖动排序 ${room.displayName}`}
            {...attributes}
            {...listeners}
          >
            <HolderOutlined />
          </button>
        </div>
        <div className="lr-room-policy-identity-main">
          <div className="lr-room-policy-profile">
            <RoomAvatar
              platform={room.platform}
              roomId={room.id}
              avatarUrl={room.avatarUrl}
              name={room.displayName}
              live={room.lastLiveStatus === "live"}
              size={44}
            />
          </div>
          <div className="lr-room-policy-name">
            <PlatformLogoTag platform={room.platform} />
            {name !== null ? (
              <Input
                autoFocus
                aria-label="显示名"
                value={name}
                disabled={nameSaving}
                onChange={(event) => setName(event.target.value)}
                onBlur={() => void saveName()}
                onPressEnter={() => void saveName()}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setName(null);
                    setNameError("");
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="lr-room-policy-name-button"
                title={`${room.displayName || "待识别主播"} · 点击修改显示名`}
                onClick={() => setName(room.displayName)}
              >
                <span className="lr-room-policy-name-text">
                  {room.displayName || "待识别主播"}
                </span>
                <EditOutlined />
              </button>
            )}
            <Button
              type="text"
              size="small"
              className="lr-room-policy-favorite"
              loading={favoriteBusy}
              aria-label={`${room.favorited ? "取消收藏" : "收藏"} ${room.displayName}`}
              icon={room.favorited ? <StarFilled /> : <StarOutlined />}
              onClick={() => {
                setFavoriteBusy(true);
                setFavoriteError("");
                void favoriteRoom(room.id, !room.favorited)
                  .catch((error) => setFavoriteError(errorText(error)))
                  .finally(() => setFavoriteBusy(false));
              }}
            />
          </div>
          {favoriteError && (
            <span role="alert" className="lr-room-policy-error">
              {favoriteError}
            </span>
          )}
          {nameError && (
            <span role="alert" className="lr-room-policy-error">
              {nameError}
            </span>
          )}
          <div className="lr-room-policy-state-row">
            <div className="lr-channel-state">
              {roomListState(room) === "live" ? (
                <Tag style={{ background: "rgb(14, 122, 99)", color: "#fff" }}>直播中</Tag>
              ) : (
                <MonitorStateTag state={room.monitorState} />
              )}
              {renderRoomPlanTags(room.enabledPlans)}
            </div>
            <div className="lr-room-policy-tags">
              <div className="lr-room-policy-tags-row" ref={tagsRef}>
                {room.tags.map((tag, index) => (
                  <Tag
                    color={tag.color}
                    key={tag.id}
                    title={tag.name}
                    data-tag-index={index}
                    className={
                      index < visibleTagCount ? undefined : "lr-room-tag-ghost"
                    }
                  >
                    {tag.name}
                  </Tag>
                ))}
              </div>
              {hiddenTags.length > 0 && (
                <Tooltip title={hiddenTags.map((tag) => tag.name).join("、")}>
                  <span
                    className="lr-room-tags-more"
                    aria-label={`还有 ${hiddenTags.length} 个标签`}
                  >
                    +{hiddenTags.length}
                  </span>
                </Tooltip>
              )}
            </div>
          </div>

          {room.lastError && (
            <Tooltip title={room.lastError.message}>
              <span className="lr-room-policy-error lr-room-policy-last-error">
                {room.lastError.message}
              </span>
            </Tooltip>
          )}
        </div>
        <div className="lr-channel-power">
          <RoomEnabledControl
            compact
            enabled={draft.enabled ?? room.enabled}
            onChange={(enabled) => void save({ enabled })}
          />
          <Typography.Link
            className="lr-room-policy-url"
            href={room.liveRoomUrl ?? room.url}
            target="_blank"
            rel="noreferrer"
            copyable={{ text: room.url, tooltips: ["复制链接", "已复制"] }}
            title={room.url}
          >
            <span>打开直播间 ↗</span>
          </Typography.Link>
        </div>
      </div>
      <div className="lr-room-policy-settings">
        <RoomPolicyFields
          value={policy}
          settings={settings}
          platform={room.platform}
          effective={room.effective}
          onChange={(patch) => void save(patch)}
          hideEnabled
          presentation="console"
          directoryControl={directoryControl}
          status={
            error ? (
              <span className="lr-room-policy-error" role="alert">
                {error}
                <Button
                  size="small"
                  type="link"
                  disabled={saving}
                  onClick={() => void save({})}
                >
                  重试
                </Button>
              </span>
            ) : undefined
          }
        />
        {(!isDefaultPolicy(policy, settings) || (recordingDirectory && !directoryLocked)) && (
          <div className="lr-room-policy-reset">
            <Button
              type="text"
              size="small"
              className="lr-room-policy-url"
              icon={<UndoOutlined />}
              disabled={saving || directorySaving}
              aria-label={`恢复 ${room.displayName || "直播间"} 的默认设置`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (recordingDirectory && !directoryLocked) void saveDirectory(null);
                if (!isDefaultPolicy({ ...roomPolicy(room), ...pendingDraft.current }, settings)) {
                  void save(DEFAULT_ROOM_POLICY);
                }
              }}
            >
              恢复默认
            </Button>
          </div>
        )}
      </div>
      {directoryPickerOpen && (
        <DirectoryPicker
          open
          initialPath={settings?.recordingDirectory || undefined}
          onClose={() => setDirectoryPickerOpen(false)}
          onPick={(directory) => void saveDirectory(directory)}
        />
      )}
      <nav
        className="lr-room-management-actions"
        aria-label={`${room.displayName} 的操作`}
      >
        <Tooltip title="编辑" placement="left">
          <Button
            type="text"
            icon={<EditOutlined />}
            aria-label={`编辑 ${room.displayName}`}
            onClick={() => onEdit(room)}
          />
        </Tooltip>
        <Tooltip title="计划" placement="left">
          <Button
            type="text"
            icon={<ScheduleOutlined />}
            aria-label={`计划 ${room.displayName}`}
            onClick={() => onPlans(room)}
          />
        </Tooltip>
        <Tooltip title="删除" placement="left">
          <Button
            type="text"
            danger
            icon={<DeleteOutlined />}
            aria-label={`删除 ${room.displayName}`}
            onClick={() => onDelete([room])}
          />
        </Tooltip>
      </nav>
    </article>
  );
});
