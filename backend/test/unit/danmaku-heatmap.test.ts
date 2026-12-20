import { appendFile, mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { DanmakuStore } from "../../src/danmaku/store.js";

it("counts complete playable rows once across range reads, concurrent updates and replacement", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lr-heat-"));
  try {
    const store = await DanmakuStore.open(path.join(dir, "a.flv"));
    await store.close();
    const file = store.filePath;
    const row = (tMs: number | null, flags = {}) => JSON.stringify({ id: String(tMs), tMs, text: "x", ...flags });
    const empty = await store.readHeatmap();
    expect(empty.counts).toEqual([]);
    await writeFile(file, [row(999), row(1000), row(null), "bad", row(0, { beforeRecording: true }),
      row(100, { unmappable: true }), row(1200)].join("\n"));
    const range = await store.readRange(0, 5000);
    expect(range.messages.map(m => m.tMs)).toEqual([999, 1000]);
    const first = await store.readHeatmap();
    expect(first.counts).toEqual([[0, 1], [1, 1]]);
    await appendFile(file, "\n" + row(500) + "\n");
    const pages = await Promise.all(Array.from({ length: 5 }, () => store.readHeatmap(first.version)));
    for (const page of pages) expect(page).toEqual({ reset: false, version: pages[0]!.version, counts: [[1, 2], [0, 2]] });
    expect((await store.readHeatmap(pages[0]!.version)).counts).toEqual([]);
    expect((await store.readRange(0, 5000)).messages).toHaveLength(4);
    await writeFile(file, row(2000) + "\n");
    expect(await store.readHeatmap(first.version)).toMatchObject({ reset: true, counts: [[2, 1]] });
    await rename(file, file + ".old");
    await writeFile(file, row(3000) + "\n");
    expect((await store.readHeatmap()).counts).toEqual([[3, 1]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
