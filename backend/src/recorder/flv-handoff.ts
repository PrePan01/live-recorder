import { createHash, type Hash } from "node:crypto";
import { isFlvSequenceHeader, isFlvVideoKeyframe } from "./flv-tags.js";
import { sameAudioConfig, sameVideoConfig, videoParameterSets } from "./flv-config.js";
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
  parameterSets?: Buffer;
  avcSets?: Buffer;
  audio?: Buffer;
  keyframes: Array<{ hash: string; timestamp: number }>;
  videoTail?: { hash: Hash; packets: number; timestamp: number; frameMs?: number; maxPts: number };
  audioTimestamp?: number;
  lastAudio?: Buffer;
  audioHistory?: Array<{ fingerprint: string; timestamp: number }>;
  rawVideoMs?: number;
}

export function flvTagTimestamp(tag: Buffer, offset: number): number {
  return tag.readUIntBE(offset + 4, 3) + tag[offset + 7]! * 0x1000000;
}

function payload(tag: Buffer, offset: number): Buffer {
  const start = offset + 11;
  return tag.subarray(start, start + tag.readUIntBE(offset + 1, 3));
}

export function keyframeHash(tag: Buffer, offset: number, state: FlvJoinState): string {
  const hash = createHash("sha256");
  hashVideoPacket(hash, tag, offset, state);
  return hash.digest("base64");
}

function compositionTime(tag: Buffer, offset: number): number {
  const first = tag[offset + 11]!;
  const enhanced = first & 0x80;
  if (enhanced && (first & 15) !== 1) return 0;
  const size = enhanced ? 8 : 5;
  return tag.readUIntBE(offset + 1, 3) >= size ? tag.readIntBE(offset + 11 + size - 3, 3) : 0;
}

function isVideoPacket(tag: Buffer, offset: number): boolean {
  if (tag[offset] !== 9) return false;
  const first = tag[offset + 11]!;
  return first & 0x80
    ? (first & 0x0f) === 1 || (first & 0x0f) === 3
    : ((first & 0x0f) === 7 || (first & 0x0f) === 12) && tag[offset + 12] === 1;
}

// Hash coded picture bytes before modifying the file. CDN packetization can
// repeat the exact SPS/PPS, change leading SEI or round composition time.
// Keep the packet boundaries, frame type and every slice in the ordered proof.
export function hashVideoPacket(hash: Hash, tag: Buffer, offset: number, state: FlvJoinState): void {
  const data = payload(tag, offset);
  if (!state.avcSets || data.length < 10 || (data[0]! & 0x8f) !== 7 || data[1] !== 1) {
    hash.update(tag.subarray(offset + 1, offset + 4));
    hash.update(data);
    return;
  }
  let start = 5;
  while (start + 5 <= data.length) {
    const type = data[start + 4]! & 31;
    if (type === 7 && (data[0]! >> 4) === 1 &&
        data.subarray(start, start + state.avcSets.length).equals(state.avcSets)) {
      start += state.avcSets.length;
      continue;
    }
    // AUD and SEI may appear before or after the parameter sets.
    if (type !== 6 && type !== 9) break;
    const size = data.readUInt32BE(start);
    if (!size || start + 4 + size >= data.length) break;
    start += 4 + size;
  }
  if (start === 5) hash.update(tag.subarray(offset + 1, offset + 4));
  else {
    const length = Buffer.allocUnsafe(3);
    length.writeUIntBE(data.length - start + 5, 0, 3);
    hash.update(length);
  }
  hash.update(data.subarray(0, 2));
  hash.update(data.subarray(start));
}

function fingerprint(unit: Buffer): string {
  return createHash("sha256").update(unit).digest("base64");
}

/** Distinct video encoders can share a single AAC track. An unambiguous
 * sequence of three AAC packets can rule out a replayed GOP, but it can
 * never authorize a video splice between keyframes. */
function audioOffset(old: FlvJoinState, packets: Buffer[]): number | undefined {
  const history = old.audioHistory;
  if (!history || packets.length !== 3) return;
  const ids = packets.map(t => fingerprint(t.subarray(13, -4)));
  if (new Set(ids).size < 2) return;
  let offset: number | undefined;
  for (let i = 0; i + ids.length <= history.length; i++) {
    if (history[i]!.fingerprint !== ids[0]) continue;
    const delta = history[i]!.timestamp - flvTagTimestamp(packets[0]!, 0);
    if (!ids.every((id, n) => history[i + n]!.fingerprint === id &&
        Math.abs(history[i + n]!.timestamp - flvTagTimestamp(packets[n]!, 0) - delta) <= 1)) continue;
    if (offset !== undefined) return;
    offset = delta;
  }
  return offset;
}

