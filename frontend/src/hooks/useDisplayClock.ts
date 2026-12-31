import { useCallback, useState, useSyncExternalStore } from 'react';
import { scheduleStoreSubscription } from '../stores/createStore';

// A single UI clock replaces one interval per room card. It is paused whenever
// the document is hidden, so background recording work never keeps WebView
// rendering timers alive.
let value = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  value = Date.now();
  for (const listener of listeners) listener();
}

function updateTimer(): void {
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  if (listeners.size > 0 && visible && !timer) timer = setInterval(emit, 1_000);
  if ((!visible || listeners.size === 0) && timer) {
    clearInterval(timer);
    timer = null;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    updateTimer();
    if (document.visibilityState === 'visible') emit();
  });
}

function subscribe(listener: () => void): () => void {
  if (!listeners.size) value = Date.now();
  listeners.add(listener);
  updateTimer();
  return () => {
    listeners.delete(listener);
    updateTimer();
  };
}

const noopSubscribe = () => () => undefined;
const scheduledSubscribe = scheduleStoreSubscription<number>((listener) =>
  subscribe(() => listener(value, value)));

/** Timestamp updates once per second only while this element is visible. */
export function useDisplayClock(active: boolean): number {
  return useSyncExternalStore(active ? scheduledSubscribe : noopSubscribe, () => value, () => value);
}

/** React compares the rendered text, so minute/hour labels skip unchanged ticks. */
export function useDisplayText(active: boolean, format: (now: number) => string): string {
  // The shared clock may have been idle since the previous page. Avoid
  // animating from that stale time on the very first paint.
  const [mountedAt] = useState(Date.now);
  const read = () => format(active && !listeners.size ? mountedAt : value);
  return useSyncExternalStore(active ? scheduledSubscribe : noopSubscribe, read, read);
}

const visibilityListeners = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

/** One observer tracks all mounted stats. React 19 runs the ref cleanup on detach. */
export function useElementVisible<T extends Element>(): [(node: T | null) => void, boolean] {
  const [visible, setVisible] = useState(true);
  const ref = useCallback((node: T | null) => {
    if (!node || typeof IntersectionObserver === 'undefined') return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) visibilityListeners.get(entry.target)?.(entry.isIntersecting);
    });
    visibilityListeners.set(node, setVisible);
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      visibilityListeners.delete(node);
      if (!visibilityListeners.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  }, []);
  return [ref, visible];
}
