import type { DanmakuStatus } from '../danmaku/types.js';
import type { ErrorObject } from './error.js';
import type { Quality } from './recording.js';
import type { Tag } from './tag.js';

export const PLATFORMS = ['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'douyu', 'huya'] as const;
export type Platform = typeof PLATFORMS[number];

export function isPlatform(value: unknown): value is Platform {
  return PLATFORMS.some(platform => platform === value);
}

export type MonitorState =
  | 'idle'
  | 'checking'
  | 'recording'
  | 'reconnecting'
  | 'completed'
  | 'failed'
  | 'disabled';

/** 最近一次检测的直播状态：live=开播、offline=未开播、restricted=受限，unknown=本次检测无法确认先前的受限状态。 */
export type LiveStatus = 'unknown' | 'live' | 'offline' | 'restricted';

/** 房间标题来源：adapter=平台接口识别、fallback=回退源、manual=手动改名、placeholder=安全占位。 */
export type TitleSource = 'adapter' | 'fallback' | 'manual' | 'placeholder';

export interface Room {
  /** 生效策略（值+来源）：后端唯一出口解析后随房间回传，执行侧同源。 */
  effective?: EffectiveRoomPolicy;
  enabledPlans?: { schedule: boolean; keyword: boolean };
  id: string;
  platform: Platform;
  url: string;
  /** Current broadcast page, including resolved links for legacy profile records. */
  liveRoomUrl?: string;
  displayName: string;
  /** 主播头像 CDN 地址（平台检测周期顺带写入，历史房间可能为 null；UI 需兑底）。 */
  liveCoverUrl?: string | null;
  avatarUrl: string | null;
  /** null inherits the current platform/global setting. */
  checkIntervalSec?: number | null;
  quality?: Quality | null;
  /** null uses the global recording directory. */
  recordingDirectory?: string | null;
  enabled: boolean;
  favorited: boolean;
  /** 是否单独设置自动录制：未设置(undefined/null)=继承全局 settings.autoRecord；false=该房间仅检测不自动录。 */
  autoRecord: boolean | null;
  /** 是否订阅开播提醒；桌面和邮件渠道由全局通知偏好决定。 */
  liveNotificationEnabled: boolean;
  /** 历史字段，仅兼容旧数据，不参与通知控制。 */
  liveEmailNotificationEnabled?: boolean;
  /** 总开关开启时才应用此偏好，false 表示该房间不保存弹幕。 */
  danmakuEnabled?: boolean | null;
  /** 最近一次检测的直播状态：live/offline/restricted，未检测过为 null。 */
  lastLiveStatus: LiveStatus | null;
  /** 本次服务启动后实际取得直播状态的时间（毫秒）。null 表示尚未确认。 */
  liveStatusObservedAt?: number | null;
  /** 当前已确认开播周期的本地起点；下播后清空。自动录制去重只在此周期内生效。 */
  liveStartedAt: string | null;
  /** 本开播周期内已被用户手动停止：自动录制在本场内跳过，下播（offline 清 liveStartedAt 同时清本标记）后下一场恢复。 */
  autoRecordStoppedSession?: string | null;
  /** 最近一次检测到的当前直播间标题；仅在开播时保留。 */
  currentStreamTitle: string | null;
  /**
   * 最近一次检测时该房间实际能录到的清晰度（平台按账号登录态/房间权限给出）。
   * 用于在录制前就告知用户「最高只能录到多少」——未登录 B站 时平台只给低清晰度，
   * 不提前说明的话用户会以为按设置录制，录完才发现画质不符。未开播时为空。
   */
  availableQualities: Quality[];
  monitorState: MonitorState;
  lastCheckedAt: string | null;
  lastError: ErrorObject | null;
  /** 当前录制中的会话信息（未录制为 null），供监控总览显示录制时长。 */
  activeRecording: ActiveRecordingInfo | null;
  /** V5 标签分组：房间关联的标签（由 RoomTag 关联表解析）。 */
  tags: Tag[];
  /** 全局自动上传开启时，仅 false 表示该房间不上传，旧版 null / true 均跟随全局。 */
  uploadEnabled: boolean | null;
  /** V5 标题识别元数据：识别来源与时间，供 UI 展示回退/手动状态。 */
  titleSource: TitleSource | null;
  titleUpdatedAt: string | null;
  titleFallbackUsed: boolean;
  /** 用户维护的全局展示顺序，数值越小越靠前。 */
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveRecordingInfo {
  scheduledStopAt?: string;
  recordingId: string;
  startedAt: string;
  /** 仅包含本次录制的采集状态，供错过启动事件的客户端恢复显示。 */
  danmakuStatus?: DanmakuStatus;
}

/** 生效值来源=最近显式覆盖层（谁定的），与数值是否巧合无关。 */
export type PolicySource = "room" | "tag" | "global";

export interface EffectiveValue<T> {
  value: T;
  source: PolicySource;
}

/** 继承项生效值（值+来源）：由后端唯一出口解析，执行侧与接口回传同一份规则。 */
export interface EffectiveRoomPolicy {
  checkIntervalSec: EffectiveValue<number>;
  quality: EffectiveValue<Quality>;
  autoRecord: EffectiveValue<boolean>;
  danmakuEnabled: EffectiveValue<boolean>;
}
