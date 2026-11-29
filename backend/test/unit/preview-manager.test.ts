import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PreviewManager, PREVIEW_TAIL_MAX } from '../../src/api/websocket.js';
import type { Services } from '../../src/core/services.js';

const header = Buffer.from([70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]);
function tag(type: number, payload: Buffer, ts = 0): Buffer {
  const head = Buffer.alloc(11);
  head[0] = type;
  head.writeUIntBE(payload.length, 1, 3);
  head.writeUIntBE(ts & 0xffffff, 4, 3);
  head[7] = ts >>> 24;
  const prev = Buffer.alloc(4);
  prev.writeUInt32BE(11 + payload.length);
  return Buffer.concat([head, payload, prev]);
}
const videoConfig = (level: number, ts = 0) => tag(9, Buffer.from([0x17, 0, 0, 0, 0, 1, 100, 0, level]), ts);
const audioConfig = (value = 1) => tag(8, Buffer.from([0xaf, 0, value, 0]));
function frame(key = true, size = 64): Buffer {
  const payload = Buffer.alloc(size);
  payload[0] = key ? 0x17 : 0x27;
  payload[1] = 1;
  return tag(9, payload);
}
const init = () => Buffer.concat([header, tag(18, Buffer.alloc(4)), videoConfig(42), audioConfig()]);
function socket() {
  const sent: Buffer[] = [];
  const controls: string[] = [];
  const closes: number[] = [];
  const closeReasons: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send(value: Buffer | string) {
      if (typeof value === 'string') controls.push(value);
      sent.push(typeof value === 'string' ? Buffer.from(value) : value);
    },
    close(code: number, reason: string) { closes.push(code); closeReasons.push(reason); ws.readyState = WebSocket.CLOSING; },
  });
  return { ws: ws as unknown as WebSocket, sent, closes, closeReasons, controls };
}
function manager(max = 4) { return new PreviewManager({} as Services, max); }

it('keeps separate preview quotas and a shared recording subscription', () => {
  const preview = manager();
  for (let slot = 0; slot < 9; slot++) {
    const id = `wall-${slot}`;
    expect(preview.canAccept(id, true)).toBe(true);
    preview.addClient(id, socket().ws, false, false, true);
  }
  expect(preview.canAccept('next', true)).toBe(false);
  expect(preview.canAccept('wall-0', true)).toBe(true);
  for (let slot = 0; slot < 4; slot++) {
    const id = `wall-${slot}`;
    expect(preview.canAccept(id)).toBe(true);
    preview.addClient(id, socket().ws);
  }
  expect(preview.canAccept('wall-4')).toBe(false);

  const owner = socket();
  preview.addClient('recorded', owner.ws);
  const bytes: Buffer[] = [];
  const release = preview.subscribeMedia('recorded', {
    frame: chunk => { bytes.push(chunk); return true; },
    reset() {},
  });
  owner.ws.emit('close');
  expect(preview.hasClients('recorded')).toBe(true);
  preview.broadcastFrame('recorded', Buffer.concat([init(), frame()]));
  expect(bytes).toHaveLength(1);
  release();
  expect(preview.hasClients('recorded')).toBe(false);
  preview.closeAll(1001);
});

