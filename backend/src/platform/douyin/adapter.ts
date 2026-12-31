import {
  familyBySemantics,
  unknownStatusFallback,
} from "../status-fallback.js";
import { DouyinEnterLog } from "./enter-log.js";
import { normalizeDouyinUrl, parseDouyinRoomId } from "./url.js";
import { recoverySources, pageStreamData } from "./backup.js";
import { AppError } from "../../types/error.js";
import { checkDouyinCookieStatus } from "../../security/douyin-authorization.js";
import type { NativeBrowserResponse } from "../native-browser.js";
import type { Quality } from "../../types/index.js";
import type {
  LiveStatusResult,
  PlatformAdapter,
  StreamUrlResult,
  RecordingSourceResult,
  PreviewSourceResult,
} from "../adapter.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** enter 请求车道：interactive = 用户主动取流（预览/录制），优先于 background = 后台检测。 */
type EnterLane = "interactive" | "background";
const PLATFORM_REQUEST_TIMEOUT_MS = 8_000;
const PLATFORM_REQUEST_ATTEMPTS = 2;
const DETECTION_TTL_MS = 120_000;
const MAX_DETECTIONS = 256;
const REFLOW_TIMEOUT_MS = 5_000;
const REFLOW_URL = "https://webcast.amemv.com/webcast/room/reflow/info/";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

/** 抖音 flv_pull_url 档位键 → 本地清晰度。 */
const RESOLUTION_QUALITY: Record<string, Quality> = {
  FULL_HD1: "original",
  HD1: "1080p",
  SD2: "720p",
  SD1: "540p",
  MD: "360p",
};

/** 本地清晰度 → 抖音档位键（按偏好顺序取第一个存在的）。 */
const QUALITY_RESOLUTIONS: Record<Quality, string[]> = {
  original: ["FULL_HD1", "HD1", "SD2", "SD1", "MD"],
  "1080p": ["HD1", "FULL_HD1", "SD2", "SD1", "MD"],
  "720p": ["SD2", "HD1", "SD1", "MD", "FULL_HD1"],
  "540p": ["SD1", "MD", "SD2", "HD1", "FULL_HD1"],
  "360p": ["MD", "SD1", "SD2", "HD1", "FULL_HD1"],
};

interface DouyinEnterData {
  user?: DouyinAnchor;
  data?: Array<{
    id?: string;
    id_str?: string;
    room_id?: string;
    status?: number;
    title?: string;
    cover?: DouyinImage;
    user?: DouyinAnchor;
    owner?: DouyinAnchor;
    stream_url?: {
      flv_pull_url?: Record<string, string>;
      hls_pull_url_map?: Record<string, string>;
      default_resolution?: string;
      live_core_sdk_data?: { pull_data?: { stream_data?: unknown } };
    };
  }>;
}

interface DouyinAnchor {
  nickname?: string;
  avatar_thumb?: DouyinImage;
  avatar_medium?: DouyinImage;
  avatar_large?: DouyinImage;
  avatar_larger?: DouyinImage;
}

function anchorAvatar(user?: DouyinAnchor): string | null {
  return preferredAvatarUrl(user?.avatar_larger, user?.avatar_large, user?.avatar_medium, user?.avatar_thumb);
}

interface DouyinImage {
  url_list?: unknown;
}

interface DouyinEnterResponse {
  status_code?: number;
  data?: DouyinEnterData;
  roomPageHtml?: string;
  pagePlaybackSources?: unknown[];
}

type DouyinRoom = NonNullable<DouyinEnterData["data"]>[number];

interface RecentDetection {
  authorizationRevision: number;
  observedAt: number;
  status?: LiveStatusResult;
}

interface ReflowRoomReference {
  roomId: string;
  secUserId: string;
}

function anchorFromAttribute(html: string) {
  let name = "";
  let avatar = "";
  const asHttpUrl = (raw: string) => /^https?:\/\//.test(raw) ? raw : "";
  // data-anchor-info 属性：HTML 实体编码的 JSON（{nickname, avatar, ...}）。
  const attr = html.match(/data-anchor-info="([^"]*)"/);
  if (attr) {
    try {
      const info = JSON.parse(decodeEntities(attr[1]!)) as {
        nickname?: unknown;
        avatar?: unknown;
        avatar_larger?: unknown;
        avatar_medium?: unknown;
      };
      const n =
        typeof info.nickname === "string" ? info.nickname.trim() : "";
      if (n) name = n;
      const a =
        [info.avatar_larger, info.avatar_medium, info.avatar]
          .find(
            (value): value is string =>
              typeof value === "string" && value.trim().length > 0,
          )
          ?.trim() ?? "";
      if (a) avatar = asHttpUrl(a);
    } catch {
      // 尝试其他来源
    }
  }
  return { name, avatar };
}

