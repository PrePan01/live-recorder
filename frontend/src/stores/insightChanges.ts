// A null set requests reconciliation after reconnect, import or reset.
type Listener = (ids: string[] | null) => void;
const listeners = new Set<Listener>();

export function onInsightChange(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyInsightChange(ids: string[] | null) {
  for (const listener of listeners) listener(ids);
}