describe('preview initialization across source changes', () => {
  it.each(['hvc1', 'av01', 'vp09'])('bootstraps enhanced %s from a real keyframe and refreshes its codec configuration', codec => {
    const preview = manager();
    const seq = (version: number) => tag(9, Buffer.concat([Buffer.from([0x90]), Buffer.from(codec), Buffer.from([version])]));
    const key = tag(9, Buffer.concat([Buffer.from([0x93]), Buffer.from(codec), Buffer.from([1, 2, 3])]));
    const delta = tag(9, Buffer.concat([Buffer.from([0xa1]), Buffer.from(codec), Buffer.alloc(4)]));
    const stream = Buffer.concat([header, seq(1), audioConfig(), key, delta]);
    for (let i = 0; i < stream.length; i += 7) preview.broadcastFrame('r', stream.subarray(i, i + 7));
    const client = socket(); preview.addClient('r', client.ws);
    expect(client.sent).toEqual([Buffer.concat([header, seq(1), audioConfig()]), Buffer.concat([key, delta])]);
    preview.broadcastFrame('r', seq(2));
    expect(client.closes).toEqual([]);
    // SequenceEnd has the keyframe flag but cannot bootstrap a decoder.
    preview.broadcastFrame('r', tag(9, Buffer.concat([Buffer.from([0x92]), Buffer.from(codec)])));
    const waiting = socket(); preview.addClient('r', waiting.ws);
    expect(waiting.sent).toHaveLength(0);
    preview.broadcastFrame('r', key);
    expect(client.closes).toEqual([1012]);
    expect(client.closeReasons).toEqual(['preview replacement ready']);
    expect(waiting.sent[0]!.includes(seq(2))).toBe(true);
    expect(waiting.sent[0]!.includes(seq(1))).toBe(false);
    expect(waiting.sent[1]).toEqual(key);
    expect(preview.recordingBootstrap('r')!.includes(key)).toBe(true);
  });

  it('uses the current AVC configuration after it rolls out of the tail', () => {
    const preview = manager();
    preview.broadcastFrame('r', Buffer.concat([init(), frame()]));
    const existing = socket(); preview.addClient('r', existing.ws);
    preview.broadcastFrame('r', videoConfig(50));
    for (let i = 0; i < 5; i++) preview.broadcastFrame('r', frame(true, 281_248));
    const late = socket(); preview.addClient('r', late.ws);
    expect(existing.closes).toEqual([1012]);
    expect(late.sent[0]!.includes(videoConfig(50))).toBe(true);
    expect(late.sent[0]!.includes(videoConfig(42))).toBe(false);
    expect(late.sent[1]).toEqual(frame(true, 281_248));
    expect(preview.recordingBootstrap('r')!.includes(videoConfig(50))).toBe(true);
  });

  it('does not reconnect for the same configuration with another timestamp', () => {
    const preview = manager(); preview.broadcastFrame('r', init());
    const client = socket(); preview.addClient('r', client.ws);
    preview.broadcastFrame('r', frame());
    preview.broadcastFrame('r', videoConfig(42, 5000));
    expect(client.closes).toEqual([]);
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent[1]).toEqual(frame());
  });

  it('refreshes AAC independently and discards frames from the old configuration', () => {
    const preview = manager(); preview.broadcastFrame('r', init());
    preview.broadcastFrame('r', frame());
    const client = socket(); preview.addClient('r', client.ws);
    preview.broadcastFrame('r', audioConfig(2));
    preview.broadcastFrame('r', frame(false));
    const late = socket(); preview.addClient('r', late.ws);
    expect(client.closes).toEqual([]);
    expect(late.sent).toHaveLength(0);
    expect(preview.recordingBootstrap('r')!.includes(audioConfig(2))).toBe(true);
    expect(preview.recordingBootstrap('r')!.includes(audioConfig(1))).toBe(false);
    preview.broadcastFrame('r', frame());
    expect(client.closes).toEqual([1012]);
    expect(late.sent[0]!.includes(audioConfig(2))).toBe(true);
    expect(late.sent[0]!.includes(audioConfig(1))).toBe(false);
    expect(late.sent[1]).toEqual(frame());
    expect(preview.recordingBootstrap('r')!.includes(frame())).toBe(true);
  });

  it('keeps the cached video keyframe when the first AAC configuration arrives late', () => {
    const preview = manager();
    const first = socket(); preview.addClient('r', first.ws);
    const keyframe = frame();
    const earlyAudio = tag(8, Buffer.from([0xaf, 1, 99]), 40);
    preview.broadcastFrame('r', Buffer.concat([header, videoConfig(42), keyframe, earlyAudio]));
    expect(first.sent).toHaveLength(0);
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent).toHaveLength(0);
    preview.broadcastFrame('r', audioConfig());
    for (const client of [first, late]) {
      expect(client.closes).toEqual([]);
      expect(client.sent).toEqual([Buffer.concat([header, videoConfig(42), audioConfig()]), keyframe]);
    }
    expect(first.sent[1]).toBe(late.sent[1]);
  });

  it('starts a pure video stream as soon as its first keyframe arrives', () => {
    const preview = manager();
    const client = socket(); preview.addClient('r', client.ws);
    const videoOnly = Buffer.from(header);
    videoOnly[4] = 1;
    preview.broadcastFrame('r', Buffer.concat([videoOnly, videoConfig(42), frame(false)]));
    expect(client.sent).toHaveLength(0);
    preview.broadcastFrame('r', frame());
    expect(client.sent).toEqual([Buffer.concat([videoOnly, videoConfig(42)]), frame()]);
  });

  it('handles fragmented and combined tags and starts replay from a keyframe', () => {
    const preview = manager(); preview.broadcastFrame('r', init());
    const combined = Buffer.concat([videoConfig(50), frame(false), frame(), frame(false)]);
    for (let i = 0; i < combined.length; i += 7) preview.broadcastFrame('r', combined.subarray(i, i + 7));
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent[0]!.includes(videoConfig(50))).toBe(true);
    expect(late.sent[1]).toEqual(Buffer.concat([frame(), frame(false)]));
  });

  it('does not replay early audio media in the initialization segment', () => {
    const preview = manager();
    const oldAudio = tag(8, Buffer.from([0xaf, 1, 99]), 40);
    const stream = Buffer.concat([header, audioConfig(), oldAudio, videoConfig(42), frame()]);
    for (let i = 0; i < stream.length; i += 5) preview.broadcastFrame('r', stream.subarray(i, i + 5));
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent[0]).toEqual(Buffer.concat([header, audioConfig(), videoConfig(42)]));
    expect(late.sent[0]!.includes(oldAudio)).toBe(false);
    expect(late.sent[1]).toEqual(frame());
  });

  it('replays a high bitrate GOP larger than the old 1 MB limit without waiting for another keyframe', () => {
    const preview = manager();
    const gop = Buffer.concat([frame(), frame(false, 1_100_000), frame(false, 1_100_000)]);
    preview.broadcastFrame('r', Buffer.concat([init(), gop]));
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent).toEqual([init(), gop]);
  });

  it('replays the partial tag prefix when joining between network chunks', () => {
    const preview = manager();
    const key = frame();
    const next = frame(false);
    preview.broadcastFrame('r', Buffer.concat([init(), key, next.subarray(0, 23)]));
    const late = socket(); preview.addClient('r', late.ws);
    preview.broadcastFrame('r', next.subarray(23));
    expect(Buffer.concat(late.sent)).toEqual(Buffer.concat([init(), key, next]));
  });

  it('bounds the first media batch and waits for a keyframe after GOP overflow', () => {
    const preview = manager();
    preview.broadcastFrame('r', Buffer.concat([init(), frame(), frame(false, PREVIEW_TAIL_MAX - 64)]));
    const late = socket(); preview.addClient('r', late.ws);
    expect(late.sent).toHaveLength(0);
    preview.broadcastFrame('r', frame(false));
    const later = socket(); preview.addClient('r', later.ws);
    expect(later.sent).toHaveLength(0);
    preview.broadcastFrame('r', frame());
    const ready = socket(); preview.addClient('r', ready.ws);
    expect(ready.sent[1]).toEqual(frame());
  });

  it('resets connected decoders and provides a complete fresh init after handoff', () => {
    const preview = manager(); preview.broadcastFrame('r', Buffer.concat([init(), frame()]));
    const existing = socket(); preview.addClient('r', existing.ws, false, true);
    const legacy = socket(); preview.addClient('r', legacy.ws);
    preview.resetRoom('r');
    expect(existing.closes).toEqual([]);
    expect(existing.controls).toEqual([]);
    expect(preview.recordingBootstrap('r')).toBeNull();
    preview.broadcastFrame('r', Buffer.concat([header, videoConfig(50), audioConfig()]));
    expect(existing.controls).toEqual([]);
    preview.broadcastFrame('r', frame());
    const late = socket(); preview.addClient('r', late.ws);
    expect(existing.closes).toEqual([1012]);
    expect(existing.controls).toEqual(['{"type":"preview_replacement_ready"}']);
    expect(legacy.closes).toEqual([1012]);
    expect(legacy.controls).toEqual([]);
    expect(late.sent[0]!.subarray(0, 3).toString()).toBe('FLV');
    expect(late.sent[0]!.includes(videoConfig(42))).toBe(false);
    expect(late.sent[0]!.includes(videoConfig(50))).toBe(true);
  });
});

