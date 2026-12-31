import type { PlatformIntervals } from "../../../types/settings";
import { PLATFORM_LABEL } from "../../../constant/platformDisplayConstants";
import type { Patch } from "./saveQueue";
export type Domain =
  | "settings"
  | "pipeline"
  | "notifications"
  | "naming"
  | "qmsg"
  | "email"
  | "openlist"
  | "appearance";
export const SECTIONS = [
  ["appearance", "外观", "界面主题与快捷操作"],
  ["recording", "录制", "录制默认值与自动录制"],
  ["monitoring", "监测", "开播状态监测与检测频率"],
  ["shortcuts", "快捷键", "自定义直播预览操作"],
  ["files", "文件与存储", "保存位置与文件命名"],
  ["highlights", "精彩时刻", "直播回溯缓存"],
  ["pipeline", "录制后处理", "录制完成后的文件处理"],
  ["authorization", "平台授权", "平台登录与凭据管理"],
  ["notifications", "消息通知", "桌面、邮件与 QQ 消息提醒"],
  ["upload", "自动上传", "OpenList 连接与上传行为"],
  ["cache-management", "存储管理", "缓存清理与录像存储上限"],
  ["maintenance", "运行信息", "诊断、备份与危险操作"],
] as const;
export interface SettingDefinition {
  id: string;
  section: string;
  domain: Domain;
  path: string;
  label: string;
  description?: string;
  keywords?: string;
  advanced?: boolean;
  restorable?: boolean;
  secret?: boolean;
  min?: number;
  max?: number;
  nullable?: boolean;
  unit?: string;
  dependsOn?: string;
  dependsValue?: unknown;
}
const field = (options: SettingDefinition): SettingDefinition => ({
  restorable: true,
  ...options,
});
const MONITORING_INTERVAL_KEYS = [
  "default",
  "bilibili",
  "douyin",
  "xiaohongshu",
  "youtube",
  "douyu",
  "huya",
] as const satisfies readonly (keyof PlatformIntervals)[];
export const MONITORING_INTERVAL_COLUMNS = MONITORING_INTERVAL_KEYS.map(
  (key) => ({
    id: `interval-${key}`,
    key,
    heading: key === "default" ? "全局" : PLATFORM_LABEL[key],
  }),
);

