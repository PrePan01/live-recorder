import { Button, Input, Table, Tag } from "antd";
import { StorageActionButton } from "../../../../components/StorageActionButton";
import { DownOutlined, RightOutlined, SearchOutlined } from "@ant-design/icons";
import type {
  StorageBatchItem,
  StorageRoom,
  StorageUncleanable,
} from "../../../../api/storage";
import { PlatformIcon } from "../../../../components/PlatformLogo";
import { PLATFORM_LABEL } from "../../../../constant/platformDisplayConstants";
import type { Platform } from "../../../../types/room";
import { formatBytes } from "../../../../utils/format";
import {
  bytesToUnitValue,
  limitSummary,
  type LimitDraft,
} from "../../../../utils/storageLimits";
import { StorageLimitEditor } from "./StorageLimitEditor";

const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");

function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function knownPlatform(platform: string): Platform | null {
  return platform in PLATFORM_LABEL ? (platform as Platform) : null;
}

function PendingCleanupList({
  items,
  loading,
  executing,
  onPlay,
  onRemoveItem,
}: {
  items: StorageBatchItem[];
  loading: boolean;
  executing: boolean;
  onPlay: (recordingId: string) => void;
  onRemoveItem: (recordingId: string) => void;
}) {
  return (
    <div className="lr-storage-room-pending">
      <div className="lr-storage-room-pending__title">即将被清理的文件</div>
      <ul className="lr-storage-room-pending__list" role="list">
        {items.map((item) => {
          const files = item.files.length
            ? item.files
            : item.primaryPath
              ? [{ path: item.primaryPath, sizeBytes: item.sizeBytes }]
              : [];
          return (
            <li
              key={item.recordingId}
              className="lr-storage-room-pending__item"
              role="listitem"
            >
              <div className="lr-storage-room-pending__files">
                {files.map((file) => (
                  <div
                    key={file.path}
                    className="lr-storage-room-pending__file"
                  >
                    {file.path === item.primaryPath ? (
                      <button
                        type="button"
                        className="lr-storage-room-pending__name lr-storage-room-pending__play"
                        title={file.path}
                        aria-label={`播放录像：${fileNameOf(file.path)}`}
                        onClick={() => onPlay(item.recordingId)}
                      >
                        {fileNameOf(file.path)}
                      </button>
                    ) : (
                      <span
                        className="lr-storage-room-pending__name"
                        title={file.path}
                      >
                        {fileNameOf(file.path)}
                      </span>
                    )}
                    <span className="lr-storage-room-pending__size">
                      {size(file.sizeBytes)}
                    </span>
                  </div>
                ))}
              </div>
              <StorageActionButton
                action="remove"
                target={item.title || item.primaryPath || item.recordingId}
                disabled={executing}
                loading={loading && !executing}
                onClick={() => onRemoveItem(item.recordingId)}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function UncleanableList({
  items,
  protectedIds,
}: {
  items: StorageUncleanable[];
  protectedIds: ReadonlySet<string>;
}) {
  const allProtected = items.every((item) =>
    protectedIds.has(item.recordingId),
  );
  return (
    <div className="lr-storage-room-pending lr-storage-room-uncleanable">
      <div className="lr-storage-room-pending__title">
        {allProtected ? "已加入保护的录像" : "无法自动清理的文件"}
      </div>
      <ul className="lr-storage-room-pending__list" role="list">
        {items.map((item) => {
          const status = protectedIds.has(item.recordingId)
            ? "录像已加入保护"
            : "无法自动清理";
          const files = item.files.length
            ? item.files
            : [
                {
                  path: item.title || item.recordingId,
                  sizeBytes: item.sizeBytes,
                },
              ];
          return (
            <li
              key={item.recordingId}
              className="lr-storage-room-pending__item"
              role="listitem"
            >
              <div className="lr-storage-room-pending__files">
                {files.map((file) => (
                  <div
                    key={file.path}
                    className="lr-storage-room-pending__file"
                  >
                    <span className="lr-storage-room-uncleanable__file">
                      <span
                        className="lr-storage-room-pending__name"
                        title={file.path}
                      >
                        {fileNameOf(file.path)}
                      </span>
                      <Tag
                        color="error"
                        className="lr-storage-uncleanable-tag"
                      >
                        {status}
                      </Tag>
                    </span>
                    <span className="lr-storage-room-pending__size">
                      {size(file.sizeBytes)}
                    </span>
                  </div>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function StorageRoomLimits({
  rooms,
  pendingItems,
  uncleanable,
  protectedIds,
  executing,
  drafts,
  editingRoomId,
  loading,
  roomQuery,
  onRoomQueryChange,
  onStartEdit,
  onDraftChange,
  onApply,
  onPlay,
  onRemoveItem,
}: {
  rooms: StorageRoom[];
  pendingItems: StorageBatchItem[];
  uncleanable: StorageUncleanable[];
  protectedIds: ReadonlySet<string>;
  executing: boolean;
  drafts: Record<string, LimitDraft>;
  editingRoomId: string | null;
  loading: boolean;
  roomQuery: string;
  onRoomQueryChange: (query: string) => void;
  onStartEdit: (room: StorageRoom) => void;
  onDraftChange: (roomId: string, draft: LimitDraft) => void;
  onApply: (room: StorageRoom) => void;
  onPlay: (recordingId: string) => void;
  onRemoveItem: (recordingId: string) => void;
}) {
  const normalizedRoomQuery = roomQuery.trim().toLowerCase();
  const filteredRooms = normalizedRoomQuery
    ? rooms.filter((room) =>
        (room.name || room.id).toLowerCase().includes(normalizedRoomQuery),
      )
    : rooms;
  const pendingByRoom = new Map<string, StorageBatchItem[]>();
  for (const item of pendingItems) {
    if (!item.roomId) continue;
    const list = pendingByRoom.get(item.roomId) ?? [];
    list.push(item);
    pendingByRoom.set(item.roomId, list);
  }
  const uncleanableByRoom = new Map<string, StorageUncleanable[]>();
  for (const item of uncleanable) {
    if (!item.roomId) continue;
    const list = uncleanableByRoom.get(item.roomId) ?? [];
    list.push(item);
    uncleanableByRoom.set(item.roomId, list);
  }
  const draftForRoom = (room: StorageRoom): LimitDraft =>
    drafts[room.id] ?? {
      value: bytesToUnitValue(room.limitBytes, "MB"),
      unit: "MB",
    };
  return (
    <Table<StorageRoom>
      className="lr-storage-room-table"
      size="small"
      rowKey="id"
      title={() => (
        <div className="lr-storage-room-heading">
          <h3 className="lr-storage-limit-title">直播间存储上限</h3>
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined aria-hidden="true" />}
            placeholder="搜索直播间"
            aria-label="搜索直播间名称"
            value={roomQuery}
            onChange={(e) => onRoomQueryChange(e.target.value)}
          />
        </div>
      )}
      pagination={false}
      locale={{
        emptyText: normalizedRoomQuery ? "没有匹配的直播间" : "暂无直播间",
      }}
      dataSource={filteredRooms}
      scroll={{ x: 590, y: 240 }}
      expandable={{
        columnWidth:
          pendingByRoom.size || uncleanableByRoom.size ? 64 : 12,
        rowExpandable: (room) =>
          pendingByRoom.has(room.id) || uncleanableByRoom.has(room.id),
        expandIcon: ({ expanded, onExpand, expandable, record }) => {
          if (!expandable) return null;
          const pendingCount = pendingByRoom.get(record.id)?.length ?? 0;
          const blockedItems = uncleanableByRoom.get(record.id) ?? [];
          const protectedCount = blockedItems.filter((item) =>
            protectedIds.has(item.recordingId),
          ).length;
          const uncleanableCount = blockedItems.length - protectedCount;
          const blockedDetails = [
            protectedCount ? `${protectedCount} 条录像已加入保护` : "",
            uncleanableCount ? `无法自动清理 ${uncleanableCount} 条录像` : "",
          ].filter(Boolean);
          const detail =
            blockedDetails.length > 0
              ? [`待清理 ${pendingCount} 条录像`, ...blockedDetails].join("，")
              : `待清理文件，共 ${pendingCount} 条录像`;
          const title = protectedCount
            ? detail
            : uncleanableCount
              ? `待清理 ${pendingCount} 条，无法自动清理 ${uncleanableCount} 条`
              : `待清理 ${pendingCount} 条录像`;
          return (
            <Button
              type="text"
              size="small"
              className="lr-storage-room-expand"
              aria-label={`${expanded ? "收起" : "展开"} ${record.name || record.id} 的${detail}`}
              title={title}
              aria-expanded={expanded}
              icon={expanded ? <DownOutlined /> : <RightOutlined />}
              onClick={(event) => {
                event.stopPropagation();
                onExpand(record, event);
              }}
            >
              <span>{pendingCount + blockedItems.length}</span>
            </Button>
          );
        },
        expandedRowRender: (room) => {
          const items = pendingByRoom.get(room.id) ?? [];
          const uncleanableItems = uncleanableByRoom.get(room.id) ?? [];
          return (
            <div className="lr-storage-room-expanded">
              {items.length > 0 && (
                <PendingCleanupList
                  items={items}
                  loading={loading}
                  executing={executing}
                  onPlay={onPlay}
                  onRemoveItem={onRemoveItem}
                />
              )}
              {uncleanableItems.length > 0 && (
                <UncleanableList
                  items={uncleanableItems}
                  protectedIds={protectedIds}
                />
              )}
            </div>
          );
        },
      }}
      columns={[
        {
          title: "直播间",
          key: "name",
          width: "40%",
          render: (_: unknown, room: StorageRoom) => {
            const platform = knownPlatform(room.platform);
            const name = room.name || room.id;
            return (
              <div className="lr-storage-room-name">
                {platform && (
                  <span
                    className="lr-storage-room-name__logo"
                    title={PLATFORM_LABEL[platform]}
                  >
                    <PlatformIcon platform={platform} size={16} />
                  </span>
                )}
                <strong title={name}>{name}</strong>
              </div>
            );
          },
        },
        {
          title: "占用",
          key: "occupied",
          align: "left",
          width: "22%",
          sorter: (a: StorageRoom, b: StorageRoom) =>
            a.occupiedBytes - b.occupiedBytes,
          sortDirections: ["ascend", "descend"],
          showSorterTooltip: false,
          render: (_: unknown, room: StorageRoom) => (
            <div className="lr-storage-occupied-cell">
              <span>{size(room.occupiedBytes)}</span>
              {room.overBytes > 0 && (
                <span
                  className="lr-storage-occupied-cell__over"
                  title={`超出上限 ${formatBytes(room.overBytes)}`}
                >
                  超出 {formatBytes(room.overBytes)}
                </span>
              )}
            </div>
          ),
        },
        {
          title: "存储上限",
          key: "limit",
          width: "41%",
          sorter: (a: StorageRoom, b: StorageRoom) =>
            a.limitBytes - b.limitBytes,
          sortDirections: ["ascend", "descend"],
          showSorterTooltip: false,
          render: (_: unknown, room: StorageRoom) => {
            const draft = draftForRoom(room);
            if (editingRoomId !== room.id) {
              const limited = room.limitBytes > 0;
              const summary = limited
                ? limitSummary(room.limitBytes, draft)
                : "未超过全局存储上限时不自动清理";
              return (
                <div className="lr-storage-limit-display">
                  <span
                    title={summary}
                    className={`${limited ? undefined : "lr-settings-note"} ${room.limitBytes > 0 ? "lr-settings-error" : undefined}`}
                  >
                    {limitSummary(room.limitBytes, draft)}
                  </span>
                  <StorageActionButton
                    action="edit"
                    target={room.name || room.id}
                    disabled={loading}
                    onClick={() => onStartEdit(room)}
                  />
                </div>
              );
            }
            const label = room.name || room.id;
            return (
              <StorageLimitEditor
                draft={draft}
                onChange={(next) => onDraftChange(room.id, next)}
                onApply={() => onApply(room)}
                loading={loading}
                ariaLabel={`${label} 存储上限`}
                unitAriaLabel={`${label} 存储上限单位`}
              />
            );
          },
        },
      ]}
    />
  );
}
