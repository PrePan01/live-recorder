import { afterEach, expect, it, vi } from 'vitest';
import { EndpointResolver } from '../api/endpoint';
import { fetchSettings } from '../api/settings';
import { fetchServiceStatus } from '../api/service';
import type { Settings } from '../types/settings';
import type { ServiceStatus } from '../types/service';
import { useServiceStore } from './serviceStore';
import { useSettingsStore } from './settingsStore';

vi.mock('../api/settings', () => ({ fetchSettings: vi.fn() }));
vi.mock('../api/service', () => ({ fetchServiceStatus: vi.fn() }));

function connect(instanceId: string) {
  EndpointResolver.set({
    instanceId, pid: 27, port: 43120, host: '127.0.0.1',
    baseUrl: 'http://127.0.0.1:43120', apiVersion: 'v1', startedAt: '',
  });
}

const settings = { recordingDirectory: 'new' } as Settings;
const status = { setupCompleted: true } as ServiceStatus;

afterEach(() => {
  EndpointResolver.reset();
  useSettingsStore.setState({ settings: null, loading: false });
  useServiceStore.setState({ status: null, loading: false, error: null });
  vi.resetAllMocks();
});

it('keeps SSE waiting for the shared setup snapshot and refreshes on the next request', async () => {
  const { fetchStatus } = useServiceStore.getState();
  let finish!: (value: ServiceStatus) => void;
  vi.mocked(fetchServiceStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = fetchStatus();
  const replay = vi.fn();
  const second = fetchStatus().then(replay);
  await Promise.resolve();
  expect(fetchServiceStatus).toHaveBeenCalledOnce();
  expect(replay).not.toHaveBeenCalled();
  finish(status);
  await Promise.all([first, second]);
  expect(replay).toHaveBeenCalledOnce();
  expect(useServiceStore.getState().status).toBe(status);
  vi.mocked(fetchServiceStatus).mockResolvedValue({ ...status, setupCompleted: false });
  await fetchStatus();
  expect(useServiceStore.getState().status?.setupCompleted).toBe(false);
});

it('shares a settings request without replacing a newer settings event', async () => {
  const { load, setSettings } = useSettingsStore.getState();
  vi.mocked(fetchSettings).mockResolvedValue({ ...settings, recordingDirectory: 'old' });
  const requests = [load(), load()];
  await Promise.resolve();
  setSettings(settings);
  await Promise.all(requests);
  expect(fetchSettings).toHaveBeenCalledOnce();
  expect(useSettingsStore.getState()).toMatchObject({ settings, loading: false });
});

it('isolates late replies from a restarted service on the same port', async () => {
  const { fetchStatus } = useServiceStore.getState();
  const { load } = useSettingsStore.getState();
  connect('first');
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(fetchServiceStatus).mockImplementationOnce(async () => {
    await wait;
    return { ...status, setupCompleted: false };
  }).mockResolvedValue(status);
  vi.mocked(fetchSettings).mockImplementationOnce(async () => {
    await wait;
    return { ...settings, recordingDirectory: 'stale' };
  }).mockResolvedValue(settings);
  const late = Promise.all([fetchStatus(), load()]);
  await Promise.resolve();
  connect('second');
  await Promise.all([fetchStatus(), load()]);
  release();
  await late;
  expect(useServiceStore.getState()).toMatchObject({ status, loading: false });
  expect(useSettingsStore.getState()).toMatchObject({ settings, loading: false });
});
