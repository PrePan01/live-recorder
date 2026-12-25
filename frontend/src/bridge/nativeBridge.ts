import type { UpdateState } from '../types/update';
import type {
  AppInstance,
  BootEvent,
  BootState,
  DiagnosticItem,
  DiagnosticEnvironment,
  Health,
} from '../types/desktop';

export interface NativeBridge {
  readonly isDesktop: boolean;
  getUpdateState(): Promise<UpdateState>;
  checkUpdate(): Promise<UpdateState>;
  downloadUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<void>;
  onUpdateState(cb: (state: UpdateState) => void): Promise<() => void>;
  getAppInstance(): Promise<AppInstance | null>;
  getHealth(): Promise<Health | null>;
  startService(): Promise<BootEvent>;
  stopService(): Promise<void>;
  restartService(): Promise<BootEvent>;
  getDiagnostics(): Promise<DiagnosticItem[]>;
  diagnosticEnvironment(): Promise<DiagnosticEnvironment>;
  openDiagnosticDirectory(kind: 'logs' | 'data'): Promise<void>;
  getWindowVisible(): Promise<boolean>;
  getWindowActive(): Promise<boolean>;
  getFloatingRecorderTarget(): Promise<string | null>;
  onFloatingRecorderTarget(cb: (roomId: string | null) => void): () => void;
  showFloatingRecorder(roomId: string, buttonSize: number): Promise<void>;
  hideFloatingRecorder(clearTarget: boolean): Promise<void>;
  setFloatingRecorderSize(buttonSize: number): Promise<void>;
  startDouyinAuthorization(): Promise<void>;
  onDouyinAuthorized(cb: () => void): () => void;
  startXiaohongshuAuthorization(): Promise<void>;
  onXiaohongshuAuthorized(cb: () => void): () => void;
  startYoutubeAuthorization(): Promise<void>;
  onYoutubeAuthorized(cb: () => void): () => void;
  startChineseLiveAuthorization(platform: "douyu" | "huya"): Promise<void>;
  onChineseLiveAuthorized(platform: "douyu" | "huya", cb: () => void): () => void;
  startBilibiliAuthorization(): Promise<void>;
  onBilibiliAuthorized(cb: () => void): () => void;
  quit(): Promise<void>;
  waitForUploads?(instanceId:string,starts:number,failures:number):Promise<void>;
  cancelUploadExit?():Promise<void>;
  notify(title: string, body: string): Promise<void>;
  pickDirectory(): Promise<string | null>;
  openPath(path: string): Promise<void>;
  onBootState(cb: (state: BootState) => void): () => void;
  onTray(cb: (action: 'restart' | 'diagnostics' | 'quit') => void): () => void;
  onExistingInstance(cb: () => void): () => void;
  onWindowVisibility(cb: (visible: boolean) => void): () => void;
  onWindowActive(cb: (active: boolean) => void): () => void;
}

const isTauriRuntime = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function detectBridge(): NativeBridge {
  return isTauriRuntime() ? new TauriBridge() : new BrowserBridge();
}

