import type { Room, RoomUpdateInput } from "../../../types/room";

export type RoomPolicy = Pick<
  RoomUpdateInput,
  | "enabled"
  | "autoRecord"
  | "danmakuEnabled"
  | "liveNotificationEnabled"
  | "uploadEnabled"
  | "checkIntervalSec"
  | "quality"
>;
export function roomPolicy(room?: Partial<Room>): RoomPolicy {
  return {
    enabled: room?.enabled ?? true,
    autoRecord: room?.autoRecord ?? null,
    danmakuEnabled: room?.danmakuEnabled ?? null,
    liveNotificationEnabled: room?.liveNotificationEnabled ?? false,
    uploadEnabled: room?.uploadEnabled === false ? false : null,
    checkIntervalSec: room?.checkIntervalSec ?? null,
    quality: room?.quality ?? null,
  };
}

/** 默认策略=全部跟随全局，取自 roomPolicy() 无参形态，恢复默认与显隐判定共用此基准。 */
export const DEFAULT_ROOM_POLICY: RoomPolicy = roomPolicy();

/** 隐藏的偏好不参与保存或重置。开启写回继承值，兼容会将 true 视为强制上传的旧版。 */
export function roomPolicyPatch(policy: RoomPolicy, showUpload: boolean): RoomPolicy {
  const patch = { ...policy };
  if (!showUpload) delete patch.uploadEnabled;
  else if (patch.uploadEnabled === true) patch.uploadEnabled = null;
  return patch;
}

/** 任一可见策略项偏离默认即视为有覆盖；缺省字段按默认计。 */
export function isDefaultPolicy(policy: RoomPolicy, showUpload = true): boolean {
  const normalized = roomPolicy(policy);
  if (!showUpload) normalized.uploadEnabled = null;
  return (Object.keys(DEFAULT_ROOM_POLICY) as (keyof RoomPolicy)[]).every(
    (key) => normalized[key] === DEFAULT_ROOM_POLICY[key],
  );
}

/** Bounded writes with a stable target snapshot; a retry only receives failed IDs. */
export async function applyRoomBatch(
  ids: string[],
  patch: RoomPolicy,
  write: (id: string, patch: RoomPolicy) => Promise<void>,
) {
  const failed: string[] = [];
  let cursor = 0;
  let succeeded = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        try {
          await write(id, patch);
          succeeded += 1;
        } catch {
          failed.push(id);
        }
      }
    }),
  );
  return { succeeded, failed };
}
