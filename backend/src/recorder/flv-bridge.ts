import { createHash } from "node:crypto";
import { FlvAssembler } from "./flv-assembler.js";
import { sameAudioConfig, videoParameterSets } from "./flv-config.js";
import { compatibleFlv, flvTagTimestamp, hashVideoPacket, keyframeHash,
  type FlvAlignment, type FlvJoinState, type inspectFlv } from "./flv-handoff.js";
import { isFlvSequenceHeader, isFlvVideoKeyframe } from "./flv-tags.js";

type Probe = Awaited<ReturnType<typeof inspectFlv>>;
const time = (tag: Buffer) => flvTagTimestamp(tag, 0);

function uniqueIndex(tags: Buffer[], matches: (tag: Buffer) => boolean): number {
  const first = tags.findIndex(matches);
  if (first < 0) return -1;
  return tags.findIndex((tag, i) => i > first && matches(tag)) < 0 ? first : -1;
}

/** The TS demuxer may add in-band SPS/PPS. A change inside the patch is unsafe
 * even when both endpoints match. Reject truncated or unrecognized units. */
function validAvc(tag: Buffer, sets: Buffer): boolean {
  let pos = 16;
  const end = tag.length - 4;
  let picture = false;
  while (pos + 4 < end) {
    const size = tag.readUInt32BE(pos);
    const type = tag[pos + 4]! & 31;
    if (!size || pos + 4 + size > end) return false;
    if (type === 7 || type === 8) {
      if (!sets.includes(tag.subarray(pos, pos + 4 + size))) return false;
    } else if (type >= 1 && type <= 5) picture = true;
    pos += 4 + size;
  }
  return picture && pos === end;
}

function continuous(tags: Buffer[], nominal: number): boolean {
  for (let i = 1; i < tags.length; i++) {
    const delta = time(tags[i]!) - time(tags[i - 1]!);
    if (delta <= 0 || Math.abs(delta - nominal) > 2) return false;
  }
  return true;
}

/** Use the HLS clock only within one contiguous window. Prove the old GOP,
 * the new keyframe and both audio boundaries before admitting any bytes. */
export function bridgeFromFlv(old: FlvJoinState, next: Probe, window: Buffer) {
  const tail = old.videoTail, right = next.firstVideo, audio = next.firstAudio;
  if (!tail || !old.avcSets || !old.audio || !old.lastAudio || old.audioTimestamp === undefined ||
      !right || !audio || !isFlvVideoKeyframe(right) || !compatibleFlv(old, next.state)) return;
  const tags = new FlvAssembler().push(window);
  if (tags.shift()?.toString("ascii", 0, 3) !== "FLV") return;
  const video: Buffer[] = [], sound: Buffer[] = [];
  let avc = false, aac = false;
  for (const tag of tags) {
    if (isFlvSequenceHeader(tag)) {
      const config = tag.subarray(11, -4);
      if (tag[0] === 9) {
        if (!videoParameterSets(config)?.equals(old.avcSets)) return;
        avc = true;
      } else if (config.length > 2) {
        if (!sameAudioConfig(old.audio, config)) return;
        aac = true;
      }
    } else if (tag[12] === 1) {
      if (tag[0] === 9) video.push(tag);
      if (tag[0] === 8) sound.push(tag);
    }
  }
  if (!avc || !aac) return;
  // A different video encode cannot be patched. Unique AAC access units on
  // both sides can still locate the missing interval on a continuous TS clock.
  const left = uniqueIndex(sound, tag => tag.subarray(13, -4).equals(old.lastAudio!));
  const rightIndex = uniqueIndex(sound, tag => tag.subarray(13, -4).equals(audio.subarray(13, -4)));
  let measured: { missingMs: number } | undefined;
  const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
    16000, 12000, 11025, 8000, 7350][(old.audio.readUInt16BE(2) >> 7) & 15];
  if (!rate || old.audio[2]! >> 3 !== 2 || (old.audio[3]! & 7)) return;
  const duration = 1024000 / rate;
  if (left >= 0 && rightIndex > left && continuous(sound.slice(left, rightIndex + 1), duration)) {
    measured = { missingMs: Math.round((rightIndex - left - 1) * duration) };
  }
  const leftHash = old.keyframes.at(-1)?.hash;
  const rightHash = keyframeHash(right, 0, old);
  const key = (hash: string | undefined) => uniqueIndex(video,
    t => isFlvVideoKeyframe(t) && keyframeHash(t, 0, old) === hash);
  const start = key(leftHash), end = key(rightHash);
  const from = start + tail.packets;
  if (start < 0 || end < from) return measured;
  const proof = createHash("sha256");
  for (let i = start; i < from; i++) hashVideoPacket(proof, video[i]!, 0, old);
  if (!proof.digest().equals(tail.hash.copy().digest())) return measured;

  const shift = tail.timestamp - time(video[from - 1]!);
  const offsetMs = time(video[end]!) + shift - time(right);
  // Silence may repeat. Match by content AND by projected time on each side.
  const locate = (unit: Buffer, at: number) => uniqueIndex(sound,
    t => Math.abs(time(t) + shift - at) <= 2 && t.subarray(13, -4).equals(unit));
  const leftAudio = locate(old.lastAudio, old.audioTimestamp);
  const rightAudio = locate(audio.subarray(13, -4), time(audio) + offsetMs);
  if (leftAudio < 0 || rightAudio <= leftAudio) return measured;
  const span = video.slice(start, end + 1);
  if (!span.every(tag => validAvc(tag, old.avcSets!)) ||
      !continuous(span, tail.frameMs ?? (time(video[end]!) - time(video[start]!)) / (end - start)) ||
      !continuous(sound.slice(leftAudio, rightAudio + 1), duration)) return measured;
  const bridge = [...video.slice(from, end), ...sound.slice(leftAudio + 1, rightAudio)]
    .sort((x, y) => time(x) - time(y));
  for (const tag of bridge) {
    const stamp = time(tag) + shift;
    if (stamp < 0 || stamp > 0xffffffff) return;
    tag.writeUIntBE(stamp & 0xffffff, 4, 3);
    tag[7] = stamp >>> 24;
  }
  const alignment: FlvAlignment = { offsetMs, videoThroughMs: tail.timestamp,
    audioThroughMs: old.audioTimestamp, bridge };
  return { alignment, frames: end - from };
}
