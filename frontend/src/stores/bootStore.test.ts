import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BootEvent, BootState } from '../types/desktop';
const mock = vi.hoisted(() => ({
  startService: vi.fn(),
  restartService: vi.fn(),
  getDiagnostics: vi.fn(),
  onBootState: vi.fn(),
  onTray: vi.fn(),
  onExistingInstance: vi.fn(),
}));
vi.mock('../bridge/nativeBridge', () => ({ detectBridge: () => mock }));
import { subscribeBridgeEvents, useBootStore } from './bootStore';
import { EndpointResolver } from '../api/endpoint';
const ready: BootEvent = {
  state: 'ready',
  diagnostics: [],
  instance: {
    instanceId: 'test',
    pid: 123,
    port: 43121,
    host: '127.0.0.1',
    baseUrl: 'http://127.0.0.1:43121',
    apiVersion: 'v1',
    startedAt: '',
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  EndpointResolver.reset();
  useBootStore.setState({
    state: 'booting',
    loading: false,
    instance: null,
    diagnostics: [],
  });
  mock.getDiagnostics.mockResolvedValue([]);
  mock.onBootState.mockReturnValue(() => {});
  mock.onTray.mockReturnValue(() => {});
  mock.onExistingInstance.mockReturnValue(() => {});
});
afterEach(() => vi.useRealTimers());
it('coalesces duplicate boot and restart requests during startup', async () => {
  let resolve!: (event: BootEvent) => void;
  mock.startService.mockReturnValue(
    new Promise<BootEvent>((r) => {
      resolve = r;
    }),
  );
  const first = useBootStore.getState().boot();
  await useBootStore.getState().boot();
  await useBootStore.getState().restart();
  expect(mock.startService).toHaveBeenCalledTimes(1);
  expect(mock.restartService).not.toHaveBeenCalled();
  resolve(ready);
  await first;
  expect(useBootStore.getState().state).toBe('ready');
  expect(EndpointResolver.base).toBe('http://127.0.0.1:43121/api/v1');
});
it('observes a slow startup, degrades after the timeout, and recovers on late native success without respawning', async () => {
  let resolve!: (event: BootEvent) => void;
  mock.startService.mockReturnValue(
    new Promise<BootEvent>((r) => {
      resolve = r;
    }),
  );
  const pending = useBootStore.getState().boot();
  // 15s：慢启动提示仍照常出现。
  await vi.advanceTimersByTimeAsync(15_000);
  expect(useBootStore.getState().state).toBe('booting');
  expect(useBootStore.getState().loading).toBe(true);
  expect(useBootStore.getState().slow).toBe(true);
  // 30s 超时上限：降级到可重试错误页，而不是永久停在「加载中」。
  await vi.advanceTimersByTimeAsync(20_000);
  expect(useBootStore.getState().state).toBe('degraded');
  expect(useBootStore.getState().loading).toBe(false);
  expect(mock.startService).toHaveBeenCalledTimes(1);
  expect(mock.restartService).not.toHaveBeenCalled();
  // 原生迟到成功：无人重试时静默补成功，最终无需用户干预。
  resolve(ready);
  await vi.advanceTimersByTimeAsync(0);
  expect(useBootStore.getState().state).toBe('ready');
  expect(EndpointResolver.base).toBe('http://127.0.0.1:43121/api/v1');
  expect(useBootStore.getState().slow).toBe(false);
  await pending;
});
it('preserves detailed backend errors when opening diagnostics', async () => {
  const diagnostics = [
    {
      key: 'service',
      message: '后端退出',
      detail: 'exit code 17: missing module',
    },
  ];
  mock.startService.mockResolvedValue({ state: 'degraded', diagnostics });
  mock.getDiagnostics.mockResolvedValue(diagnostics);
  await useBootStore.getState().boot();
  await useBootStore.getState().refreshDiagnostics();
  expect(useBootStore.getState().diagnostics).toEqual(diagnostics);
});
it('shows installation damage when automatic recovery fails after startup', async () => {
  const off = subscribeBridgeEvents();
  mock.startService.mockResolvedValue(ready);
  await useBootStore.getState().boot();
  expect(EndpointResolver.instanceId).toBe('test');
  const detail = '安装文件损坏，请重新安装\nwrapper.mjs:1';
  mock.getDiagnostics.mockResolvedValue([{ key: 'service', code: 'INSTALLATION_CORRUPTED', status: 'error', message: '本地服务恢复失败', detail }]);
  mock.onBootState.mock.calls[0][0]('degraded');
  await vi.advanceTimersByTimeAsync(0);
  expect(useBootStore.getState().state).toBe('degraded');
  expect(useBootStore.getState().instance).toBeNull();
  expect(EndpointResolver.instanceId).toBeNull();
  expect(useBootStore.getState().diagnostics[0]?.code).toBe('INSTALLATION_CORRUPTED');
  expect(useBootStore.getState().diagnostics[0]?.detail).toBe(detail);
  off();
});
it('does not replace the running workspace when a second app instance is opened', async () => {
  const off = subscribeBridgeEvents();
  useBootStore.setState({ state: 'ready' });
  mock.onExistingInstance.mock.calls[0][0]();
  expect(useBootStore.getState().state).toBe('ready');
  off();
});
it('does not regress ready on a delayed native booting event', async () => {
  const off = subscribeBridgeEvents();
  mock.startService.mockResolvedValue(ready);
  await useBootStore.getState().boot();
  const callback = mock.onBootState.mock.calls[0][0] as (
    state: BootState,
  ) => void;
  callback('booting');
  expect(useBootStore.getState().state).toBe('ready');
  off();
});
it('uses restartService for the tray restart action', async () => {
  const off = subscribeBridgeEvents();
  mock.restartService.mockResolvedValue(ready);
  mock.onTray.mock.calls[0][0]('restart');
  await vi.waitFor(() => expect(useBootStore.getState().loading).toBe(false));
  expect(mock.restartService).toHaveBeenCalledTimes(1);
  expect(mock.startService).not.toHaveBeenCalled();
  off();
});

it('keeps the timeout reason when a slower diagnostic poll reports progress', async () => {
  mock.startService.mockReturnValue(new Promise(() => {}));
  const pending = useBootStore.getState().boot();
  await vi.advanceTimersByTimeAsync(30_001);
  await pending;
  mock.getDiagnostics.mockResolvedValue([{ key: 'health', status: 'warn', message: 'waiting' }]);
  await useBootStore.getState().refreshDiagnostics();
  expect(useBootStore.getState().diagnostics[0].code).toBe('START_TIMEOUT');
});

it('opens tray diagnostics without marking the working service as failed', () => {
  const open = vi.fn();
  const off = subscribeBridgeEvents(open);
  useBootStore.setState({ state: 'ready' });
  mock.onTray.mock.calls[0][0]('diagnostics');
  expect(open).toHaveBeenCalledOnce();
  expect(useBootStore.getState().state).toBe('ready');
  off();
});
