import { HeatmapCounts } from "../utils/timeline/danmakuHeatmap";
import { fetchDanmakuHeatmap } from "./danmaku";
import { subscribeDanmakuSaved } from "./danmakuListSession";

export function createHeatmapSession(
  id: string,
  live: boolean,
  publish: (counts: HeatmapCounts) => void,
  fetchPage = fetchDanmakuHeatmap,
) {
  const counts = new HeatmapCounts();
  const controller = new AbortController();
  let version: string | undefined;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  function refresh() {
    if (controller.signal.aborted) return;
    if (running) pending = true;
    else if (!timer) timer = setTimeout(load, 500);
  }

  async function load() {
    timer = undefined;
    running = true;
    try {
      const page = await fetchPage(id, version, controller.signal);
      if (controller.signal.aborted) return;
      failures = 0;
      version = page.version;
      if (page.reset || page.counts.length) {
        counts.apply(page);
        publish(counts);
      }
    } catch {
      failures++;
    } finally {
      running = false;
      if (!controller.signal.aborted) {
        if (failures && (live || failures <= 2)) {
          timer = setTimeout(load, Math.min(15000, failures * 1500));
        } else if (pending) refresh();
      }
      pending = false;
    }
  }

  const unsubscribe = live ? subscribeDanmakuSaved(id, refresh) : undefined;
  void load();
  return {
    refresh,
    close() {
      unsubscribe?.();
      controller.abort();
      clearTimeout(timer);
    },
  };
}
