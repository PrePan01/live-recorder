import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { TaskItem } from '../types/tasks';
import type { UploadTransfer } from '../api/openlist';
import { TaskProgressEntry } from './TaskProgressEntry';
import { UploadProgressTag } from './UploadProgressTag';
import UploadStatus from '../pages/History/components/UploadStatus';

const active: TaskItem[] = [];
vi.mock('../stores/tasksStore', async (original) => ({
  ...await original<typeof import('../stores/tasksStore')>(),
  useTasksStore: (select: (s: unknown) => unknown) => select({ active, grace: {} }),
}));
vi.mock('../stores/uploadStore', () => ({
  useUploadStore: () => active.map(t => ({ ...t, status: 'running' })),
}));
vi.mock('antd', async (original) => ({
  ...await original<typeof import('antd')>(),
  Popover: ({ content, children }: { content: ReactNode; children: ReactNode }) =>
    createElement('div', null, children, createElement('aside', null, content)),
}));

function render(transfer: UploadTransfer) {
  active.push({ id: 'job', state: 'running', kind: 'upload', title: '录制', updatedAt: transfer.since, transfer });
  const html = (child: ReactNode) => renderToStaticMarkup(createElement(MemoryRouter, null, child))
    .replace(/<[^>]+>/g, ' ');
  const [bar, panel] = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TaskProgressEntry)))
    .split('<aside>');
  return {
    bar, panel,
    history: html(createElement(UploadProgressTag, { transfer, onOpen: vi.fn() })),
    drawer: html(createElement(UploadStatus, { recordingId: 'rec' })),
  };
}

const size = 10 * 1024 ** 3;
const sample = { phase: 'cloud', total: size, bytes: size, since: new Date().toISOString() } as const;
afterEach(() => { active.length = 0; });

it.each([
  [{ ...sample, cloudPercent: 0 }, '云端0%'],
  [{ ...sample, cloudPercent: 100 }, '确认中'],
  [{ ...sample, phase: 'verifying' }, '确认中'],
] as const)('shows the status bar label for %j', (transfer, label) => {
  expect(render(transfer).bar).toContain(label);
});

it('prioritizes cloud progress over a different upload awaiting confirmation', () => {
  active.push({
    id: 'verifying', state: 'running', kind: 'upload', title: '核验', updatedAt: sample.since,
    transfer: { ...sample, phase: 'verifying' },
  });
  const { bar } = render({ ...sample, cloudPercent: 42 });
  expect(bar).toContain('云端42%');
  expect(bar).not.toContain('确认中');
});

it('omits the cloud label during local sending', () => {
  const { bar } = render({ ...sample, phase: 'sending', bytes: 1024 });
  expect(bar).toContain('上传 1');
  expect(bar).not.toMatch(/云端|确认中/);
});

it('puts the speed in parentheses only in the task popover', () => {
  const mb = 1024 ** 2;
  const { panel, history, drawer } = render({
    ...sample, phase: 'sending', bytes: Math.round(35.8 * mb), total: Math.round(44.9 * mb),
    speed: Math.ceil(1.3 * mb), sampleAt: Date.now(),
  });
  expect(panel).toContain('35.8 MB/44.9 MB(1.3 MB/s)，预计还需7秒');
  expect(history).toContain('发送中 79%');
  expect(drawer).toContain('35.8 MB / 44.9 MB，1.3 MB/s，预计还需 7 秒');
});

it('keeps cloud estimates in the popover and history while the bar shows only progress', () => {
  const { bar, panel, history, drawer } = render({
    ...sample, sampleAt: Date.now(), speed: 16 * 1024 ** 2, cloudPercent: 25,
  });
  expect(bar).toContain('上传 1');
  expect(bar).toContain('云端25%');
  expect(bar).not.toMatch(/lr-upload-estimate|MB\/s|剩|8 分钟/);
  expect(panel).toContain('约 2.5 GB/10.0 GB(16.0 MB/s)，预计还需8分钟');
  for (const text of [history, drawer]) {
    expect(text).toContain('25%');
    expect(text).toContain('约 16.0 MB/s');
    expect(text).toContain('8 分钟');
  }
});

it('does not mix local and cloud rates when both are active', () => {
  active.push({
    id: 'local', state: 'running', kind: 'upload', title: '本地', updatedAt: sample.since,
    transfer: { ...sample, phase: 'sending', bytes: 1024, sampleAt: Date.now(), speed: 1024 ** 2 },
  });
  const { bar } = render({ ...sample, sampleAt: Date.now(), speed: 16 * 1024 ** 2, cloudPercent: 25 });
  expect(bar).toContain('上传 2');
  expect(bar).toContain('（1.0 MB/s）');
  expect(bar).toContain('云端25%');
  expect(bar).not.toContain('16.0 MB/s');
  expect(bar).not.toContain('17.0 MB/s');
});

it('keeps waiting without fabricated progress on servers that provide no storage samples', () => {
  for (const text of Object.values(render(sample))) {
    expect(text).toContain('云端处理中');
    expect(text).not.toMatch(/MB\/s|预计还需|云端处理中 0%/);
  }
});

it('does not turn a completed cloud transfer into an upload success', () => {
  const { history } = render({ ...sample, cloudPercent: 100 });
  expect(history).toContain('最终确认');
  expect(history).not.toContain('100%');
  expect(history).not.toContain('成功');
});