export const DEFINITIONS: SettingDefinition[] = [
  field({
    id: "theme",
    section: "appearance",
    domain: "settings",
    path: "theme",
    label: "主题",
    keywords: "浅色、深色或跟随系统；选择后自动保存。",
  }),
  field({
    id: "global-search",
    section: "appearance",
    domain: "appearance",
    path: "showGlobalSearch",
    label: "状态栏显示全局搜索",
    keywords: "当前客户端偏好，仅影响这台设备的界面。",
  }),
  field({
    id: "statusbar-alerts",
    section: "appearance",
    domain: "appearance",
    path: "showStatusBarAlerts",
    label: "状态栏显示告警",
    keywords: "开启后显示状态栏告警按钮与告警列表；仅影响当前客户端。",
  }),
  field({
    id: "live-room-cover",
    section: "appearance",
    domain: "appearance",
    path: "showLiveRoomCover",
    label: "开播直播间展示封面",
    keywords:
      "在监控总览展示开播直播间封面；关闭后不获取封面图片，仅影响当前客户端。",
  }),
  field({
    id: "recorder-size",
    section: "appearance",
    domain: "settings",
    path: "floatingRecorderSize",
    label: "全局录制按钮大小",
    keywords: "调整桌面全局录制按钮的尺寸。",
    min: 20,
    max: 100,
    unit: "px",
  }),
  field({
    id: "quality",
    section: "recording",
    domain: "settings",
    path: "quality",
    label: "默认清晰度",
    description: "无法获取选择的清晰度时，自动改录能录到的最高清晰度",
    keywords:
      "无法获取所选清晰度时，自动使用当前可录制的最高清晰度；影响新录制。",
  }),
  field({
    id: "wall-recording-quality",
    section: "recording",
    domain: "settings",
    path: "wallRecordingQuality",
    label: "直播墙录制清晰度",
    keywords: "设置整张直播墙录像的分辨率，对下次录制生效。",
  }),
  field({
    id: "concurrency",
    section: "recording",
    domain: "settings",
    path: "maxConcurrentRecordings",
    label: "最大同时录制数量",
    description: "可同时录制的直播间数量",
    keywords: "限制可同时录制的直播间数量。",
    min: 1,
    max: 8,
    unit: "个",
  }),
  field({
    id: "auto-record",
    section: "recording",
    domain: "settings",
    path: "autoRecord",
    label: "检测到开播自动录制",
    keywords: "全局默认，房间单独设置优先；关闭后仍继续监测开播状态。",
  }),
  field({
    id: "danmaku",
    section: "recording",
    domain: "settings",
    path: "danmaku.enabled",
    label: "录制弹幕",
    keywords:
      "开启后可在直播间管理中单独设置弹幕保存。关闭后保留各房间的设置，修改从下次录制生效。",
  }),
  field({
    id: "prevent-sleep",
    section: "recording",
    domain: "settings",
    path: "preventSleepWhileRecording",
    label: "录制中防止系统休眠",
    keywords: "录制期间保持系统唤醒，减少休眠导致的中断。",
  }),
  field({
    id: "delayed-stop",
    section: "recording",
    domain: "settings",
    path: "delayedStopEnabled",
    label: "启用延迟停止录像",
    description:
      "启用延迟停止后可在“停止录像”按钮设定倒计时，倒计时结束后将自动停止录像",
    keywords: "定时停止 倒计时 立即停止",
  }),
  field({
    id: "confirm-complete",
    section: "recording",
    domain: "settings",
    path: "confirmAfterComplete",
    label: "录制完成后询问是否保留",
    keywords: "等待保留确认时，后处理和上传将暂缓执行。",
  }),
  ...MONITORING_INTERVAL_COLUMNS.map(({ id, key, heading }) =>
    field({
      id,
      section: "monitoring",
      domain: "settings",
      path: `checkIntervalSec.${key}`,
      label: `${key === "default" ? "全局默认" : heading}检测间隔`,
      keywords:
        "开播状态检查间隔，数值越小响应越快；自动录制关闭时仍生效。 检测频率 轮询",
      min: 1,
      max: 3600,
      unit: "秒",
    }),
  ),
  field({
    id: "recording-directory",
    section: "files",
    domain: "settings",
    path: "recordingDirectory",
    label: "保存目录",
    keywords: "校验并应用后用于新录制；已有文件不会移动。 存储 路径",
    restorable: false,
  }),
  field({
    id: "recording-platform-subfolder",
    section: "files",
    domain: "settings",
    path: "recordingPlatformSubfolder",
    label: "保存文件至对应平台文件夹下",
    keywords: "按直播平台建立子文件夹，影响新保存的文件。",
  }),
  field({
    id: "recording-room-subfolder",
    section: "files",
    domain: "settings",
    path: "recordingRoomSubfolder",
    label: "保存文件至对应直播间文件夹下",
    keywords: "按直播间建立子文件夹，影响新保存的文件。",
  }),
  field({
    id: "naming-rule",
    section: "files",
    domain: "naming",
    path: "namingRule",
    label: "录制文件命名规则",
    keywords: "修改只影响新录制，已有文件不会重命名。 模板 文件名",
  }),
  field({
    id: "highlight-enabled",
    section: "highlights",
    domain: "settings",
    path: "highlightEnabled",
    label: "开启精彩时刻",
    description: "录制当前时刻之前的片段，最高支持 600 秒。",
    keywords: "缓存当前时刻之前的直播片段；关闭后停止回溯缓存。",
  }),
  field({
    id: "highlight-buffer",
    section: "highlights",
    domain: "settings",
    path: "highlightBufferSeconds",
    label: "精彩时刻缓存上限",
    keywords: "关闭功能后保留此数值，重新开启时继续使用。",
    min: 5,
    max: 600,
    unit: "秒",
    dependsOn: "highlight-enabled",
  }),
  field({
    id: "pipeline-enabled",
    section: "pipeline",
    domain: "pipeline",
    path: "enabled",
    label: "启用录制后处理",
    keywords: "设置影响之后创建的处理任务，运行中的任务继续使用原配置。 管线",
  }),
  field({
    id: "encoding-mode",
    section: "pipeline",
    domain: "settings",
    path: "encodingMode",
    label: "编码方式",
    keywords:
      "用于后处理压缩与片段重编码；自动模式优先使用硬件，失败时回退软件。 硬编 软编 转码 压缩",
  }),
  field({
    id: "pipeline-verify",
    section: "pipeline",
    domain: "pipeline",
    path: "verify",
    label: "文件校验",
    keywords: "校验源文件，损坏时停止处理并保留源文件。",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-cover",
    section: "pipeline",
    domain: "pipeline",
    path: "exportCover",
    label: "导出封面",
    keywords: "导出图片用于录制历史展示。",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-segment",
    section: "pipeline",
    domain: "pipeline",
    path: "segmentSeconds",
    label: "切片",
    keywords: "按指定时长分割文件；0 表示不切片。",
    min: 0,
    max: 86400,
    unit: "秒",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-audio",
    section: "pipeline",
    domain: "pipeline",
    path: "exportAudio",
    label: "导出音频",
    keywords: "录制完成后导出 MP3 音频。",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-danmaku",
    section: "pipeline",
    domain: "pipeline",
    path: "exportDanmaku",
    label: "导出弹幕文件",
    keywords: "录制完成后自动导出弹幕文件，支持 XML、ASS、SRT。",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-danmaku-formats",
    section: "pipeline",
    domain: "pipeline",
    path: "danmakuFormats",
    label: "导出格式",
    keywords: "可同时勾选多个弹幕导出格式。",
    dependsOn: "pipeline-danmaku",
  }),
  field({
    id: "pipeline-format",
    section: "pipeline",
    domain: "pipeline",
    path: "outputFormat",
    label: "格式转换",
    keywords: "保留源格式，或无损转换为 MP4。",
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "pipeline-delete",
    section: "pipeline",
    domain: "pipeline",
    path: "deleteSourceAfterConvert",
    label: "转换成功后删除源文件",
    keywords: "仅在成功转换为 MP4 后删除录制源文件。",
    dependsOn: "pipeline-format",
    dependsValue: "mp4",
  }),
  field({
    id: "pipeline-crf",
    section: "pipeline",
    domain: "pipeline",
    path: "crf",
    label: "压缩",
    keywords: "CRF 数值越小质量越高，文件越大；关闭压缩时不重编码。",
    min: 0,
    max: 51,
    nullable: true,
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "archive-directory",
    section: "pipeline",
    domain: "pipeline",
    path: "archiveDirectory",
    label: "归档目录",
    keywords: "留空表示不归档；仅影响之后创建的处理任务。",
    restorable: false,
    dependsOn: "pipeline-enabled",
  }),
  field({
    id: "douyin-cookie",
    section: "authorization",
    domain: "settings",
    path: "douyinCookie",
    label: "抖音授权",
    keywords:
      "在授权窗口登录，或手动保存完整 Cookie；凭据已保存不等于授权有效。 Cookie 登录 账户",
    restorable: false,
    secret: true,
  }),
  field({
    id: "bilibili-cookie",
    section: "authorization",
    domain: "settings",
    path: "bilibiliCookie",
    label: "B站授权",
    keywords:
      "授权用于获取可用的高画质档位；凭据已保存不等于授权有效。 Cookie 登录 账户",
    restorable: false,
    secret: true,
  }),
  ...(["douyu", "huya"] as const).map((platform) =>
    field({
      id: `${platform}-cookie`,
      section: "authorization",
      domain: "settings",
      path: `${platform}Cookie`,
      label: `${PLATFORM_LABEL[platform]}授权`,
      keywords: "在授权窗口登录，或手动保存完整 Cookie。 Cookie 登录 账户",
      restorable: false,
      secret: true,
    }),
  ),
  field({
    id: "youtube-cookie",
    section: "authorization",
    domain: "settings",
    path: "youtubeCookie",
    label: "YouTube 授权",
    keywords: "点击登录并授权，在授权窗口完成 YouTube 登录。 登录 账户 YouTube",
    restorable: false,
    secret: true,
  }),
  field({
    id: "xiaohongshu-cookie",
    section: "authorization",
    domain: "settings",
    path: "xiaohongshuCookie",
    label: "小红书授权",
    keywords: "在授权窗口登录，或手动保存完整 Cookie。 Cookie 登录 账户",
    restorable: false,
    secret: true,
  }),
  field({
    id: "notification-dedupe",
    section: "notifications",
    domain: "notifications",
    path: "dedupeWindowMinutes",
    label: "重复提醒间隔",
    keywords: "同类重复事件在此时间窗口内合并提醒。",
    min: 1,
    max: 1440,
    unit: "分钟",
  }),
  field({
    id: "qmsg-enabled",
    section: "notifications",
    domain: "qmsg",
    path: "enabled",
    label: "启用 QQ 通知",
    keywords: "关闭后保留 Key 和通知事件偏好。 Qmsg QQ",
  }),
  field({
    id: "qmsg-key",
    section: "notifications",
    domain: "qmsg",
    path: "key",
    label: "Qmsg API Key",
    keywords: "保存后还需在 Qmsg 控制台添加机器人并完成绑定。 QQ Qmsg 凭据",
    secret: true,
    restorable: false,
  }),
  field({
    id: "email-enabled",
    section: "notifications",
    domain: "email",
    path: "enabled",
    label: "启用邮件通知",
    keywords: "邮件配置自动保存；关闭后保留通知事件偏好。",
  }),
  ...(
    [
      "host",
      "port",
      "secure",
      "username",
      "from",
      "recipients",
      "password",
    ] as const
  ).map((path, i) =>
    field({
      id: `email-${path}`,
      section: "notifications",
      domain: "email",
      path,
      label: [
        "邮件服务器",
        "邮件端口",
        "TLS 加密",
        "邮件用户名",
        "发件地址",
        "收件地址",
        "邮件密码",
      ][i]!,
      restorable: false,
      secret: path === "password",
      keywords:
        path === "password"
          ? "SMTP 邮箱"
          : "邮件连接参数自动保存，测试前等待保存完成。 SMTP 邮箱",
    }),
  ),
  field({
    id: "upload-enabled",
    section: "upload",
    domain: "openlist",
    path: "enabled",
    label: "启用自动上传",
    keywords: "开启前验证已保存的连接配置；保存成功与连接正常分别展示。",
  }),
  field({
    id: "upload-delete",
    section: "upload",
    domain: "openlist",
    path: "deleteSourceAfterUpload",
    label: "上传成功后删除本地文件",
    keywords: "仅在确认远端上传成功后删除本地源文件。",
    dependsOn: "upload-enabled",
  }),
  ...(["serverUrl", "username", "token", "directoryTemplate"] as const).map(
    (path, i) =>
      field({
        id: `upload-${path}`,
        section: "upload",
        domain: "openlist",
        path,
        label: [
          "服务器地址",
          "上传用户名",
          "令牌（WebDAV 密码）",
          "上传目录模板",
        ][i]!,
        restorable: false,
        secret: path === "token",
        keywords:
          path === "directoryTemplate"
            ? "支持 {platform}/{room}/{date} 等变量。 OpenList WebDAV 连接"
            : path === "token"
              ? "OpenList WebDAV 连接"
              : "连接参数自动保存；测试前等待保存完成。 OpenList WebDAV 连接",
      }),
  ),
];
export const NOTIFICATION_EVENTS = [
  ["liveStarted", "开播提醒"],
  ["recordingStarted", "录制开始"],
  ["recordingEnded", "录制结束"],
  ["recordingFailed", "录制失败"],
  ["diskSpaceLow", "磁盘空间不足"],
  ["uploadFailed", "上传失败"],
  ["pipelineCompleted", "后处理完成"],
  ["pipelineFailed", "后处理失败"],
] as const;
for (const [key, label] of NOTIFICATION_EVENTS)
  for (const channel of ["desktop", "email", "qq"])
    DEFINITIONS.push(
      field({
        id: `notify-${channel}-${key}`,
        section: "notifications",
        domain: "notifications",
        path: `${channel}.${key}`,
        label: `${label} · ${channel === "desktop" ? "桌面" : channel === "qq" ? "QQ" : "邮件"}`,
        keywords: "控制此事件的通知渠道。",
      }),
    );