function roomFromPage(
  html: string,
  webRoomId: string,
): {
  anchor: DouyinAnchor | undefined;
  room: DouyinRoom | undefined;
  reflow: ReflowRoomReference | undefined;
} {
  // Parse the room state delivered with the HTML as data, without running scripts.
  const scripts = html.matchAll(
    /self\.__pace_f\.push\(\[\d+,("(?:[^"\\]|\\.)*")\]\)\s*;?\s*<\/script>/g,
  );
  let anchor: DouyinAnchor | undefined;
  let room: DouyinRoom | undefined;
  let reflow: ReflowRoomReference | undefined;
  for (const [, encoded] of scripts) {
    if (!encoded?.includes("roomStore")) continue;
    try {
      const payload = (JSON.parse(encoded) as string).replace(/^\w+:/, "");
      const records: unknown = JSON.parse(payload);
      if (!Array.isArray(records)) continue;
      for (const record of records) {
        const info = record?.state?.roomStore?.roomInfo;
        // Some pages identify the anchor but omit both the room object and the internal room ID.
        if (String(info?.web_rid) === webRoomId)
          anchor = info.anchor ?? info.room?.owner ?? info.room?.user;
        const secUserId = info?.anchor?.sec_uid;
        if (
          String(info?.web_rid) === webRoomId &&
          typeof secUserId === "string" &&
          /^[\w-]{8,256}$/.test(secUserId)
        ) {
          const internalRoomId = info.roomId;
          reflow = {
            roomId:
              typeof internalRoomId === "string" && /^\d+$/.test(internalRoomId)
                ? internalRoomId
                : webRoomId,
            secUserId,
          };
        }
        const candidate = info?.room;
        if (
          typeof candidate?.id_str !== "string" ||
          !/^\d+$/.test(candidate.id_str) ||
          ![2, 4].includes(candidate.status) ||
          typeof candidate.title !== "string"
        )
          continue;
        const flv = httpFlvUrls(candidate.stream_url?.flv_pull_url);
        if (candidate.status === 2 && Object.keys(flv).length === 0) continue;
        room = {
          id_str: candidate.id_str,
          status: candidate.status,
          title: candidate.title,
          user: candidate.owner ?? candidate.user,
          cover: candidate.cover,
          stream_url: { ...candidate.stream_url, flv_pull_url: flv },
        };
      }
    } catch {
      // Other page scripts may carry unrelated or incomplete payloads.
    }
  }
  return { room, reflow, anchor };
}

function httpFlvUrls(
  value: Record<string, unknown> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && /^https?:\/\//.test(entry[1]),
    ),
  );
}

function isUsableStreamUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const expire = url.searchParams.get("expire");
    // Douyin's signed URLs normally use Unix seconds. Leave other formats to the CDN.
    return !expire || !/^\d{10}$/.test(expire) || Number(expire) * 1000 > Date.now();
  } catch {
    return false;
  }
}

/** HTML 实体解码（主播昵称等字段）。 */
function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/** 主播昵称 TTL 缓存：昵称基本不变，避免每次检测都拉直播间页面。 */
const NICK_TTL_MS = 10 * 60_000;

/** enter 接口已携带多个头像档位；优先取高清地址，避免再请求直播间 HTML。 */
function preferredAvatarUrl(
  ...images: Array<DouyinImage | undefined>
): string | null {
  for (const image of images) {
    if (!Array.isArray(image?.url_list)) continue;
    const url = image.url_list.find(
      (item): item is string =>
        typeof item === "string" && /^https?:\/\//.test(item),
    );
    if (url) return url;
  }
  return null;
}

function classifyStatusError(
  json: DouyinEnterResponse,
  hasCookie: boolean,
): AppError {
  const message = JSON.stringify(json?.data ?? "");
  const code = json.status_code;
  if (code === 4001038) {
    return new AppError(
      "ROOM_CONTENT_UNAVAILABLE",
      "直播间当前不可查看，请稍后重试",
      { retryable: true },
    );
  }
  if (code === 10011) {
    const temporary =
      /服务繁忙|请稍后|busy|temporar|频繁|系统异常|try again/i.test(message);
    return new AppError(
      temporary ? "NETWORK_UNAVAILABLE" : "PLATFORM_CHANGED",
      temporary
        ? "抖音接口暂时不可用，请稍后重试"
        : "抖音接口请求参数异常，等待适配更新",
      { retryable: temporary },
    );
  }
  if (code === 4003034 || /可见范围|不在主播设置/.test(message)) {
    return new AppError(
      "ROOM_CONTENT_UNAVAILABLE",
      "主播设置了可见范围，当前账号无法查看该直播间",
      { retryable: true },
    );
  }
  if (code === 10001 || /service unavailable/i.test(message)) {
    return new AppError(
      "PLATFORM_SERVER_ERROR",
      "抖音接口暂时繁忙，请稍后重试",
      {
        retryable: true,
        details: {
          scope: "douyin-enter",
          code,
          hint: enterHint(json).slice(0, 160),
        },
      },
    );
  }
  const family = familyBySemantics({
    code,
    hint: message,
    scope: "douyin-enter",
  });
  if (family?.code === "PLATFORM_CHANGED" && family.retryable) {
    return new AppError("PLATFORM_SERVER_ERROR", family.message, {
      retryable: true,
      ...(family.details ? { details: family.details } : {}),
    });
  }
  if (family) return family;
  if (!hasCookie) {
    return new AppError(
      "PLATFORM_ACCESS_RESTRICTED",
      "平台访问受限，请检查抖音授权",
      { retryable: false },
    );
  }
  return unknownStatusFallback({
    code,
    hint: message.slice(0, 120),
    scope: "douyin-enter",
  });
}

function requiresLiveSiteVerification(data: DouyinEnterResponse): boolean {
  if (data.status_code === 8) return true;
  if (
    data.status_code === 0 ||
    data.status_code === 4003034 ||
    data.status_code === 4001038 ||
    isNotLiveResponse(data)
  )
    return false;
  const hint = enterHint(data);
  return (
    !/可见范围|不在主播设置/.test(hint) &&
    /登录|风控|安全验证|verify|RiskControl|captcha|授权.*(失效|过期|无效)/i.test(
      hint,
    )
  );
}

/** enter 响应里平台侧的提示文案（message/prompts），用于区分限流/结束等语义。 */
function enterHint(json: DouyinEnterResponse): string {
  const raw = json.data as unknown as
    { message?: unknown; prompts?: unknown } | undefined;
  if (typeof raw?.message === "string" && raw.message) return raw.message;
  return typeof raw?.prompts === "string" ? raw.prompts : "";
}

function isNotLiveResponse(json: DouyinEnterResponse): boolean {
  if ((json.data?.data?.length ?? 0) > 0) return false;
  if (json.status_code === 0) return true;
  return (
    json.status_code === 30003 ||
    /room has finished|直播已结束|已下播/i.test(enterHint(json))
  );
}

/**
 * 抖音刚切换到开播时，enter 接口会先给出 status=2，随后才异步填充
 * flv_pull_url。它不是 Cookie/风控信号；将其视为受限会造成一次误告警，
 * 而手动检测恰好在地址生成后又会“恢复”。
 */
