import { createHash, type Hash } from "node:crypto";
import { isFlvSequenceHeader, isFlvVideoKeyframe } from "./flv-tags.js";
import { AppError } from "../types/error.js";
import type { ErrorObject } from "../types/index.js";

const MAX_PREFIX_BYTES = 4 * 1024 * 1024;
const RECENT_KEYFRAMES = 4;

export function canTryAlternate(error: ErrorObject): boolean {
  if (!error.retryable) return false;
  if (error.code === "RECORDING_START_TIMEOUT") return true;
  const status = error.details?.httpStatus;
  if (error.code === "PLATFORM_SERVER_ERROR")
    return status === 500 || status === 502 || status === 503 || status === 504;
  if (error.code !== "NETWORK_UNAVAILABLE") return false;
  if (error.details?.trigger === "alternate_timeout") return false;
  return status === undefined || status === 404 || status === 408;
}

export function mediaHost(url: string): string {
  try { return new URL(url).hostname || "unknown"; } catch { return "unknown"; }
}

export interface FlvJoinState {
  flags?: number;
  video?: Buffer;
  audio?: Buffer;
  keyframes: Array<{ hash: string; timestamp: number }>;
  videoTail?: { hash: Hash; packets: number; timestamp: number };
  audioTimestamp?: number;
}

export function flvTagTimestamp(tag: Buffer, offset: number): number {
  return tag.readUIntBE(offset + 4, 3) + tag[offset + 7]! * 0x1000000;
}

function payload(tag: Buffer, offset: number): Buffer {
  const start = offset + 11;
  return tag.subarray(start, start + tag.readUIntBE(offset + 1, 3));
}

function keyframeHash(tag: Buffer, offset: number): string {
  return createHash("sha256").update(payload(tag, offset)).digest("base64");
}

function isVideoPacket(tag: Buffer, offset: number): boolean {
  if (tag[offset] !== 9) return false;
  const first = tag[offset + 11]!;
  return first & 0x80
    ? (first & 0x0f) === 1 || (first & 0x0f) === 3
    : ((first & 0x0f) === 7 || (first & 0x0f) === 12) && tag[offset + 12] === 1;
}

function hashVideoPacket(hash: Hash, tag: Buffer, offset: number): void {
  hash.update(tag.subarray(offset + 1, offset + 4));
  hash.update(payload(tag, offset));
}

export function rememberFlvTag(state: FlvJoinState, tag: Buffer, offset: number, timestamp: number): void {
  if (isFlvSequenceHeader(tag, offset)) {
    const data = payload(tag, offset);
    if (tag[offset] === 9) {
      if (!state.video?.equals(data)) {
        state.keyframes.length = 0;
        delete state.videoTail;
        state.video = Buffer.from(data);
      }
    } else state.audio = Buffer.from(data);
    return;
  }
  if (tag[offset] === 8) state.audioTimestamp = timestamp;
  if (isFlvVideoKeyframe(tag, offset)) {
    state.keyframes.push({ hash: keyframeHash(tag, offset), timestamp });
    if (state.keyframes.length > RECENT_KEYFRAMES) state.keyframes.shift();
    state.videoTail = { hash: createHash("sha256"), packets: 0, timestamp };
  }
  if (state.videoTail && isVideoPacket(tag, offset)) {
    hashVideoPacket(state.videoTail.hash, tag, offset);
    state.videoTail.packets++;
    state.videoTail.timestamp = timestamp;
  }
}

export function compatibleFlv(previous: FlvJoinState, next: FlvJoinState): boolean {
  return previous.flags === next.flags && Boolean(previous.video && next.video?.equals(previous.video)) &&
    (previous.audio ? Boolean(next.audio?.equals(previous.audio)) : !next.audio && !(next.flags! & 4));
}

export interface FlvAlignment {
  offsetMs: number;
  videoThroughMs: number;
  audioThroughMs?: number;
}

/** Select only decodable data. An inter-frame join requires an exact match of
 * the entire recorded video prefix from its last keyframe, including order. */
