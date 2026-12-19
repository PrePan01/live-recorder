import { familyBySemantics, unknownStatusFallback } from "../status-fallback.js";
import { normalizeBilibiliUrl, parseBilibiliRoomId, validateBilibiliUrl } from "./url.js";
import { AppError } from "../../types/error.js";
import type { ErrorObject, Quality } from "../../types/index.js";
import type {
  LiveStatusResult,
  PlatformAdapter,
  StreamUrlResult,
  RecordingSourceResult,
} from "../adapter.js";

const BILI_QN: Record<Quality, number> = {
  original: 10000,
  "1080p": 400,
  "720p": 150,
  // B站没有独立的 540p 档位，使用低一档并保留实际清晰度回报。
  "540p": 80,
  "360p": 80,
};

function qnToQuality(qn: number): Quality {
  if (qn >= 10000) return "original";
  if (qn >= 400) return "1080p";
  if (qn >= 150) return "720p";
  return "360p";
}

function isOfflineStatus(status: unknown): boolean {
  return status === 0 || status === 2;
}

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const PLATFORM_REQUEST_TIMEOUT_MS = 8_000;
const PLATFORM_REQUEST_ATTEMPTS = 2;
const CDN_FAILURE_WINDOW_MS = 2 * 60_000;
const MAX_CDN_FAILURE_ENTRIES = 128;

type PlayLane = "interactive" | "background";

interface BiliUrlInfo {
  host?: string;
  base_url?: string;
  extra?: string;
}

interface BiliCodec {
  codec_name?: string;
  current_qn?: number;
  accept_qn?: number[];
  base_url?: string;
  url_info?: BiliUrlInfo[];
}

interface BiliPlayResponse {
  code?: number;
  data?: {
    live_status?: number;
    live_time?: number;
    room_info?: { title?: string };
    anchor_info?: { base_info?: { uname?: string } };
    playurl_info?: {
      playurl?: {
        stream?: Array<{
          protocol_name?: string;
          format?: Array<{ format_name?: string; codec?: BiliCodec[] }>;
        }>;
      };
    };
  };
}

/** getRoomPlayInfo 已不再返回 room_info/anchor_info，改用以下两个免 Cookie 端点补充名称信息。 */
interface BiliAnchorResponse {
  code?: number;
  data?: { info?: { uname?: string; face?: string } };
}

interface BiliRoomInfoResponse {
  code?: number;
  data?: {
    title?: string;
    uid?: number;
    user_cover?: string;
    keyframe?: string;
  };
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

function biliHttpError(status: number): AppError {
  if (status === 404 || status === 405) {
    return new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {
      details: { httpStatus: status },
    });
  }
  return new AppError("NETWORK_UNAVAILABLE", "B站接口暂时不可用，请稍后重试", {
    retryable: true,
    details: { httpStatus: status },
  });
}

function platformStartedAt(liveTime: number | undefined): string | undefined {
  if (!Number.isInteger(liveTime) || !liveTime || liveTime < 1_420_070_400)
    return undefined;
  const ms = liveTime * 1_000;
  if (!Number.isSafeInteger(ms) || ms > Date.now() + 5 * 60 * 1_000)
    return undefined;
  return new Date(ms).toISOString();
}

export class BilibiliAdapter implements PlatformAdapter {
  readonly platform = "bilibili" as const;
  private readonly cdnFailures = new Map<string, { count: number; at: number }>();
  private playBusy = false;
  private playLanes: Record<PlayLane, Array<() => void>> = {
    interactive: [],
    background: [],
  };

  constructor(
    private fetcher: typeof fetch = fetch,
    private apiBase = "https://api.live.bilibili.com",
    private roomBase = "https://live.bilibili.com",
  ) {}

  normalizeUrl(raw: string): string {
    return normalizeBilibiliUrl(raw);
  }

  validateUrl(raw: string): boolean {
    return validateBilibiliUrl(raw);
  }

  parseRoomId(roomUrl: string): number | null {
    return parseBilibiliRoomId(roomUrl);
  }

