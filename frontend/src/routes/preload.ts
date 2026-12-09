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

/** Start loading code as soon as navigation intent is visible, never on click. */
export function preloadRoute(path: string): void {
  const loader = loaders[path as LazyRoutePath];
  if (loader) void loader().catch(() => undefined);
}