export async function inspectFlv(
  body: ReadableStream<Uint8Array>, signal: AbortSignal,
  previous?: { state: FlvJoinState; endTimestampMs: number },
  received?: (bytes: number) => void,
) {
  const reader = body.getReader();
  const state: FlvJoinState = { keyframes: [] };
  let prefix: Buffer = Buffer.alloc(0);
  let header: Buffer | undefined;
  let metadata: Buffer | undefined;
  const configs = new Map<number, Buffer>();
  // Only packets still needed before admission count towards memory, not all
  // bytes scanned. Known duplicates can span several megabytes.
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let audioSeen = false;
  let configured = false;
  let offsetMs: number | undefined;
  let proof: { hash: Hash; packets: number } | undefined;
  let alignment: FlvAlignment | undefined;
  let ready = false;
  let sawKeyframe = false;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });

  function checkBuffer(): void {
    const configBytes = (configs.get(8)?.length ?? 0) + (configs.get(9)?.length ?? 0);
    if (pendingBytes + configBytes + (metadata?.length ?? 0) > MAX_PREFIX_BYTES)
      throw probeError("probe_buffer_limit");
  }

  function keep(tag: Buffer): void {
    pendingBytes += tag.length;
    checkBuffer();
    pending.push(Buffer.from(tag));
  }

  function select(tag: Buffer): void {
    if (ready) {
      keep(tag);
      return;
    }
    const keyframe = isFlvVideoKeyframe(tag);
    const timestamp = flvTagTimestamp(tag, 0);
    const old = previous?.state;
    const tail = old?.videoTail;
    if (keyframe && proof) {
      proof = undefined;
      pending = [];
      pendingBytes = 0;
    }
    if (!alignment && keyframe && previous && old && compatibleFlv(old, state)) {
      const hash = keyframeHash(tag, 0);
      const matches = old.keyframes.filter(frame => frame.hash === hash);
      if (matches.length === 1) {
        const anchor = matches[0]!;
        const delta = anchor.timestamp - timestamp;
        if (offsetMs !== delta) {
          // The CDN can deliver a new audio packet just ahead of the repeated
          // video keyframe. Keep it only if the anchor places it after our tail.
          pending = offsetMs === undefined ? pending.filter(packet =>
            old.audioTimestamp === undefined || flvTagTimestamp(packet, 0) + delta > old.audioTimestamp) : [];
          pendingBytes = pending.reduce((sum, packet) => sum + packet.length, 0);
        }
        offsetMs = delta;
        proof = tail?.packets && anchor === old.keyframes.at(-1) && tail.timestamp <= previous.endTimestampMs
          ? { hash: createHash("sha256"), packets: 0 } : undefined;
      }
    }
    if (alignment) {
      if (tag[0] === 9 && !isVideoPacket(tag, 0)) return;
      const cutoff = tag[0] === 9 ? alignment.videoThroughMs : alignment.audioThroughMs;
      if (cutoff === undefined || timestamp + alignment.offsetMs > cutoff) {
        keep(tag);
        ready = isVideoPacket(tag, 0);
      }
      return;
    }
    if (proof && tail && offsetMs !== undefined) {
      if (isVideoPacket(tag, 0)) {
        hashVideoPacket(proof.hash, tag, 0);
        if (++proof.packets === tail.packets) {
          if (timestamp + offsetMs === tail.timestamp && proof.hash.digest("base64") === tail.hash.copy().digest("base64")) {
            alignment = { offsetMs, videoThroughMs: tail.timestamp,
              ...(old?.audioTimestamp !== undefined ? { audioThroughMs: old.audioTimestamp } : {}) };
          }
          proof = undefined;
          if (!alignment) {
            pending = [];
            pendingBytes = 0;
          }
        }
      } else if (tag[0] === 8 && (old?.audioTimestamp === undefined || timestamp + offsetMs > old.audioTimestamp)) {
        keep(tag);
      }
      return;
    }
    if (keyframe && (offsetMs === undefined || !previous || timestamp + offsetMs > previous.endTimestampMs)) {
      pending = [];
      pendingBytes = 0;
      keep(tag);
      ready = true;
    } else if (previous && tag[0] === 8 &&
        (offsetMs === undefined || old?.audioTimestamp === undefined || timestamp + offsetMs > old.audioTimestamp)) {
      keep(tag);
    }
  }

  try {
    while (!ready) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      received?.(value.byteLength);
      prefix = prefix.length ? Buffer.concat([prefix, value]) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!header) {
        if (prefix.length < 13) continue;
        if (prefix.toString("ascii", 0, 3) !== "FLV" || prefix.readUInt32BE(5) !== 9) break;
        header = Buffer.from(prefix.subarray(0, 13));
        state.flags = header[4]! & 5;
        prefix = prefix.subarray(13);
      }
      let offset = 0;
      while (!ready && offset + 15 <= prefix.length) {
        const length = prefix.readUIntBE(offset + 1, 3) + 15;
        if (length > MAX_PREFIX_BYTES) throw probeError("probe_buffer_limit");
        if (offset + length > prefix.length) break;
        const tag = prefix.subarray(offset, offset + length);
        offset += length;
        if (isFlvSequenceHeader(tag)) {
          const oldConfig = configs.get(tag[0]!);
          if (configured && oldConfig && !payload(oldConfig, 0).equals(payload(tag, 0))) {
            proof = alignment = undefined;
            offsetMs = undefined;
            pending = [];
            pendingBytes = 0;
          }
          rememberFlvTag(state, tag, 0, 0);
          configs.set(tag[0]!, Buffer.from(tag));
          checkBuffer();
        } else if (tag[0] === 18) {
          metadata ??= Buffer.from(tag);
          checkBuffer();
        } else if (tag[0] === 8 || tag[0] === 9) {
          sawKeyframe ||= isFlvVideoKeyframe(tag);
          // AAC data alone does not establish its decoder configuration.
          audioSeen ||= tag[0] === 8 && (tag[11]! >> 4) !== 10;
          if (configured) select(tag);
          else if (sawKeyframe || previous && tag[0] === 8) keep(tag);
        }
        if (!configured && state.video && (!(state.flags! & 4) || state.audio || audioSeen)) {
          configured = true;
          const queued = pending;
          pending = [];
          pendingBytes = 0;
          for (const media of queued) select(media);
        }
      }
      prefix = prefix.subarray(offset);
    }
    if (!ready || !header) throw probeError(sawKeyframe ? "no_join_point" : "no_keyframe");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }

  const chunks = [header, ...(!alignment && metadata ? [metadata] : []), ...configs.values(), ...pending];
  if (prefix.length) chunks.push(prefix);
  let next = 0;
  const replay = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next < chunks.length) {
        controller.enqueue(chunks[next++]!);
        if (next === chunks.length) chunks.length = 0;
        return;
      }
      const { value, done } = await reader.read();
      if (done) controller.close();
      else {
        received?.(value.byteLength);
        controller.enqueue(value);
      }
    },
    cancel() { return reader.cancel(); },
  }, { highWaterMark: 0 });
  return { state, replay, alignment };
}

function probeError(trigger: "probe_buffer_limit" | "no_join_point" | "no_keyframe"): AppError {
  return new AppError("NETWORK_UNAVAILABLE", "直播线路未提供安全的续录位置", {
    retryable: true, details: { trigger },
  });
}
