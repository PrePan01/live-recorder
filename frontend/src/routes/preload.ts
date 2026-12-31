// Intent, idle prefetch and rendering share a single attempt. Only modules
// are cached here, never mounted pages, API responses or component state.
export function shareRouteLoader<T>(load: () => Promise<T>) {
  let request: Promise<T> | undefined;
  let resolved: T | undefined;
  function read() {
    request ??= load().then(
      (module) => {
        resolved = module;
        return module;
      },
      (error) => {
        request = undefined;
        throw error;
      },
    );
    return request;
  }
  return Object.assign(read, { peek: () => resolved });
}

/** Lazy pages and page content share their loaders with sidebar intent prefetch. */
const loaders = {
  '/rooms': shareRouteLoader(() => import('../pages/Rooms/components/RoomList')),
  '/history': shareRouteLoader(() => import('../pages/History/components/RoomRecordingHistory')),
  '/settings': shareRouteLoader(() => import('../pages/Settings')),
  '/recovery': shareRouteLoader(() => import('../pages/Recovery')),
  '/stats': shareRouteLoader(() => import('../pages/Stats')),
  '/wall': shareRouteLoader(() => import('../pages/Wall')),
} as const;

export type LazyRoutePath = keyof typeof loaders;
export const IDLE_PRELOAD_PATHS = [
  '/rooms',
  '/history',
  '/settings',
  '/recovery',
  '/wall',
  '/stats',
] as const satisfies readonly LazyRoutePath[];

export function getRouteLoader<Path extends LazyRoutePath>(path: Path) {
  return loaders[path];
}

export const loadPreviewModal = () => import('../components/PreviewModal');

export const idleLoaders = [loadPreviewModal, ...IDLE_PRELOAD_PATHS.map(getRouteLoader)];

/** Share module loading between navigation intent and the committed page. */
export function preloadRoute(path: string): void {
  const loader = loaders[path as LazyRoutePath];
  if (loader) void loader().catch(() => undefined);
}