  noteMediaSourceFailure(roomUrl: string, sourceUrl: string): void {
    const room = this.parseRoomId(roomUrl);
    const host = streamHost(sourceUrl);
    if (!room || !host) return;
    const key = `${room}/${host}`;
    const now = Date.now();
    const last = this.cdnFailures.get(key);
    const count = last && now - last.at < CDN_FAILURE_WINDOW_MS ? last.count + 1 : 1;
    this.cdnFailures.delete(key);
    this.cdnFailures.set(key, { count, at: now });
    if (this.cdnFailures.size > MAX_CDN_FAILURE_ENTRIES) {
      const oldest = this.cdnFailures.keys().next().value!;
      this.cdnFailures.delete(oldest);
    }
  }

  private cdnIsUnstable(room: number, host: string): boolean {
    const failure = this.cdnFailures.get(`${room}/${host}`);
    return !!failure && failure.count >= 2 && Date.now() - failure.at < CDN_FAILURE_WINDOW_MS;
  }

  private async runPlayRequest<T>(
    lane: PlayLane,
    request: () => Promise<T>,
  ): Promise<T> {
    if (this.playBusy) {
      await new Promise<void>((resolve) => this.playLanes[lane].push(resolve));
    } else {
      this.playBusy = true;
    }
    try {
      return await request();
    } finally {
      const next =
        this.playLanes.interactive.shift() ?? this.playLanes.background.shift();
      if (next) next();
      else this.playBusy = false;
    }
  }

  private async fetchPlayInfoOnce(
    roomId: number,
    cookie?: string,
    qn?: number,
    lane: PlayLane = "background",
  ): Promise<BiliPlayResponse> {
    const params = new URLSearchParams({
      room_id: String(roomId),
      protocol: "0,1",
      format: "0,1,2",
      codec: "0,1",
      qn: String(qn ?? BILI_QN.original),
      platform: "web",
      ptype: "8",
    });
    const res = await this.runPlayRequest(lane, () =>
      this.fetcher(
        `${this.apiBase}/xlive/web-room/v2/index/getRoomPlayInfo?${params}`,
        {
          signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
          headers: {
            "User-Agent": UA,
            Referer: `${this.roomBase}/${roomId}`,
            ...(cookie ? { Cookie: cookie } : {}),
          },
        },
      ),
    );
    if (!res.ok) throw biliHttpError(res.status);
    return (await res.json()) as BiliPlayResponse;
  }

  private async fetchPlayInfo(
    roomId: number,
    cookie?: string,
    qn?: number,
    lane: PlayLane = "background",
  ): Promise<BiliPlayResponse> {
    let lastError: unknown;
    for (let attempt = 0; attempt < PLATFORM_REQUEST_ATTEMPTS; attempt += 1) {
      try {
        return await this.fetchPlayInfoOnce(roomId, cookie, qn, lane);
      } catch (err) {
        lastError = err;
        const retryable =
          (err instanceof AppError && err.retryable) || isNetworkError(err);
        if (!retryable || attempt + 1 === PLATFORM_REQUEST_ATTEMPTS) throw err;
      }
    }
    throw lastError;
  }

  /** getRoomPlayInfo 响应已不含主播名/标题；用 get_anchor_in_room 取昵称、get_info 取标题，均免 Cookie 且无风控。 */
  private async fetchRoomMeta(roomId: number): Promise<{
    uname?: string;
    title?: string;
    face?: string;
    liveCoverUrl?: string;
  }> {
    const headers = {
      "User-Agent": UA,
      Referer: `${this.roomBase}/${roomId}`,
    };
    const [anchor, info] = await Promise.all([
      this.fetcher(
        `${this.apiBase}/live_user/v1/UserInfo/get_anchor_in_room?roomid=${roomId}`,
        {
          signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
          headers,
        },
      )
        .then(async (r) =>
          r.ok ? ((await r.json()) as BiliAnchorResponse) : null,
        )
        .catch(() => null),
      this.fetcher(`${this.apiBase}/room/v1/Room/get_info?room_id=${roomId}`, {
        signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
        headers,
      })
        .then(async (r) =>
          r.ok ? ((await r.json()) as BiliRoomInfoResponse) : null,
        )
        .catch(() => null),
    ]);
    const uname = anchor?.code === 0 ? anchor.data?.info?.uname : undefined;
    const face = anchor?.code === 0 ? anchor.data?.info?.face : undefined;
    const title = info?.code === 0 ? info.data?.title : undefined;
    const liveCoverUrl =
      info?.code === 0
        ? [info.data?.user_cover, info.data?.keyframe].find(
            (url) => url && /^https?:\/\//.test(url),
          )
        : undefined;
    return {
      ...(liveCoverUrl ? { liveCoverUrl } : {}),
      ...(uname ? { uname } : {}),
      ...(title ? { title } : {}),
      ...(face ? { face } : {}),
    };
  }

