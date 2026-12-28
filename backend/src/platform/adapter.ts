import type { ErrorObject, Platform, Quality } from "../types/index.js";

export type { Quality };

export interface LiveStatusResult {
  status: "offline" | "live" | "restricted" | "error";
  streamSessionId?: string;
  platformStartedAt?: string;
  streamTitle?: string;
  /** The displayed stream title was synthesized because the platform supplied none. */
  streamTitleIsPlaceholder?: boolean;
  displayName?: string;
  avatarUrl?: string;
  liveCoverUrl?: string;
  availableQualities?: Quality[];
  error?: ErrorObject;
  titleSource?: "adapter" | "fallback" | "placeholder";
  titleFallbackUsed?: boolean;
}

export interface YoutubeMediaSource {
  videoId: string;
  formatSelector: string;
  audioCodec?: string;
  cookie?: string;
  /** Short-lived extractor output, kept internal and never exposed in API/logs. */
  snapshot?: { json: string; expiresAt: number };
}

export interface StreamUrlResult {
  streamSessionId?: string;
  url: string;
  format: "flv" | "hls" | "hls-fmp4" | "youtube";
  youtube?: YoutubeMediaSource;
  actualQuality: Quality;
  headers?: Record<string, string>;
  /** Equivalent media URLs issued alongside the primary for this broadcast. */
  alternateUrls?: readonly string[];
  /** Same broadcast, same granted quality MPEG-TS playlists for on-demand repair. */
  recoveryPlaylists?: readonly string[];
  /** Keep the original request order for sources without verified cross-CDN fallback. */
  recoveryPlaylistMode?: "sequential";
}

export type RecordingSourceResult =
  | { status: "live"; stream: StreamUrlResult }
  | { status: "offline"; error?: ErrorObject }
  | { status: "error" | "restricted"; error: ErrorObject };

export type PreviewSourceResult = RecordingSourceResult & { reusedDetection?: true };

export interface PlatformAdapter {
  readonly platform: Platform;
  noteMediaSourceFailure?(roomUrl: string, sourceUrl: string): void;
  resolveRoomUrl?(rawUrl: string, cookie?: string): Promise<string>;
  getRoomPageUrl?(rawUrl: string): string | undefined;
  takeRecentDetection?(roomUrl: string): LiveStatusResult | undefined;
  checkLiveStatusForStartup?(roomUrl: string, cookie?: string): Promise<LiveStatusResult>;
  resolvePreviewSource?(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
    context?: { fresh?: boolean },
  ): Promise<PreviewSourceResult>;
  resolveRecordingSource?(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
    context?: { streamSessionId?: string | null; previousStreamUrl?: string },
  ): Promise<RecordingSourceResult>;
  checkLiveStatus(roomUrl: string, cookie?: string): Promise<LiveStatusResult>;
  getStreamUrl(
    roomUrl: string,
    quality: Quality,
    cookie?: string,
  ): Promise<StreamUrlResult>;
  getStreamUrlFromStatus?(
    roomUrl: string,
    quality: Quality,
    cookie: string | undefined,
    status: Pick<LiveStatusResult, "streamSessionId" | "streamTitle">,
  ): StreamUrlResult | undefined;
  normalizeUrl(rawUrl: string): string;
  validateUrl(rawUrl: string): boolean;
}