function hasLiveEntryWithoutStreamUrl(json: DouyinEnterResponse): boolean {
  const entry = json.data?.data?.[0];
  const flv = entry?.stream_url?.flv_pull_url;
  return (
    json.status_code === 0 &&
    entry?.status === 2 &&
    (!flv || Object.keys(flv).length === 0)
  );
}

function enterShape(
  roomId: string,
  json: DouyinEnterResponse,
  outcome: string,
): string {
  const entries = json.data?.data;
  const entry = entries?.[0];
  const flv = entry?.stream_url?.flv_pull_url;
  const hint = enterHint(json);
  return `[douyin-enter] room=${roomId} status_code=${json.status_code ?? "absent"} entries=${entries ? entries.length : "missing"} entryStatus=${entry?.status ?? "-"} flvKeys=${flv ? Object.keys(flv).length : "none"} outcome=${outcome} hint=${hint.slice(0, 120)}`;
}

function isNetworkError(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    (err instanceof Error &&
      (err.name === "TimeoutError" ||
        err.name === "AbortError" ||
        "cause" in err))
  );
}

export class DouyinAdapter implements PlatformAdapter {
  readonly platform = "douyin" as const;
  private readonly enterLog = new DouyinEnterLog();
  private readonly detectedStreams = new WeakMap<
    Pick<LiveStatusResult, "streamSessionId" | "streamTitle">,
    { roomId: string; cookie: string; entry: DouyinRoom; pagePlaybackSources?: unknown[] }
  >();
  private readonly recentDetections = new Map<string, RecentDetection>();
  private nickCache = new Map<
    string,
    { name: string; avatar: string | null; at: number }
  >();
  /**
   * enter 请求串行化：并发撞到抖音边缘节点会集中得到 444，再被立即重试放大成
   * 所有房间同时报“接口暂时不可用”，所以同一时刻只发一个 enter 请求。
   *
   * 但不能只是普通 FIFO：用户主动的取流（打开预览 / 开始录制）会被“刷新全部房间”
   * 这类批量检测长时间排在后面——实测打开新预览会卡在“连接视频流”，直到整轮检测跑完。
   * 因此分两条车道，interactive 永远优先于 background，且同一时刻仍只跑一个请求。
   */
  private enterBusy = false;
  private readonly enterLanes: Record<EnterLane, Array<() => void>> = {
    interactive: [],
    background: [],
  };
  private browserPreferred?: { cookie: string; until: number };

  constructor(
    private fetcher: typeof fetch = fetch,
    private apiBase = "https://live.douyin.com/webcast/room/web/enter",
    private browserRoom?: (
      roomId: string,
      cookie: string,
      interactive: boolean,
    ) => Promise<NativeBrowserResponse>,
    private authorizationRevision = () => 0,
  ) {}