export const BY_ID = Object.fromEntries(DEFINITIONS.map((d) => [d.id, d]));
export function getPath(data: Patch | undefined, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (value, key) =>
        value && typeof value === "object" ? (value as Patch)[key] : undefined,
      data,
    );
}
export function pathPatch(path: string, value: unknown): Patch {
  return path
    .split(".")
    .reverse()
    .reduce<unknown>((nested, key) => ({ [key]: nested }), value) as Patch;
}
export function validateValue(
  def: SettingDefinition,
  value: unknown,
): string | undefined {
  if (def.nullable && value === null) return undefined;
  if (
    def.id === "qmsg-key" &&
    value &&
    !/^[a-zA-Z0-9_-]{1,256}$/.test(String(value))
  )
    return "请输入有效的 Qmsg Key";
  if (def.id === "upload-serverUrl" && value) {
    try {
      const url = new URL(String(value));
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    } catch {
      return "请输入有效的 HTTP 或 HTTPS 服务器地址";
    }
  }

  if (
    def.id === "email-port" &&
    (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65535)
  )
    return "端口需为 1–65535 的整数";
  if (
    def.id === "email-from" &&
    value &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value))
  )
    return "发件邮箱地址无效";
  if (def.id === "email-recipients") {
    const recipients = Array.isArray(value)
      ? value
      : String(value ?? "")
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean);
    if (recipients.some((v) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v))))
      return "请填写有效的收件邮箱地址";
  }

  if (
    def.min !== undefined &&
    (!Number.isInteger(value) ||
      Number(value) < def.min ||
      Number(value) > def.max!)
  )
    return `请输入 ${def.min}–${def.max} 范围内的整数`;
  if (
    def.id === "naming-rule" &&
    (typeof value !== "string" || !value.trim() || value.length > 200)
  )
    return "命名规则需为 1–200 个字符";
  return undefined;
}
export function searchSettings(
  query: string,
  modifiedOnly: boolean,
  isModified: (id: string) => boolean,
) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return DEFINITIONS.filter(
    (def) =>
      (!modifiedOnly || isModified(def.id)) &&
      terms.every((term) =>
        `${def.label} ${def.description ?? ""} ${def.keywords ?? ""} ${SECTIONS.find((s) => s[0] === def.section)?.[1]}`
          .toLocaleLowerCase()
          .includes(term),
      ),
  );
}