describe('preview session accounting', () => {
  it('sends progress only to opted-in clients, replays the latest stage and filters non-protocol values', () => {
    const preview = manager();
    const legacy = socket(), modern = socket();
    preview.addClient('r', legacy.ws);
    preview.addClient('r', modern.ws, true);
    preview.reportProgress('r', 'stream_url_ready');
    preview.reportProgress('r', 'stream_url_ready');
    preview.reportProgress('r', 'https://private.example/media?secret=1');
    expect(legacy.sent).toHaveLength(0);
    expect(modern.sent.map(value => JSON.parse(value.toString()))).toEqual([
      { type: 'preview_progress', stage: 'requested' },
      { type: 'preview_progress', stage: 'stream_url_ready' },
    ]);
    const joining = socket(); preview.addClient('r', joining.ws, true);
    expect(JSON.parse(joining.sent[0]?.toString() ?? '').stage).toBe('stream_url_ready');
    preview.resetRoom('r');
    const replacement = socket(); preview.addClient('r', replacement.ws, true);
    expect(JSON.parse(replacement.sent[0]?.toString() ?? '').stage).toBe('requested');
    preview.closeAll(1000);
  });
  it('does not consume viewer slots for recordings with only a warm cache', () => {
    const preview = manager(1);
    for (const room of ['a', 'b', 'c']) preview.broadcastFrame(room, init());
    expect(preview.activeCount).toBe(0);
    expect(preview.canAccept('b')).toBe(true);
    const viewer = socket(); preview.addClient('b', viewer.ws);
    expect(preview.activeCount).toBe(1);
    expect(preview.canAccept('b')).toBe(true);
    expect(preview.canAccept('c')).toBe(false);
    viewer.ws.emit('close');
    expect(preview.canAccept('c')).toBe(true);
    preview.closeAll(1000);
  });
});