export function rememberFlvTag(state: FlvJoinState, tag: Buffer, offset: number, timestamp: number): void {
  if (isFlvSequenceHeader(tag, offset)) {
    const data = payload(tag, offset);
    if (tag[offset] === 9) {
      if (!state.video || !sameVideoConfig(state.video, data)) {
        state.keyframes.length = 0;
        delete state.videoTail;
        const sets = videoParameterSets(data);
        if (sets && data[0] === 0x17 && (data[9]! & 3) === 3) state.avcSets = sets;
        else delete state.avcSets;
        if (state.video) {
          if (sets) state.parameterSets = sets;
          else delete state.parameterSets;
        }
        state.video = Buffer.from(data);
      }
    } else {
      if (state.audio && !sameAudioConfig(state.audio, data)) {
        delete state.lastAudio;
        if (state.audioHistory) state.audioHistory.length = 0;
      }
      state.audio = Buffer.from(data);
    }
    return;
  }
  if (tag[offset] === 8) {
    state.audioTimestamp = timestamp;
    // Copy the final AAC access unit only, never retain a whole network chunk.
    if (state.audioHistory && tag[offset + 12] === 1) {
      const unit = payload(tag, offset).subarray(2);
      if (unit.length <= 8192) {
        if (state.lastAudio?.length !== unit.length) state.lastAudio = Buffer.allocUnsafe(unit.length);
        unit.copy(state.lastAudio);
        if (state.audioHistory.length >= 768) state.audioHistory.splice(0, 128);
        state.audioHistory.push({ fingerprint: fingerprint(unit), timestamp });
      } else delete state.lastAudio;
    }
  }
  if (isFlvVideoKeyframe(tag, offset)) {
    state.keyframes.push({ hash: keyframeHash(tag, offset, state), timestamp });
    if (state.keyframes.length > RECENT_KEYFRAMES) state.keyframes.shift();
    state.videoTail = { hash: createHash("sha256"), packets: 0, timestamp, maxPts: timestamp };
  }
  if (state.videoTail && isVideoPacket(tag, offset)) {
    hashVideoPacket(state.videoTail.hash, tag, offset, state);
    state.videoTail.maxPts = Math.max(state.videoTail.maxPts, timestamp + compositionTime(tag, offset));
    const delta = timestamp - state.videoTail.timestamp;
    if (delta > 0 && delta <= 250) state.videoTail.frameMs = delta;
    state.videoTail.packets++;
    state.videoTail.timestamp = timestamp;
  }
}

export function compatibleFlv(previous: FlvJoinState, next: FlvJoinState): boolean {
  return previous.flags === next.flags && Boolean(previous.video && next.video && sameVideoConfig(previous.video, next.video)) &&
    (previous.audio ? Boolean(next.audio && sameAudioConfig(previous.audio, next.audio)) : !next.audio && !(next.flags! & 4));
}

export interface FlvAlignment {
  offsetMs: number;
  videoThroughMs: number;
  audioThroughMs?: number;
  /** Verified intermediate tags with timestamps already mapped to the recording. */
  bridge?: Buffer[];
}

/** Select only decodable data. An inter-frame join requires an exact match of
 * the entire recorded video prefix from its last keyframe, including order. */
export async function inspectFlv(
  body: ReadableStream<Uint8Array>, signal: AbortSignal,
  previous?: { state: FlvJoinState; endTimestampMs: number },
  received?: (bytes: number) => void,
  collectBoundary = false,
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
  let audioOffsetMs: number | undefined;
  const boundaryAudio: Buffer[] = [];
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
      const old = previous?.state;
      if (collectBoundary && !alignment && tag[0] === 8 && tag[12] === 1 && old?.audio &&
          state.audio && sameAudioConfig(old.audio, state.audio)) {
        boundaryAudio.push(tag);
        if (boundaryAudio.length === 3 && offsetMs === undefined) {
          const delta = audioOffset(old, boundaryAudio);
          if (delta !== undefined) {
            audioOffsetMs = offsetMs = delta;
            ready = false;
            pending = [];
            pendingBytes = 0;
            boundaryAudio.length = 0;
          }
        }
      }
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
      const hash = keyframeHash(tag, 0, state);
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
        hashVideoPacket(proof.hash, tag, 0, state);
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
    // A TS bridge needs an audio anchor on the live side as well as its IDR.
    const needsBoundary = () => collectBoundary && ready && !alignment && state.audio &&
      pending.length < 12 && pendingBytes < MAX_PREFIX_BYTES / 2 &&
      boundaryAudio.length < 3;
    while (!ready || needsBoundary()) {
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
      while ((!ready || needsBoundary()) && offset + 15 <= prefix.length) {
        const length = prefix.readUIntBE(offset + 1, 3) + 15;
        if (length > MAX_PREFIX_BYTES) throw probeError("probe_buffer_limit");
        if (offset + length > prefix.length) break;
        const tag = prefix.subarray(offset, offset + length);
        if (ready && isFlvSequenceHeader(tag)) { collectBoundary = false; break; }
        offset += length;
        if (isFlvSequenceHeader(tag)) {
          const oldConfig = configs.get(tag[0]!);
          const oldData = oldConfig && payload(oldConfig, 0);
          const newData = payload(tag, 0);
          const compare = tag[0] === 8 ? sameAudioConfig : sameVideoConfig;
          if (configured && oldData && !compare(oldData, newData)) {
            proof = alignment = undefined;
            offsetMs = audioOffsetMs = undefined;
            boundaryAudio.length = 0;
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
  const keyframe = !alignment && pending.find(packet => isFlvVideoKeyframe(packet));
  const firstVideo = pending.find(packet => isVideoPacket(packet, 0));
  const firstAudio = pending.find(packet => packet[0] === 8 && packet[12] === 1);
  return { state, replay, alignment, audioOffsetMs, firstVideo, firstAudio, firstCompositionMs: keyframe ? compositionTime(keyframe, 0) : 0 };
}

function probeError(trigger: "probe_buffer_limit" | "no_join_point" | "no_keyframe"): AppError {
  return new AppError("NETWORK_UNAVAILABLE", "直播线路未提供安全的续录位置", {
    retryable: true, details: { trigger },
  });
}