  /**
   * 主播解析：抖音 enter 接口结构变更后不再返回 user.nickname，
   * 改为从直播间页面（live.douyin.com/<roomId>）解析 data-anchor-info/SSR 中的主播昵称。
   * 必须携带会话 Cookie
   * data-anchor-info 也没有 nickname 字段，昵称解析必然失败（退化成用直播间标题充当昵称）。
   * 该页面与 enter 接口同属 live.douyin.com，使用同一份凭证不新增信任边界。
   * 同一次抓取顺带解析头像（avatar/avatar_thumb，仅收 http(s) 直链）——昵称/头像同源同缓存。
   * enter 接口有高清头像时由调用方直接使用；nicknameHint 存在时无需再拉页面。
   */
  async fetchAnchorProfile(
    roomId: string,
    cookie?: string,
    nicknameHint?: string,
    roomPageHtml?: string,
  ): Promise<{ name: string | null; avatar: string | null }> {
    const hint = nicknameHint?.trim() || "";
    const cached = this.nickCache.get(roomId);
    if (cached && Date.now() - cached.at < NICK_TTL_MS)
      return { name: cached.name, avatar: cached.avatar };
    if (hint) return { name: hint, avatar: null };
    try {
      let html = roomPageHtml;
      if (html === undefined) {
        const res = await this.fetcher(`https://live.douyin.com/${roomId}`, {
          signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
          headers: {
            "User-Agent": UA,
            Referer: "https://live.douyin.com/",
            ...(cookie ? { Cookie: cookie } : {}),
          },
        });
        if (!res.ok) return { name: null, avatar: null };
        html = await res.text();
      }
      const asHttpUrl = (raw: string): string =>
        /^https?:\/\//.test(raw) ? raw : "";
      const profileJson = html.replace(/\\"/g, '"').replace(/\\\//g, "/");
      const avatarUrlFromList = (field: string): string => {
        const match = profileJson.match(
          new RegExp(
            `"${field}"\\s*:\\s*\\{[\\s\\S]{0,2000}?"url_list"\\s*:\\s*\\[\\s*"([^"\\\\]+)"`,
          ),
        );
        return match ? asHttpUrl(match[1]!.trim()) : "";
      };
      let { name, avatar } = anchorFromAttribute(html);
      // SSR JSON："nickname":"X" 或 \"nickname\":\"X\"。
      if (!name) {
        const m = html.match(
          /(?:\\?"nickname\\?"\s*:\s*\\?"|"nickname\?"\s*:\s*")([^"\\]{1,80})/,
        );
        if (m) name = m[1]!.trim();
      }
      // SSR 中的 avatar_larger / avatar_large 是含 url_list 的对象，通常为 1080px。
      // 无论 data-anchor-info 是否已有普通头像，都用这个高清 URL 覆盖它。
      const highResAvatar =
        avatarUrlFromList("avatar_larger") || avatarUrlFromList("avatar_large");
      if (highResAvatar) avatar = highResAvatar;
      if (!avatar) {
        const mediumAvatar = avatarUrlFromList("avatar_medium");
        const medium = html.match(
          /(?:\\?"avatar_medium\\?"\s*:\s*\\?"|"avatar_medium"\s*:\s*")([^"\\]{1,400})/,
        );
        const fallback = html.match(
          /(?:\\?"avatar(?:_thumb)?\\?"\s*:\s*\\?"|"avatar(?:_thumb)?"\s*:\s*")([^"\\]{1,400})/,
        );
        const m = medium ?? fallback;
        avatar = mediumAvatar || (m ? asHttpUrl(m[1]!.trim()) : "");
      }
      if (!name) return { name: null, avatar: avatar || null };
      this.nickCache.set(roomId, {
        name,
        avatar: avatar || null,
        at: Date.now(),
      });
      return { name, avatar: avatar || null };
    } catch {
      return { name: null, avatar: null };
    }
  }

  normalizeUrl(raw: string): string {
    return normalizeDouyinUrl(raw);
  }

  validateUrl(raw: string): boolean {
    return this.parseRoomId(raw) !== null;
  }

  parseRoomId(roomUrl: string): string | null {
    return parseDouyinRoomId(roomUrl);
  }

  private async runEnterRequest<T>(
    lane: EnterLane,
    request: () => Promise<T>,
  ): Promise<T> {
    if (this.enterBusy) {
      // 被唤醒即代表已接管占用（release 直接移交，不在交接间隙放开占用，避免被新请求插队）。
      await new Promise<void>((resolve) => this.enterLanes[lane].push(resolve));
    } else {
      this.enterBusy = true;
    }
    try {
      return await request();
    } finally {
      const next =
        this.enterLanes.interactive.shift() ??
        this.enterLanes.background.shift();
      if (next) next();
      else this.enterBusy = false;
    }
  }

  private async fetchRoomInfo(
    roomId: string,
    cookie?: string,
    lane: EnterLane = "background",
  ): Promise<DouyinEnterResponse> {
    const params = new URLSearchParams({
      aid: "6383",
      app_name: "douyin_web",
      live_id: "1",
      device_platform: "web",
      enter_from: "web_live",
      // 抖音接口已切换为 web_rid（room_id_str 会返回 status_code=10011 Request params error）
      web_rid: roomId,
      enter_from_merge: "web_live",
      is_need_double_stream: "false",
    });
    const res = await this.runEnterRequest(lane, () =>
      this.fetcher(`${this.apiBase}/?${params}`, {
        signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
        headers: {
          "User-Agent": UA,
          Referer: `https://live.douyin.com/${roomId}`,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      }),
    );
    if (!res.ok) {
      // 429/5xx 是抖音侧的暂时限流/抖动，并不表示 enter 响应结构已变。
      // 过去这里抛普通 Error，调用方会误报“平台接口有变动”；用户稍后手动
      // 检测成功正是这一误判的典型表现。
      if (
        res.status === 408 ||
        res.status === 425 ||
        res.status === 429 ||
        res.status >= 500
      ) {
        throw new AppError(
          "NETWORK_UNAVAILABLE",
          "平台暂时不可用，请稍后重试",
          { retryable: true, details: { httpStatus: res.status } },
        );
      }
      // 444 是抖音边缘节点直接掐断连接、不返回任何内容的非标准状态码。
      // 它也会在登录仍有效时偶发出现，不能据此使全部房间进入“授权失效”熔断。
      if (res.status === 444) {
        throw new AppError(
          "NETWORK_UNAVAILABLE",
          "抖音接口暂时不可用，请稍后重试",
          { retryable: true, details: { httpStatus: res.status } },
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new AppError(
          "NETWORK_UNAVAILABLE",
          "抖音直播站点暂未接受当前请求，请稍后重试",
          {
            retryable: true,
            details: {
              reason: "douyin-live-session-unconfirmed",
              httpStatus: res.status,
            },
          },
        );
      }
      throw new AppError(
        "NETWORK_UNAVAILABLE",
        "平台暂时无法访问，请稍后重试",
        {
          retryable: true,
          details: { httpStatus: res.status },
        },
      );
    }
    const text = await res.text();
    const direct = this.parseEnterResponse(text);
    if (direct) return direct;

    throw new AppError(
      "NETWORK_UNAVAILABLE",
      "暂时无法获取抖音直播信息，请重试",
      {
        retryable: true,
        details: {
          reason: "douyin-enter-no-data",
          httpStatus: res.status,
          body: text.trim() ? "invalid" : "empty",
        },
      },
    );
  }

  private parseEnterResponse(text: string): DouyinEnterResponse | undefined {
    try {
      const body = JSON.parse(text) as DouyinEnterResponse | null;
      return typeof body?.status_code === "number" ? body : undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchRoomPage(
    roomId: string,
    cookie: string,
    lane: EnterLane,
    requireStream: boolean,
  ): Promise<DouyinEnterResponse | undefined> {
    try {
      const html = await this.runEnterRequest(lane, async () => {
        const response = await this.fetcher(
          `https://live.douyin.com/${roomId}`,
          {
            redirect: "error",
            signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
            headers: { "User-Agent": UA, Accept: "text/html", Cookie: cookie },
          },
        );
        if (
          !response.ok ||
          !response.headers.get("content-type")?.includes("text/html")
        )
          return;
        return response.text();
      });
      if (!html) return;
      const { room, reflow } = roomFromPage(html, roomId);
      if (room) return this.pageResponse(room, html);
      if (reflow)
        return await this.fetchReflowRoom(roomId, reflow, lane, requireStream);
    } catch {
      return;
    }
  }

  private pageResponse(room: DouyinRoom, html?: string): DouyinEnterResponse {
    return {
      status_code: 0,
      data: room.status === 2 ? { data: [room] } : { data: [], ...(room.user ? { user: room.user } : {}) },
      ...(html !== undefined ? { roomPageHtml: html } : {}),
    };
  }

  private async fetchReflowRoom(
    webRoomId: string,
    ref: ReflowRoomReference,
    lane: EnterLane,
    requireStream: boolean,
  ): Promise<DouyinEnterResponse | undefined> {
    const params = new URLSearchParams({
      type_id: "0",
      live_id: "1",
      room_id: ref.roomId,
      sec_user_id: ref.secUserId,
      app_id: "1128",
      is_need_double_stream: "true",
    });
    const result = await this.runEnterRequest(lane, async () => {
      const response = await this.fetcher(`${REFLOW_URL}?${params}`, {
        redirect: "error",
        signal: AbortSignal.timeout(REFLOW_TIMEOUT_MS),
        // The public share endpoint does not need the account's live.douyin.com Cookie.
        headers: {
          "User-Agent": MOBILE_UA,
          Referer: `https://live.douyin.com/${webRoomId}`,
        },
      });
      if (!response.ok) return;
      return (await response.json()) as {
        status_code?: number;
        data?: {
          room?: DouyinRoom & {
            owner?: DouyinRoom["user"] & { web_rid?: string; sec_uid?: string };
          };
        };
      };
    });
    const room = result?.data?.room;
    if (
      result?.status_code !== 0 ||
      !room ||
      typeof room.id_str !== "string" ||
      !/^\d+$/.test(room.id_str) ||
      (room.status !== 2 && room.status !== 4) ||
      String(room.owner?.web_rid) !== webRoomId ||
      room.owner?.sec_uid !== ref.secUserId
    )
      return;
    const flv = httpFlvUrls(room.stream_url?.flv_pull_url);
    if (room.status === 2 && requireStream && Object.keys(flv).length === 0)
      return;
    return this.pageResponse({
      ...room,
      user: room.owner,
      stream_url: { ...room.stream_url, flv_pull_url: flv },
    });
  }

  private async fetchBrowserRoom(
    roomId: string,
    cookie: string,
    lane: EnterLane,
    requireStream: boolean,
  ): Promise<DouyinEnterResponse | undefined> {
    try {
      const response = await this.browserRoom?.(
        roomId,
        cookie,
        lane === "interactive",
      );
      if (response?.status !== 200) return;
      const json = this.parseEnterResponse(response.text);
      const page = json ? undefined : roomFromPage(response.text, roomId).room;
      const data = json ?? (page && this.pageResponse(page, response.text));
      if (
        !data ||
        requiresLiveSiteVerification(data) ||
        (requireStream && hasLiveEntryWithoutStreamUrl(data))
      )
        return;
      return data;
    } catch {
      /* preserve the verified HTTP error when the desktop is unavailable */
    }
  }

  private async fetchRoomInfoWithRetry(
    roomId: string,
    cookie?: string,
    lane: EnterLane = "background",
    requireStream = true,
  ): Promise<DouyinEnterResponse> {
    const preferBrowser =
      cookie &&
      this.browserPreferred?.cookie === cookie &&
      this.browserPreferred.until > Date.now();
    if (preferBrowser) {
      const browser = await this.fetchBrowserRoom(
        roomId,
        cookie,
        lane,
        requireStream,
      );
      if (browser) return browser;
    }
    let failure: AppError;
    try {
      const data = await this.fetchRoomInfoHttp(
        roomId,
        cookie,
        lane,
        requireStream,
      );
      if (!cookie || !requiresLiveSiteVerification(data)) return data;
      failure = new AppError(
        "NETWORK_UNAVAILABLE",
        "抖音直播站点暂未接受当前请求，请稍后重试",
        {
          retryable: true,
          details: { reason: "douyin-live-session-unconfirmed" },
        },
      );
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failure = error;
    }
    const reason = failure.details?.reason;
    const unsureAboutSession = reason === "douyin-live-session-unconfirmed";
    if (
      cookie &&
      (unsureAboutSession ||
        reason === "douyin-enter-no-data" ||
        reason === "douyin-live-without-stream")
    ) {
      const browser = preferBrowser
        ? undefined
        : await this.fetchBrowserRoom(roomId, cookie, lane, requireStream);
      if (browser) {
        if (browser.status_code === 0)
          this.browserPreferred = { cookie, until: Date.now() + 60_000 };
        this.enterLog.recovered(roomId);
        return browser;
      }
      // The live site's HTTP status alone cannot invalidate an account globally.
      if (
        unsureAboutSession &&
        (await checkDouyinCookieStatus(cookie, this.fetcher)) === "invalid"
      ) {
        throw new AppError(
          "DOUYIN_COOKIE_EXPIRED",
          "抖音授权已失效，请到设置页重新授权",
          { retryable: false },
        );
      }
    }
    throw failure;
  }

  /**
   * 抖音 CDN/API 会偶发限流或短暂 5xx。单次即时重试可消除这类瞬态失败，
   * 但不会掩盖鉴权失败或真正的响应结构变更。
   */
  private async fetchRoomInfoHttp(
    roomId: string,
    cookie?: string,
    lane: EnterLane = "background",
    requireStream = true,
  ): Promise<DouyinEnterResponse> {
    let lastError: unknown;
    let triedRoomPage = false;
    for (let attempt = 0; attempt < PLATFORM_REQUEST_ATTEMPTS; attempt += 1) {
      try {
        const data = await this.fetchRoomInfo(roomId, cookie, lane);
        // 开播状态先于 CDN 拉流地址发布是正常的短暂中间态。立即复查一次，
        // 避免把它误判为授权失效；若仍未就绪，交给下一轮常规检测继续重试。
        if (!requireStream || !hasLiveEntryWithoutStreamUrl(data)) {
          if (
            isNotLiveResponse(data) ||
            (data.status_code === 0 &&
              typeof data.data?.data?.[0]?.status === "number")
          ) {
            this.enterLog.recovered(roomId);
          }
          return data;
        }
        lastError = new AppError(
          "NETWORK_UNAVAILABLE",
          "直播刚开播，正在等待平台生成流地址，请稍后重试",
          {
            retryable: true,
            details: { reason: "douyin-live-without-stream" },
          },
        );
        if (attempt + 1 === PLATFORM_REQUEST_ATTEMPTS) {
          this.enterLog.warn(
            roomId,
            enterShape(roomId, data, "LIVE_WITHOUT_STREAM_URL"),
          );
          throw lastError;
        }
      } catch (err) {
        lastError = err;
        if (
          err instanceof AppError &&
          err.details?.reason === "douyin-live-session-unconfirmed"
        )
          throw err;
        if (
          err instanceof AppError &&
          err.details?.reason === "douyin-enter-no-data"
        ) {
          const lastAttempt = attempt + 1 === PLATFORM_REQUEST_ATTEMPTS;
          // The same HTTP fallback applies to every account. Explicit auth and
          // access errors from room-enter keep their existing handling.
          if (
            cookie &&
            !triedRoomPage &&
            (err.details.body === "empty" || lastAttempt)
          ) {
            triedRoomPage = true;
            const page = await this.fetchRoomPage(
              roomId,
              cookie,
              lane,
              requireStream,
            );
            if (page) {
              this.enterLog.recovered(roomId);
              return page;
            }
          }
          if (lastAttempt) {
            this.enterLog.warn(
              roomId,
              `[douyin-enter] room=${roomId} httpStatus=${err.details.httpStatus} body=${err.details.body} outcome=NETWORK_UNAVAILABLE`,
            );
          }
        }
        const retryable =
          (err instanceof AppError && err.retryable) || isNetworkError(err);
        if (!retryable || attempt + 1 === PLATFORM_REQUEST_ATTEMPTS) throw err;
      }
    }
    throw lastError;
  }

  // 未开播页面还可能包含推荐主播，只读取当前房间的资料。失败也限频，避免每轮检测都拉页面。
  private readonly offlineProfiles = new Map<string, {
    at: number; name: string | undefined; avatar: string | undefined;
  }>();

  private async offlineProfile(roomId: string, cookie: string, html?: string) {
    const cached = this.offlineProfiles.get(roomId);
    if (html === undefined && cached && Date.now() - cached.at < NICK_TTL_MS) return cached;
    let name: string | undefined;
    let avatar: string | undefined;
    try {
      if (html === undefined) {
        const response = await this.fetcher(`https://live.douyin.com/${roomId}`, {
          redirect: "error",
          signal: AbortSignal.timeout(3000),
          headers: { "User-Agent": UA, Referer: "https://live.douyin.com/", Cookie: cookie },
        });
        if (response.ok) html = await response.text();
      }
      if (html) {
        const { anchor } = roomFromPage(html, roomId);
        const attr = anchorFromAttribute(html);
        name = anchor?.nickname?.trim() || attr.name || undefined;
        avatar = anchorAvatar(anchor) || attr.avatar || undefined;
      }
    } catch {
      // 资料补查失败不改变已确认的未开播状态。
    }
    const profile = { at: Date.now(), name, avatar };
    this.offlineProfiles.delete(roomId);
    const oldest = this.offlineProfiles.keys().next().value;
    if (oldest !== undefined && this.offlineProfiles.size >= MAX_DETECTIONS)
      this.offlineProfiles.delete(oldest);
    this.offlineProfiles.set(roomId, profile);
    return profile;
  }

  checkLiveStatusForStartup(roomUrl: string, cookie?: string): Promise<LiveStatusResult> {
    return this.checkLiveStatus(roomUrl, cookie, "interactive");
  }

  async checkLiveStatus(
    roomUrl: string,
    cookie?: string,
    lane: EnterLane = "background",
  ): Promise<LiveStatusResult> {
    const roomId = this.parseRoomId(roomUrl);
    if (!roomId) {
      return {
        status: "error",
        error: new AppError(
          "ROOM_LINK_INVALID",
          "无效的直播间链接",
          {},
        ).toObject(),
      };
    }
    this.recentDetections.delete(roomId);
    // 抖音未登录（本地没有 Cookie）时必须登录授权才能检测/观看/录制：不做任何匿名请求。
    // 匿名 enter 请求的结果不可靠——有时返回看似正常的数据（房间被判成离线，卡片上看不到
    // 任何报错，用户不知道要登录），有时长时间不返回，把房间一直留在「检测中」。直接按访问
    // 受限落库，保证未授权时卡片立刻提示去设置登录授权。
    if (!cookie) {
      return {
        status: "restricted",
        error: new AppError(
          "PLATFORM_ACCESS_RESTRICTED",
          "平台访问受限，请检查抖音授权",
          { retryable: false },
        ).toObject(),
      };
    }
    const detection: RecentDetection = {
      authorizationRevision: this.authorizationRevision(),
      observedAt: performance.now(),
    };
    const oldest = this.recentDetections.keys().next().value;
    if (oldest !== undefined && this.recentDetections.size >= MAX_DETECTIONS)
      this.recentDetections.delete(oldest);
    this.recentDetections.set(roomId, detection);
    let data: DouyinEnterResponse;
    try {
      data = await this.fetchRoomInfoWithRetry(roomId, cookie, lane);
      detection.observedAt = performance.now();
    } catch (err) {
      if (err instanceof AppError) {
        if (
          err.code === "PLATFORM_ACCESS_RESTRICTED" ||
          err.code === "DOUYIN_COOKIE_EXPIRED"
        ) {
          return { status: "restricted", error: err.toObject() };
        }
        return { status: "error", error: err.toObject() };
      }
      return {
        status: "error",
        error: (isNetworkError(err)
          ? new AppError("NETWORK_UNAVAILABLE", "平台请求失败", {
              retryable: true,
            })
          : new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {})
        ).toObject(),
      };
    }
    const arr = data.data?.data;
    const offlineEntry = data.status_code === 0 && arr?.[0]?.status === 4 ? arr[0] : undefined;
    if (isNotLiveResponse(data) || offlineEntry) {
      const user = offlineEntry?.user;
      const owner = offlineEntry?.owner;
      const avatar = anchorAvatar(user) || anchorAvatar(owner) || anchorAvatar(data.data?.user);
      const page = avatar || lane === "interactive" ? undefined
        : await this.offlineProfile(roomId, cookie, data.roomPageHtml);
      const avatarUrl = avatar || page?.avatar;
      const displayName = user?.nickname?.trim() || owner?.nickname?.trim() ||
        data.data?.user?.nickname?.trim() || page?.name;
      return {
        status: "offline",
        ...(offlineEntry?.title ? { streamTitle: offlineEntry.title } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(displayName ? { displayName, titleSource: "adapter", titleFallbackUsed: false }
          : offlineEntry ? await this.titleFallback(roomId, cookie) : {}),
      };
    }
    if (data.status_code !== 0 || !arr || arr.length === 0) {
      const appErr = classifyStatusError(data, Boolean(cookie));
      this.enterLog.warn(roomId, enterShape(roomId, data, appErr.code));
      return {
        status:
          appErr.code === "PLATFORM_ACCESS_RESTRICTED" ||
          appErr.code === "DOUYIN_COOKIE_EXPIRED"
            ? "restricted"
            : "error",
        error: appErr.toObject(),
      };
    }
    const entry = arr[0];
    if (!entry) {
      return {
        status: "error",
        error: new AppError(
          "PLATFORM_CHANGED",
          "平台接口有变动，请稍后重试",
          {},
        ).toObject(),
      };
    }
    if (entry.status !== 2) {
      return {
        status: "error",
        error: new AppError("NETWORK_UNAVAILABLE", "抖音暂未返回直播状态", {
          retryable: true,
        }).toObject(),
      };
    }
    const liveCoverUrl = preferredAvatarUrl(entry.cover);
    const entryAvatar = anchorAvatar(entry.user);
    const profile = entryAvatar
      ? {
          name: entry.user?.nickname?.trim() || null,
          avatar: entryAvatar,
        }
      : await this.fetchAnchorProfile(
          roomId,
          cookie,
          entry.user?.nickname?.trim() || undefined,
          data.roomPageHtml,
        );
    const nickname = profile.name || "";
    const streamTitle = entry.title;
    const base = nickname
      ? {
          displayName: nickname,
          ...(streamTitle ? { streamTitle } : {}),
          ...(profile.avatar ? { avatarUrl: profile.avatar } : {}),
          titleSource: "adapter" as const,
          titleFallbackUsed: false,
        }
      : {
          ...(streamTitle ? { streamTitle } : {}),
          ...(profile.avatar ? { avatarUrl: profile.avatar } : {}),
          ...(await this.titleFallback(roomId, cookie)),
        };
    const flv = entry.stream_url?.flv_pull_url;
    if (!flv || Object.keys(flv).length === 0) {
      return {
        status: "restricted",
        ...base,
        error: new AppError(
          "PLATFORM_ACCESS_RESTRICTED",
          "平台访问受限，请检查抖音授权",
          { retryable: false },
        ).toObject(),
      };
    }
    const result: LiveStatusResult = {
      status: "live",
      ...(liveCoverUrl ? { liveCoverUrl } : {}),
      ...base,
      streamSessionId: entry.id_str ?? entry.id ?? roomId,
      availableQualities: Object.keys(flv)
        .map((k) => RESOLUTION_QUALITY[k])
        .filter((q): q is Quality => Boolean(q)),
    };
    this.detectedStreams.set(result, {
      roomId,
      cookie,
      ...(data.roomPageHtml ? { pagePlaybackSources: pageStreamData(data.roomPageHtml) } : {}),
      entry: {
        ...(entry.id_str !== undefined ? { id_str: entry.id_str } : {}),
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        stream_url: { ...entry.stream_url, flv_pull_url: flv },
      },
    });
    // Reuse only a known broadcast and the most recent check for this room.
    if ((entry.id_str ?? entry.id) &&
        this.recentDetections.get(roomId) === detection &&
        detection.authorizationRevision === this.authorizationRevision())
      detection.status = result;
    return result;
  }

  private async titleFallback(
    roomId: string,
    _cookie?: string,
  ): Promise<{
    displayName: string;
    titleSource: "fallback" | "placeholder";
    titleFallbackUsed: boolean;
  }> {
    // 回退源：以房间 id 安全占位（不含 Cookie/响应体，避免泄露）。
    return {
      displayName: `douyin_${roomId}`,
      titleSource: "placeholder",
      titleFallbackUsed: true,
    };
  }

  async getStreamUrl(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
  ): Promise<StreamUrlResult> {
    const roomId = this.parseRoomId(roomUrl);
    if (!roomId)
      throw new AppError("ROOM_LINK_INVALID", "无效的直播间链接", {});
    if (!cookie)
      throw new AppError(
        "PLATFORM_ACCESS_RESTRICTED",
        "平台访问受限，请检查抖音授权",
        { retryable: false },
      );
    let data: DouyinEnterResponse;
    try {
      data = await this.fetchRoomInfoWithRetry(roomId, cookie, "interactive");
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isNetworkError(err))
        throw new AppError("NETWORK_UNAVAILABLE", "平台请求失败", {
          retryable: true,
        });
      throw new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {});
    }
    return this.streamFromRoomInfo(data, roomId, quality, cookie);
  }

  getStreamUrlFromStatus(
    roomUrl: string,
    quality: Quality,
    cookie: string | undefined,
    status: Pick<LiveStatusResult, "streamSessionId" | "streamTitle">,
  ): StreamUrlResult | undefined {
    const detected = this.detectedStreams.get(status);
    if (
      !detected ||
      detected.cookie !== cookie ||
      detected.roomId !== this.parseRoomId(roomUrl)
    )
      return;
    const stream = this.streamFromRoomInfo(
      {
        status_code: 0, data: { data: [detected.entry] },
        ...(detected.pagePlaybackSources ? { pagePlaybackSources: detected.pagePlaybackSources } : {}),
      },
      detected.roomId,
      quality,
      cookie,
    );
    return isUsableStreamUrl(stream.url) ? stream : undefined;
  }

  // One observation, one consumer. A failed connection must never reuse it.
  takeRecentDetection(roomUrl: string): LiveStatusResult | undefined {
    const id = this.parseRoomId(roomUrl);
    if (!id) return;
    const entry = this.recentDetections.get(id);
    if (!entry?.status) return;
    this.recentDetections.delete(id);
    if (entry.authorizationRevision === this.authorizationRevision() &&
        performance.now() - entry.observedAt < DETECTION_TTL_MS) return entry.status;
  }

  async resolvePreviewSource(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
    context?: { fresh?: boolean },
  ): Promise<PreviewSourceResult> {
    const status = this.takeRecentDetection(roomUrl);
    if (status && !context?.fresh) {
      const stream = this.getStreamUrlFromStatus(roomUrl, quality, cookie, status);
      if (stream) return { status: "live", stream, reusedDetection: true };
    }
    return this.resolveRecordingSource(roomUrl, quality, cookie);
  }

  async getDanmakuRoomId(roomUrl: string, cookie: string): Promise<string> {
    const webRid = this.parseRoomId(roomUrl);
    if (!webRid)
      throw new AppError("ROOM_LINK_INVALID", "无效的直播间链接", {});
    const data = await this.fetchRoomInfoWithRetry(
      webRid,
      cookie,
      "interactive",
      false,
    );
    if (data.status_code !== 0) throw classifyStatusError(data, true);
    const entry = data.data?.data?.[0];
    const roomId = entry?.id_str ?? entry?.id ?? entry?.room_id;
    if (
      (entry?.status !== undefined && entry.status !== 2) ||
      typeof roomId !== "string" ||
      !/^\d+$/.test(roomId)
    ) {
      throw new AppError("ROOM_CONTENT_UNAVAILABLE", "暂时无法获取抖音弹幕", {
        retryable: true,
      });
    }
    return roomId;
  }

  async resolveRecordingSource(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
  ): Promise<RecordingSourceResult> {
    const roomId = this.parseRoomId(roomUrl);
    if (!roomId)
      return {
        status: "error",
        error: new AppError(
          "ROOM_LINK_INVALID",
          "无效的直播间链接",
          {},
        ).toObject(),
      };
    if (!cookie)
      return {
        status: "restricted",
        error: new AppError(
          "PLATFORM_ACCESS_RESTRICTED",
          "平台访问受限，请检查抖音授权",
          { retryable: false },
        ).toObject(),
      };
    try {
      const data = await this.fetchRoomInfoWithRetry(
        roomId,
        cookie,
        "interactive",
      );
      if (
        isNotLiveResponse(data) ||
        (data.status_code === 0 && data.data?.data?.[0]?.status === 4)
      )
        return { status: "offline" };
      return {
        status: "live",
        stream: this.streamFromRoomInfo(data, roomId, quality, cookie),
      };
    } catch (error) {
      const cause =
        error instanceof AppError
          ? error
          : new AppError("NETWORK_UNAVAILABLE", "平台请求失败", {
              retryable: true,
            });
      return {
        status:
          cause.code === "PLATFORM_ACCESS_RESTRICTED" ||
          cause.code === "DOUYIN_COOKIE_EXPIRED"
            ? "restricted"
            : "error",
        error: cause.toObject(),
      };
    }
  }

  private streamFromRoomInfo(
    data: DouyinEnterResponse,
    roomId: string,
    quality: Quality,
    cookie?: string,
  ): StreamUrlResult {
    const arr = data.data?.data;
    if (data.status_code !== 0 || !arr || arr.length === 0) {
      // 同 checkLiveStatus：没有房间条目只说明"当前不在播"，不是接口变更。
      if (isNotLiveResponse(data))
        throw new AppError(
          "RECORDING_NOT_AVAILABLE",
          "直播间当前未开播，无法获取直播流",
          { retryable: false },
        );
      const appErr = classifyStatusError(data, Boolean(cookie));
      this.enterLog.warn(roomId, enterShape(roomId, data, appErr.code));
      throw appErr;
    }
    const entry = arr[0];
    if (!entry) {
      throw new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {});
    }
    const flv = entry.stream_url?.flv_pull_url;
    if (!flv || Object.keys(flv).length === 0) {
      throw new AppError(
        "PLATFORM_ACCESS_RESTRICTED",
        "无法获取直播流，请检查抖音授权或房间访问限制",
        { retryable: false },
      );
    }
    const picked = pickResolution(flv, quality);
    const broadcastId = entry.id_str ?? entry.id;
    const recovery = broadcastId ? recoverySources(picked.url, [
      entry.stream_url?.live_core_sdk_data?.pull_data?.stream_data,
      ...(data.pagePlaybackSources ?? (data.roomPageHtml ? pageStreamData(data.roomPageHtml) : [])),
    ], entry.stream_url?.hls_pull_url_map?.[picked.key]) : {};
    return {
      url: picked.url,
      format: "flv",
      actualQuality: picked.quality,
      ...recovery,
      ...(entry.id_str || entry.id
        ? { streamSessionId: entry.id_str ?? entry.id }
        : {}),
      headers: {
        "User-Agent": UA,
        Referer: `https://live.douyin.com/${roomId}`,
        Origin: "https://live.douyin.com",
      },
    };
  }
}

function pickResolution(
  flv: Record<string, string>,
  quality: Quality,
): { key: string; url: string; quality: Quality } {
  const ordered = QUALITY_RESOLUTIONS[quality];
  for (const key of ordered) {
    if (flv[key])
      return { key, url: flv[key]!, quality: RESOLUTION_QUALITY[key] ?? quality };
  }
  const fallbackKey = Object.keys(flv)[0]!;
  return {
    key: fallbackKey,
    url: flv[fallbackKey]!,
    quality: RESOLUTION_QUALITY[fallbackKey] ?? quality,
  };
}
