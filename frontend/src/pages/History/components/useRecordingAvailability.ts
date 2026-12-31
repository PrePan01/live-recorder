import { useEffect, useMemo, useState } from "react";
import {
  checkRecordingFiles,
  invalidateVolumes,
  type FileCheck as Check,
  type HistorySource,
} from "../../../api/recordingAvailability";
import { detectBridge } from "../../../bridge/nativeBridge";
import { resolveAvailability } from "../../../utils/recording/availability";

type Row = { id: string; state: string; filePath: string | null };

type Reason = "device" | "focus" | "refresh";
const listeners = new Set<(reason: Reason) => void>();
let windowHidden = false;
let stop: (() => void) | undefined;

function refreshAvailability() {
  for (const invalidate of listeners) invalidate("refresh");
}

// One native listener even when many groups are expanded. A late subscription
// must be released if the page was closed while the module was loading.
function subscribeAvailability(invalidate: (reason: Reason) => void) {
  listeners.add(invalidate);
  if (listeners.size === 1) {
    const bridge = detectBridge();
    const focus = () => {
      for (const listener of listeners) listener("focus");
    };
    let deviceTimer: number | undefined;
    const changed = () => {
      if (disposed) return;
      for (const listener of listeners) listener("device");
      window.clearTimeout(deviceTimer);
      deviceTimer = window.setTimeout(() => {
        void invalidateVolumes()
          .catch(() => {})
          .finally(() => {
            if (!disposed) refreshAvailability();
          });
      }, 180);
    };
    const visibility = bridge.onWindowVisibility((visible) => {
      if (windowHidden === !visible) return;
      windowHidden = !visible;
      refreshAvailability();
    });
    let disposed = false;
    let off: (() => void) | undefined;
    if (bridge.isDesktop) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) => listen("storage:changed", changed))
        .then((release) => {
          if (disposed) release();
          else off = release;
        })
        .catch(() => {
          /* Focus and visibility checks still work. */
        });
    }
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", refreshAvailability);
    stop = () => {
      disposed = true;
      window.clearTimeout(deviceTimer);
      windowHidden = false;
      visibility();
      off?.();
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", refreshAvailability);
    };
  }
  return () => {
    listeners.delete(invalidate);
    if (!listeners.size) {
      stop?.();
      stop = undefined;
    }
  };
}

export function useRecordingAvailability<T extends Row>(
  rows: T[] | undefined,
  hidden: boolean,
  source: HistorySource = "recordings",
) {
  // Progress updates on active jobs must not trigger another disk scan.
  const key = useMemo(
    () =>
      hidden
        ? ""
        : JSON.stringify(
            rows
              ?.filter((r) => r.state === "completed")
              .map((r) => [r.id, r.filePath]) ?? [],
          ),
    [rows, hidden],
  );
  const [checks, setChecks] = useState<Map<string, Check>>(new Map());
  const [scannedKey, setScannedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!key || key === "[]") return;
    const paths = new Map(JSON.parse(key) as [string, string | null][]);
    const ids = [...paths.keys()];
    let timer: number;
    let request: AbortController | undefined;
    let retry = false;
    let lastChecked = 0;
    const scan = async () => {
      const controller = new AbortController();
      request = controller;
      let items: Check[] = [];
      try {
        items = (await checkRecordingFiles(source, { ids }, controller.signal))
          .items;
      } catch {
        // Never turn a transport failure into evidence of file deletion.
      }
      if (controller.signal.aborted) return;
      // A previous check may already have resolved a new mount.
      items = items.map((item) => {
        const path = paths.get(item.id);
        if (path && item.file && path !== item.file)
          return {
            ...item,
            file: path,
            relocated: item.relocated ?? item.file,
          };
        return item;
      });
      lastChecked = Date.now();
      const next = new Map(items.map((item) => [item.id, item]));
      setChecks((previous) =>
        previous.size === next.size &&
        items.every((item) => {
          const old = previous.get(item.id);
          return (
            old?.file === item.file &&
            old.status === item.status &&
            old.relocated === item.relocated &&
            old.recordOnly === item.recordOnly
          );
        })
          ? previous
          : next,
      );
      setScannedKey(key);
      const transient =
        items.length === 0 ||
        items.some(
          (item) => item.status === "unknown" || item.status === "offline",
        );
      timer = window.setTimeout(scan, transient && !retry ? 2500 : 60000);
      retry = transient;
    };
    const invalidate = (reason: Reason) => {
      if (reason === "focus" && Date.now() - lastChecked < 2000) return;
      window.clearTimeout(timer);
      request?.abort();
      retry = false;
      if (reason === "device") {
        setChecks(new Map());
        setScannedKey(null);
        return;
      }
      if (!document.hidden && !windowHidden)
        timer = window.setTimeout(scan, 250);
    };
    const unsubscribe = subscribeAvailability(invalidate);
    if (!document.hidden && !windowHidden) timer = window.setTimeout(scan, 50);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      request?.abort();
    };
  }, [key, source]);

  const pending = scannedKey !== key;
  // Preserve reference equality for untouched cells on live progress updates.
  const decorate = useMemo(
    () => decorateRows<T>(checks, pending),
    [checks, pending],
  );
  return useMemo(
    () => (hidden ? rows : rows?.map(decorate)),
    [rows, hidden, decorate],
  );
}

function decorateRows<T extends Row>(
  checks: Map<string, Check>,
  pending: boolean,
) {
  const cache = new WeakMap<T, T>();
  return (row: T) => {
    if (row.state !== "completed") return row;
    const cached = cache.get(row);
    if (cached) return cached;
    const resolved = resolveAvailability(
      checks.get(row.id),
      row.filePath,
      pending,
    );
    const result = {
      ...row,
      availability: resolved.availability,
      filePath: resolved.relocated ?? row.filePath,
      recordOnly: resolved.recordOnly,
    };
    cache.set(row, result);
    return result;
  };
}
