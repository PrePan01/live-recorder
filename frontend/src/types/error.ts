export type ErrorCode =
  | 'ROOM_LINK_INVALID'
  | 'ROOM_LINK_DUPLICATE'
  | 'ROOM_CONTENT_UNAVAILABLE'
  | 'PLATFORM_ACCESS_RESTRICTED'
  | 'PLATFORM_CHANGED'
  | 'DIRECTORY_NOT_WRITABLE'
  | 'RECORDING_DIRECTORY_INVALID'
  | 'DISK_SPACE_INSUFFICIENT'
  | 'CONCURRENT_LIMIT_REACHED'
  | 'RECORDING_START_FAILED'
  | 'RECORDING_START_TIMEOUT'
  | 'RECORDING_WRITE_FAILED'
  | 'RECORDING_WRITE_SLOW'
  | 'STREAM_URL_EXPIRED'
  | 'PLATFORM_SERVER_ERROR'
  | 'HIGHLIGHT_EXPORT_FAILED'
  | 'STREAM_DISCONNECTED_RECONNECT_EXHAUSTED'
  | 'SMTP_SEND_FAILED'
  | 'SERVICE_UNAVAILABLE'
  | 'NETWORK_UNAVAILABLE'
  | 'RECORDING_FILE_CORRUPTED'
  | 'CONFIG_LOAD_FAILED'
  | 'OPENLIST_RATE_LIMITED'
  | 'RESOURCE_NOT_FOUND'
  | 'STREAM_FORMAT_CHANGED'
  | 'PREVIEW_LIMIT_REACHED'
  | 'PREVIEW_NOT_RECORDING'
  | 'QUALITY_DOWNGRADED'
  | (string & {});

/** 契约 v1.1：lastError / failureReason 的结构化对象形态 */
export interface ApiErrorEnvelope {
  code: ErrorCode;
  message: string;
  roomId?: string | null;
  recordingId?: string | null;
  occurredAt: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly roomId?: string | null;
  readonly recordingId?: string | null;
  readonly occurredAt?: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(body: ApiErrorEnvelope, status?: number) {
    super(body.message);
    this.name = 'ApiError';
    this.code = body.code;
    this.roomId = body.roomId;
    this.recordingId = body.recordingId;
    this.occurredAt = body.occurredAt;
    this.retryable = body.retryable;
    this.status = status;
    this.details = body.details;
  }
}