class TauriBridge implements NativeBridge {
  readonly isDesktop = true;
  getUpdateState(): Promise<UpdateState> { return this.invoke('get_update_state'); }
  checkUpdate(): Promise<UpdateState> { return this.invoke('check_update'); }
  downloadUpdate(): Promise<UpdateState> { return this.invoke('download_update'); }
  installUpdate(): Promise<void> { return this.invoke('install_update'); }
  async onUpdateState(cb: (state: UpdateState) => void): Promise<() => void> {
    const { listen } = await import('@tauri-apps/api/event');
    return listen<UpdateState>('update:state', (event) => cb(event.payload));
  }

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, args);
  }

  async getAppInstance(): Promise<AppInstance | null> {
    try {
      return (await this.invoke<AppInstance | null>('get_app_instance')) ?? null;
    } catch {
      return null;
    }
  }

  async getHealth(): Promise<Health | null> {
    try {
      return (await this.invoke<Health | null>('get_health')) ?? null;
    } catch {
      return null;
    }
  }

  async startService(): Promise<BootEvent> {
    return this.invoke<BootEvent>('start_service');
  }

  async stopService(): Promise<void> {
    await this.invoke<void>('stop_service');
  }

  async restartService(): Promise<BootEvent> {
    return this.invoke<BootEvent>('restart_service');
  }

  diagnosticEnvironment(): Promise<DiagnosticEnvironment> {
    return this.invoke('diagnostic_environment');
  }
  openDiagnosticDirectory(kind: 'logs' | 'data'): Promise<void> {
    return this.invoke('open_diagnostic_directory', { kind });
  }
  async getDiagnostics(): Promise<DiagnosticItem[]> {
    return this.invoke<DiagnosticItem[]>('get_diagnostics');
  }

  async getWindowVisible(): Promise<boolean> {
    try { return await this.invoke<boolean>('get_window_visible'); } catch { return true; }
  }

  async getWindowActive(): Promise<boolean> {
    try {
      return await this.invoke<boolean>('get_window_active');
    } catch {
      return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
    }
  }

  async showFloatingRecorder(roomId: string, buttonSize: number): Promise<void> {
    await this.invoke<void>('show_floating_recorder', { roomId, buttonSize });
  }

  async getFloatingRecorderTarget(): Promise<string | null> {
    const state = await this.invoke<{ targetRoomId: string | null }>('get_floating_recorder_state');
    return state.targetRoomId;
  }

  async hideFloatingRecorder(clearTarget: boolean): Promise<void> {
    await this.invoke<void>('hide_floating_recorder', { clearTarget });
  }

  async setFloatingRecorderSize(buttonSize: number): Promise<void> {
    await this.invoke<void>('set_floating_recorder_size', { buttonSize });
  }

  onFloatingRecorderTarget(cb: (roomId: string | null) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<{ targetRoomId: string | null }>('floating-recorder:target', (event) => {
        if (!disposed) cb(event.payload.targetRoomId);
      });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  async startDouyinAuthorization(): Promise<void> {
    await this.invoke<void>('start_douyin_authorization');
  }

  onDouyinAuthorized(cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>('douyin:authorized', () => { if (!disposed) cb(); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  async startChineseLiveAuthorization(platform: "douyu" | "huya"): Promise<void> {
    await this.invoke<void>('start_chinese_live_authorization', { platform });
  }

  onChineseLiveAuthorized(platform: "douyu" | "huya", cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>(`${platform}:authorized`, () => { if (!disposed) cb(); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  async startBilibiliAuthorization(): Promise<void> {
    await this.invoke<void>('start_bilibili_authorization');
  }

  onBilibiliAuthorized(cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>('bilibili:authorized', () => { if (!disposed) cb(); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  async startXiaohongshuAuthorization(): Promise<void> {
    await this.invoke<void>('start_xiaohongshu_authorization');
  }

  onXiaohongshuAuthorized(cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>('xiaohongshu:authorized', () => { if (!disposed) cb(); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  async startYoutubeAuthorization(): Promise<void> {
    await this.invoke<void>('start_youtube_authorization');
  }

  onYoutubeAuthorized(cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>('youtube:authorized', () => { if (!disposed) cb(); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  waitForUploads(instanceId: string, starts: number, failures: number) {
    return this.invoke<void>('wait_for_uploads', { instanceId, starts, failures });
  }

  cancelUploadExit() {
    return this.invoke<void>('cancel_upload_exit');
  }

  async quit(): Promise<void> {
    await this.invoke<void>('quit_app');
  }

  async notify(title: string, body: string): Promise<void> {
    const { isPermissionGranted, requestPermission, sendNotification } = await import(
      '@tauri-apps/plugin-notification'
    );
    let granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === 'granted';
    if (!granted) throw new Error('系统通知权限未获允许，请在系统设置中开启通知');
    sendNotification({ title, body });
  }

  async pickDirectory(): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({ directory: true, multiple: false });
    return typeof result === 'string' ? result : null;
  }

  async openPath(path: string): Promise<void> {
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(path);
  }

  onBootState(cb: (state: BootState) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<BootState>('boot:state', (e) => { if (!disposed) cb(e.payload); });
      if (disposed) off();
      else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  onTray(cb: (action: 'restart' | 'diagnostics' | 'quit') => void): () => void {
    const disposers: (() => void)[] = [];
    let disposed = false;
    void import('@tauri-apps/api/event').then(({ listen }) => {
      for (const [event, action] of [
        ['tray:restart', 'restart'],
        ['tray:diagnostics', 'diagnostics'],
        ['tray:quit', 'quit'],
      ] as const) {
        void listen<void>(event, () => { if (!disposed) cb(action); }).then((fn) => {
          if (disposed) fn();
          else disposers.push(fn);
        });
      }
    });
    return () => { disposed = true; disposers.forEach((d) => d()); };
  }

  onExistingInstance(cb: () => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<void>('boot:existing-instance', () => { if (!disposed) cb(); });
      if (disposed) off();
      else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  onWindowVisibility(cb: (visible: boolean) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<boolean>('window:visibility', (e) => { if (!disposed) cb(e.payload); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }

  onWindowActive(cb: (active: boolean) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen<boolean>('window:active', (e) => { if (!disposed) cb(e.payload); });
      if (disposed) off(); else unlisten = off;
    });
    return () => { disposed = true; unlisten?.(); };
  }
}

class BrowserBridge implements NativeBridge {
  readonly isDesktop = false;
  async getUpdateState(): Promise<UpdateState> { throw new Error('更新功能仅限桌面客户端'); }
  async checkUpdate(): Promise<UpdateState> { throw new Error('更新功能仅限桌面客户端'); }
  async downloadUpdate(): Promise<UpdateState> { throw new Error('更新功能仅限桌面客户端'); }
  async installUpdate(): Promise<void> { throw new Error('更新功能仅限桌面客户端'); }
  async onUpdateState(_cb: (state: UpdateState) => void): Promise<() => void> { return () => {}; }

  private apiBase(): string {
    return (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://127.0.0.1:43120/api/v1';
  }

  /** 浏览器开发模式：端口随 VITE_API_BASE（dev.mjs 传 dev 端口 43140，默认 43120）。 */
  private devInstance(): AppInstance {
    const base = this.apiBase();
    const match = /https?:\/\/127\.0\.0\.1:(\d+)/.exec(base);
    const port = match ? Number(match[1]) : 43120;
    const baseUrl = `http://127.0.0.1:${port}`;
    return {
      instanceId: 'browser-dev',
      pid: 0,
      host: '127.0.0.1',
      port,
      baseUrl,
      apiVersion: 'v1',
      startedAt: new Date().toISOString(),
    };
  }

  async getAppInstance(): Promise<AppInstance | null> {
    return this.devInstance();
  }

  async getHealth(): Promise<Health | null> {
    try {
      const resp = await fetch(`${this.apiBase()}/health`, { signal: AbortSignal.timeout(2000) });
      if (!resp.ok) return null;
      const body = (await resp.json()) as { serviceStatus?: Health };
      return body.serviceStatus ?? null;
    } catch {
      return null;
    }
  }

  async startService(): Promise<BootEvent> {
    const health = await this.getHealth();
    if (health?.ready) {
      return {
        state: 'ready',
        instance: await this.getAppInstance(),
        diagnostics: [],
      };
    }
    return {
      state: 'degraded',
      instance: null,
      diagnostics: [{ key: 'service', code: 'BROWSER_OFFLINE', status: 'error', message: '本地服务未就绪', detail: '请先启动后端服务' }],
    };
  }

  async stopService(): Promise<void> {
    /* 浏览器开发模式不管理进程 */
  }

  async restartService(): Promise<BootEvent> {
    return this.startService();
  }

  async diagnosticEnvironment(): Promise<DiagnosticEnvironment> {
    return { version: '', os: '浏览器', arch: '' };
  }
  async openDiagnosticDirectory(): Promise<void> {
    throw new Error('打开目录仅限桌面客户端');
  }
  async getDiagnostics(): Promise<DiagnosticItem[]> {
    const health = await this.getHealth();
    if (health?.ready) {
      return [{ key: 'service', message: `本地服务运行中（${health.port}）` }];
    }
    return [{ key: 'service', code: 'BROWSER_OFFLINE', status: 'error', message: '本地服务未就绪', detail: '浏览器模式需先启动后端服务' }];
  }

  async getWindowVisible(): Promise<boolean> { return !document.hidden; }
  async getWindowActive(): Promise<boolean> {
    return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
  }
  async getFloatingRecorderTarget(): Promise<string | null> { return null; }
  onFloatingRecorderTarget(_cb: (roomId: string | null) => void): () => void { return () => {}; }
  async showFloatingRecorder(_roomId: string, _buttonSize: number): Promise<void> { throw new Error('全局录制按钮仅限桌面客户端'); }
  async hideFloatingRecorder(_clearTarget: boolean): Promise<void> { /* browser has no native overlay */ }
  async setFloatingRecorderSize(_buttonSize: number): Promise<void> { /* browser has no native overlay */ }

  async startDouyinAuthorization(): Promise<void> {
    throw new Error('应用内授权仅限桌面客户端');
  }

  onDouyinAuthorized(_cb: () => void): () => void { return () => {}; }

  async startChineseLiveAuthorization(_platform: "douyu" | "huya"): Promise<void> {
    throw new Error('应用内授权仅限桌面客户端');
  }

  onChineseLiveAuthorized(_platform: "douyu" | "huya", _cb: () => void): () => void { return () => {}; }

  async startBilibiliAuthorization(): Promise<void> {
    throw new Error('应用内授权仅限桌面客户端');
  }

  onBilibiliAuthorized(_cb: () => void): () => void { return () => {}; }

  async startXiaohongshuAuthorization(): Promise<void> {
    throw new Error('应用内授权仅限桌面客户端');
  }

  onXiaohongshuAuthorized(_cb: () => void): () => void { return () => {}; }

  async startYoutubeAuthorization(): Promise<void> {
    throw new Error('应用内授权仅限桌面客户端');
  }

  onYoutubeAuthorized(_cb: () => void): () => void { return () => {}; }

  async quit(): Promise<void> {
    /* 浏览器模式忽略 */
  }

  async notify(title: string, body: string): Promise<void> {
    if (!('Notification' in window)) throw new Error('当前浏览器不支持系统通知');
    let permission = Notification.permission;
    if (permission === 'default') permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('通知权限未获允许，请在浏览器设置中开启通知');
    new Notification(title, { body });
  }

  async pickDirectory(): Promise<string | null> {
    return null;
  }

  async openPath(path: string): Promise<void> {
    // 浏览器开发模式：打开本地目录无原生能力，忽略。
    void path;
  }

  onBootState(_cb: (state: BootState) => void): () => void {
    return () => {};
  }

  onTray(_cb: (action: 'restart' | 'diagnostics' | 'quit') => void): () => void {
    return () => {};
  }

  onExistingInstance(_cb: () => void): () => void {
    return () => {};
  }

  onWindowVisibility(_cb: (visible: boolean) => void): () => void { return () => {}; }

  onWindowActive(cb: (active: boolean) => void): () => void {
    const activate = () =>
      cb(!document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()));
    const deactivate = () => cb(false);
    window.addEventListener('focus', activate);
    window.addEventListener('blur', deactivate);
    return () => {
      window.removeEventListener('focus', activate);
      window.removeEventListener('blur', deactivate);
    };
  }
}

declare global {
  interface Window {
    __TAURI__: {
      event: {
        listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void>;
      };
    };
  }
}
