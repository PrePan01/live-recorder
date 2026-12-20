import { expect, it } from 'vitest';
import type { DanmakuStatus } from '../types/danmaku';
import { previewDanmakuStatusText, selectDanmakuStatus } from './danmakuStore';

const preview: DanmakuStatus = { recordingId: 'preview:live', state: 'collecting', since: 1 };
const saving: DanmakuStatus = { recordingId: 'current', state: 'collecting', since: 2 };

it('never treats a live preview connection or a previous recording as saving', () => {
  const state = { statusByRecording: { current: saving } };
  expect(previewDanmakuStatusText(null, preview)).toBeUndefined();
  expect(previewDanmakuStatusText(null, { ...preview, state: 'reconnecting' })).toBe('弹幕重连中');
  expect(selectDanmakuStatus(state, 'next', saving)).toBeNull();
  expect(selectDanmakuStatus(state, undefined, saving)).toBeNull();
  const empty = { ...saving, since: 0, state: 'unavailable' as const };
  expect(selectDanmakuStatus({ statusByRecording: { current: empty } }, 'current')).toBeNull();
});

it('uses the recording collector on initial load, live updates and reconnect', () => {
  const state = { statusByRecording: {} };
  const snapshot = selectDanmakuStatus(state, 'current', saving);
  expect(previewDanmakuStatusText(snapshot, preview)).toBe('弹幕保存中');
  const retry: DanmakuStatus = { ...saving, state: 'reconnecting', since: 3 };
  const events = { statusByRecording: { current: retry } };
  expect(previewDanmakuStatusText(selectDanmakuStatus(events, 'current', saving), preview)).toBe('弹幕重连中');
  const recovered = selectDanmakuStatus(events, 'current', { ...saving, since: 4 });
  expect(previewDanmakuStatusText(recovered, null)).toBe('弹幕保存中');
  expect(previewDanmakuStatusText({ ...saving, state: 'unavailable' }, preview)).toBe('弹幕暂不可用');
});