  /** 取流：优先 http_stream/flv + avc；在全部 codec 中选择最接近目标档位的流。
   *  画质一律以 `current_qn` 为准：那是服务端对本次 `qn` 请求的实际答复，最终 URL 里的 `qn` 参数
   *  与它一致。`accept_qn` 只是该流「支持」的档位清单，**匿名请求同样会列出 10000（原画）**——
   *  用它推断实际画质会把「服务端其实只给了超清」谎报成「原画」，用户看到原画却录到低档。
   *  实测（未登录，qn=10000）：accept_qn=[10000,400,250] 而 current_qn=250、URL qn=250。 */
  private pickStream(
    data: BiliPlayResponse,
    targetQn: number,
    roomId: number,
    previousHost?: string,
  ): { url: string; format: StreamUrlResult["format"]; actualQn: number; alternateUrls: string[]; avc: boolean } | null {
    const streams = data.data?.playurl_info?.playurl?.stream ?? [];
    const ordered = [...streams].sort(
      (a, b) => rankProtocol(a.protocol_name) - rankProtocol(b.protocol_name),
    );
    let best: ReturnType<BilibiliAdapter["pickStream"]> = null;
    for (const stream of ordered) {
      const formats = [...(stream.format ?? [])].sort(
        (a, b) => rankFormat(a.format_name) - rankFormat(b.format_name),
      );
      for (const fmt of formats) {
        const codecs = [...(fmt.codec ?? [])].sort(
          (a, b) => rankCodec(a.codec_name) - rankCodec(b.codec_name),
        );
        for (const codec of codecs) {
          const granted = codec.current_qn ?? 0;
          const sources = codec.url_info?.filter((info) => info.host) ?? [];
          const next = previousHost
            ? sources.findIndex((source) => streamHost(source.host) === previousHost) + 1
            : 0;
          const rotated = sources.slice(next).concat(sources.slice(0, next));
          const candidates = rotated.flatMap((info) => {
            const host = streamHost(info.host);
            return host ? [{ info, host }] : [];
          });
          const healthy = candidates.filter(({ host }) => !this.cdnIsUnstable(roomId, host));
          const eligible = healthy.length ? healthy : candidates;
          const info = (eligible.find(({ host }) => host !== previousHost) ?? eligible[0])?.info;
          if (!info?.host || !codec.base_url) continue;
          const isFlv =
            fmt.format_name === "flv" || codec.base_url.includes(".flv");
          const candidate: {
            url: string;
            format: StreamUrlResult["format"];
            actualQn: number;
            alternateUrls: string[];
            avc: boolean;
          } = {
            url: `${info.host}${codec.base_url}${info.extra ?? ""}`,
            format: isFlv ? "flv" : fmt.format_name === "fmp4" ? "hls-fmp4" : "hls",
            avc: codec.codec_name === "avc",
            actualQn: granted,
            alternateUrls: isFlv ? eligible.filter(source => source.host !== streamHost(info.host))
              .map(({ info: backup }) => `${backup.host}${codec.base_url}${backup.extra ?? ""}`) : [],
          };
          // 多个 codec 的 current_qn 通常相同（画质由请求参数协商），此处仅作稳健的择优。
          if (
            !best ||
            betterQnMatch(candidate.actualQn, best.actualQn, targetQn)
          )
            best = candidate;
        }
      }
    }
    return best;
  }

