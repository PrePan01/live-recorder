import { afterEach, expect, it, vi } from 'vitest';
import type { UploadJob } from '../api/openlist';
import { OPENLIST_2FA_MARKER } from '../constant/uploadConstants';
import { useServiceStore } from './serviceStore';
import { useUploadStore } from './uploadStore';
import { watchUploadChallenges } from './uploadChallenges';

const job = {
  id: '1',
  error: OPENLIST_2FA_MARKER,
  status: 'failed',
  updatedAt: '2026-12-17T10:00:00Z',
} as UploadJob;
const connect = useServiceStore.getState().setSseConnected;
afterEach(() => {
  connect(false);
  useUploadStore.setState({ jobs: [] });
});

it('recovers a missed challenge on reconnect and ignores late snapshots', async () => {
  const pending: ((jobs: UploadJob[]) => void)[] = [];
  const show = vi.fn();
  const watcher = watchUploadChallenges(show, () => new Promise((resolve) => pending.push(resolve)));
  connect(true);
  pending[1]!([job]);
  await Promise.resolve();
  expect(show).toHaveBeenLastCalledWith(true);
  pending[0]!([]);
  await Promise.resolve();
  expect(show).toHaveBeenCalledTimes(1);
  connect(false);
  connect(true);
  watcher.invalidate();
  pending[2]!([job]);
  await Promise.resolve();
  expect(show).toHaveBeenCalledTimes(1);
  connect(false);
  connect(true);
  watcher.stop();
  pending[3]!([job]);
  await Promise.resolve();
  expect(show).toHaveBeenCalledTimes(1);
});
it('does not revive a solved challenge or close a prompt from a newer event', async () => {
  const show = vi.fn();
  const watcher = watchUploadChallenges(show, async () => [job]);
  useUploadStore.getState().upsert({ ...job, status: 'ok', error: null, updatedAt: '2026-12-17T10:00:01Z' });
  await Promise.resolve();
  expect(show).toHaveBeenLastCalledWith(false);
  connect(true);
  useUploadStore.getState().requestTwoFactorPrompt();
  await Promise.resolve();
  expect(show).toHaveBeenLastCalledWith(true);
  watcher.stop();
});
