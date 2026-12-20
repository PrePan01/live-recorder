import { randomUUID } from "node:crypto";
import type { DanmakuMessage } from "./types.js";

export interface HeatmapPage {
  version: string;
  reset: boolean;
  counts: [number, number][];
}

/** File-local revisions. Deltas replace whole seconds, including late arrivals. */
export class HeatmapIndex {
  offset = 0;
  private version: string = randomUUID();
  private counts = new Map<number, number>();
  private changes: { from: string; seconds: Set<number> }[] = [];

  add(message: DanmakuMessage | null, changed: Set<number>) {
    if (!message || message.beforeRecording || message.unmappable || message.tMs == null) return;
    const second = Math.floor(message.tMs / 1000);
    this.counts.set(second, (this.counts.get(second) ?? 0) + 1);
    changed.add(second);
  }

  commit(seconds: Set<number>) {
    if (!seconds.size) return;
    if (seconds.size > 256) this.changes = [];
    else {
      this.changes.push({ from: this.version, seconds });
      if (this.changes.length > 64) this.changes.shift();
    }
    this.version = randomUUID();
  }

  read(since?: string): HeatmapPage {
    const version = this.version;
    if (since === version) return { version, reset: false, counts: [] };
    const first = this.changes.findIndex(change => change.from === since);
    if (first < 0) return { version, reset: true, counts: Array.from(this.counts) };
    const seconds = new Set<number>();
    for (const change of this.changes.slice(first)) {
      for (const second of change.seconds) seconds.add(second);
    }
    return { version, reset: false, counts: Array.from(seconds, second => [second, this.counts.get(second)!]) };
  }
}
