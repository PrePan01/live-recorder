/** Lazy pages and page content share their loaders with sidebar intent prefetch. */
const loaders = {
  '/rooms': () => import('../pages/Rooms/components/RoomList'),
  '/history': () => import('../pages/History/components/RoomRecordingHistory'),
  '/settings': () => import('../pages/Settings'),
  '/recovery': () => import('../pages/Recovery'),
  '/stats': () => import('../pages/Stats'),
  '/wall': () => import('../pages/Wall'),
} as const;

export type LazyRoutePath = keyof typeof loaders;
export const IDLE_PRELOAD_PATHS = [
  '/rooms',
  '/history',
  '/settings',
  '/recovery',
  '/wall',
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