  /**
   * 「可用档位」= 该流支持的档位 ∩ 本次服务端实际授予的上限（current_qn）。
   * 不做这层过滤时，匿名用户也会被告知「可用原画」，与本适配器的实际取流结果矛盾。
   */
  private availableQns(data: BiliPlayResponse): number[] {
    const set = new Set<number>();
    let ceiling = 0;
    for (const stream of data.data?.playurl_info?.playurl?.stream ?? []) {
      for (const fmt of stream.format ?? []) {
        for (const codec of fmt.codec ?? []) {
          for (const qn of codec.accept_qn ?? []) set.add(qn);
          if (codec.current_qn) {
            set.add(codec.current_qn);
            ceiling = Math.max(ceiling, codec.current_qn);
          }
        }
      }
    }
    if (ceiling <= 0) return [...set].sort((a, b) => b - a);
    return [...set].filter((qn) => qn <= ceiling).sort((a, b) => b - a);
  }

  async checkLiveStatus(
    roomUrl: string,
    cookie?: string,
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
    let data: BiliPlayResponse;
    try {
      data = await this.fetchPlayInfo(roomId, cookie, undefined, "background");
    } catch (err) {
      // 适配器内部已按状态码分好类（含可重试标记），不能在这里被拍平成"接口有变动"。
      if (err instanceof AppError) {
        return {
          status:
            err.code === "PLATFORM_ACCESS_RESTRICTED" ? "restricted" : "error",
          error: err.toObject(),
        };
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
    if (data.code !== 0 || !data.data) {
      const biliHint =
        (data as { msg?: string; message?: string }).msg ??
        (data as { message?: string }).message;
      // 第二层语义族（文本优先）→ 第一层中性兜底：body 业务码未知时先归族、归不了说真话。
      const family = familyBySemantics({
        code: data.code,
        hint: biliHint,
        scope: "bilibili-room",
      });
      return {
        status: "error",
        error: (
          family ??
          unknownStatusFallback({
            code: data.code,
            hint: biliHint,
            scope: "bilibili-room",
          })
        ).toObject(),
      };
    }
    const liveStatus = data.data.live_status;
    if (liveStatus !== 1 && !isOfflineStatus(liveStatus)) {
      return {
        status: "error",
        error: new AppError("NETWORK_UNAVAILABLE", "B站暂未返回直播状态", {
          retryable: true,
        }).toObject(),
      };
    }
    // getRoomPlayInfo 已不再返回 room_info/anchor_info，名称信息改由 get_anchor_in_room/get_info 补充。
    const meta = await this.fetchRoomMeta(roomId);
    const title = data.data.room_info?.title ?? meta.title ?? "";
    const uname = data.data.anchor_info?.base_info?.uname ?? meta.uname;
    // 头像取自已在调的 get_anchor_in_room（0 额外请求）；缺失降级不置空。
    const face = meta.face?.trim() || undefined;
    const avatarUrl = face && /^https?:\/\//.test(face) ? face : undefined;
    if (isOfflineStatus(liveStatus)) {
      return {
        status: "offline",
        ...(uname ? { displayName: uname } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
      };
    }
    const hasStream = Boolean(data.data.playurl_info?.playurl?.stream?.length);
    if (!hasStream) {
      return {
        status: "restricted",
        ...(uname ? { displayName: uname } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        streamTitle: title,
        error: new AppError(
          "PLATFORM_ACCESS_RESTRICTED",
          "平台访问受限，请检查B站授权",
          { retryable: false },
        ).toObject(),
      };
    }
    // B站每次开播的 live_time 不同，用它标识本场直播，避免把同一房间的多次开播误判为同一场。
    const liveTime = data.data.live_time;
    const sessionId =
      liveTime && liveTime > 0
        ? `${roomId}:${liveTime}`
        : `live_${roomId}_${Date.now()}`;
    const startedAt = platformStartedAt(liveTime);
    return {
      status: "live",
      ...(meta.liveCoverUrl ? { liveCoverUrl: meta.liveCoverUrl } : {}),
      streamSessionId: sessionId,
      ...(startedAt ? { platformStartedAt: startedAt } : {}),
      streamTitle: title,
      ...(uname ? { displayName: uname } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      availableQualities: [
        ...new Set(this.availableQns(data).map(qnToQuality)),
      ],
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
    let data: BiliPlayResponse;
    try {
      // 取流是用户主动操作（打开预览 / 开始录制）：走 interactive 车道，
      // 只排在正在执行的那一个请求之后，不被后台批量检测堵住。
      data = await this.fetchPlayInfo(
        roomId,
        cookie,
        BILI_QN[quality],
        "interactive",
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isNetworkError(err))
        throw new AppError("NETWORK_UNAVAILABLE", "平台请求失败", {
          retryable: true,
        });
      throw new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {});
    }
    return this.streamFromPlayInfo(data, roomId, quality);
  }

  async resolveRecordingSource(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
    context?: { previousStreamUrl?: string },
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
    try {
      const data = await this.fetchPlayInfo(
        roomId,
        cookie,
        BILI_QN[quality],
        "interactive",
      );
      if (data.code === 0 && isOfflineStatus(data.data?.live_status))
        return { status: "offline" };
      return {
        status: "live",
        stream: this.streamFromPlayInfo(data, roomId, quality, streamHost(context?.previousStreamUrl)),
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
          cause.code === "PLATFORM_ACCESS_RESTRICTED" ? "restricted" : "error",
        error: cause.toObject(),
      };
    }
  }

  private streamFromPlayInfo(
    data: BiliPlayResponse,
    roomId: number,
    quality: Quality,
    previousHost?: string,
  ): StreamUrlResult {
    if (data.code !== 0 || !data.data) {
      throw new AppError("PLATFORM_CHANGED", "平台接口有变动，请稍后重试", {});
    }
    const picked = this.pickStream(data, BILI_QN[quality], roomId, previousHost);
    if (!picked) {
      throw new AppError(
        "PLATFORM_ACCESS_RESTRICTED",
        "无法获取直播流，请检查B站授权或该房间访问限制",
        { retryable: false },
      );
    }
    const playlists = new Set<string>();
    if (picked.format === "flv" && picked.avc && picked.actualQn && data.data.live_time) {
      for (const stream of data.data.playurl_info?.playurl?.stream ?? []) {
        if (stream.protocol_name !== "http_hls") continue;
        for (const format of stream.format ?? []) {
          if (format.format_name !== "ts") continue;
          for (const codec of format.codec ?? []) {
            if (codec.current_qn !== picked.actualQn || codec.codec_name !== "avc" || !codec.base_url) continue;
            for (const info of codec.url_info ?? []) {
              if (info.host) playlists.add(info.host + codec.base_url + (info.extra ?? ""));
            }
          }
        }
      }
    }
    return {
      ...(playlists.size ? { recoveryPlaylists: [...playlists].slice(0, 2) } : {}),
      url: picked.url,
      format: picked.format,
      actualQuality: qnToQuality(picked.actualQn),
      ...(picked.format === "flv" && picked.alternateUrls.length > 0
        ? { alternateUrls: [...new Set(picked.alternateUrls)].filter(url => url !== picked.url).slice(0, 2) }
        : {}),
      ...(data.data.live_time && data.data.live_time > 0
        ? { streamSessionId: `${roomId}:${data.data.live_time}` }
        : {}),
      headers: {
        "User-Agent": UA,
        Referer: `${this.roomBase}/${roomId}`,
        Origin: this.roomBase,
      },
    };
  }
}

function streamHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).host; } catch { return undefined; }
}

function rankProtocol(name: string | undefined): number {
  if (name === "http_stream") return 0;
  if (name === "http_hls") return 1;
  return 2;
}

function rankFormat(name: string | undefined): number {
  if (name === "flv") return 0;
  if (name === "ts") return 1;
  if (name === "fmp4") return 2;
  return 3;
}

function rankCodec(name: string | undefined): number {
  if (name === "avc") return 0;
  if (name === "hevc") return 1;
  return 2;
}

/** 档位匹配比较：a 优于 b 当且仅当——a ≤ target（命中目标或更低）时优先；同侧取更接近 target 的。 */
function betterQnMatch(a: number, b: number, target: number): boolean {
  const aOk = a > 0 && a <= target;
  const bOk = b > 0 && b <= target;
  if (aOk && !bOk) return true;
  if (!aOk && bOk) return false;
  if (aOk && bOk) return a > b; // 都在目标内，取更高档
  return a > 0 && b > 0 && a < b; // 都高于目标（不可达），取最低档
}

export type { ErrorObject };
