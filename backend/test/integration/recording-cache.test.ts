import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { buildServices } from "../../src/core/services.js";

describe("recording cache settings", () => {
  let temporary: string;
  let directory: string;
  let services: ReturnType<typeof buildServices>;
  let app: ReturnType<typeof buildApp>["app"];

  beforeEach(async () => {
    temporary = await mkdtemp(path.join(os.tmpdir(), "recording-cache-"));
    directory = path.join(temporary, "recordings");
    await mkdir(directory);
    services = buildServices({ dbPath: ":memory:" });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: directory,
    });
    ({ app } = buildApp(services));
  });

  afterEach(async () => {
    await app.close();
    await rm(temporary, { recursive: true, force: true });
  });

  async function file(relative: string, content = "cache") {
    const target = path.join(directory, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    return target;
  }

  function recording(relative: string, active = false) {
    let room = services.rooms.list()[0];
    room ??= services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/987",
      displayName: "room",
    });
    const row = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: room.platform,
      streamSessionId: null,
      streamTitle: relative,
    });
    services.recordings.update(row.id, {
      state: active ? "processing" : "completed",
      filePath: path.join(directory, relative),
    });
    return row.id;
  }

  function request(
    method: "GET" | "POST" | "PUT",
    suffix: string,
    payload?: Record<string, unknown>,
  ) {
    return app.inject({
      method,
      url: `/api/v1/settings${suffix}`,
      headers: { host: "127.0.0.1:43120" },
      ...(payload && { payload }),
    });
  }

  async function scan() {
    const response = await request("POST", "/recording-cache/scan");
    expect(response.statusCode).toBe(200);
    return response.json<{
      id: string;
      total: number;
      groups: { id: number; reason: string; paths: string[]; status: string }[];
      usage: Record<string, Record<string, { files: number; bytes: number }>>;
    }>();
  }

  it("preserves live and legacy associations and clears only explicitly selected files", async () => {
    const hidden = await file("bilibili/room/.danmaku/moved.danmaku.jsonl");
    const gaps = await file(
      "bilibili/room/.danmaku/moved.danmaku.jsonl.gaps.json",
    );
    const legacy = await file("bilibili/room/old.danmaku.jsonl");
    const markers = await file("bilibili/room/.cache/moved.flv.markers.json");
    const index = await file(
      "bilibili/room/.cache/deleted.flv.seekindex.jsonl",
    );
    await file("bilibili/room/.cache/active.flv.markers.json");
    await file("bilibili/room/existing.MP4");
    await file("bilibili/room/.danmaku/existing.danmaku.jsonl");
    const temporaryGaps = await file(
      "bilibili/room/.danmaku/incomplete.danmaku.jsonl.gaps.json.part",
    );
    await file("bilibili/room/.danmaku/incomplete.danmaku.jsonl");
    const keptMarkers = await file("bilibili/room/标签/moved.flv.markers.json");
    const unrelated = await file("bilibili/room/.cache/unknown.json");
    recording("bilibili/room/moved.flv");
    recording("bilibili/room/active.flv", true);

    const snapshot = await scan();
    expect(snapshot.total).toBe(7);
    expect(snapshot.usage.danmaku?.review).toEqual({ files: 3, bytes: 15 });
    expect(snapshot.usage.seek?.cleanable).toEqual({ files: 1, bytes: 5 });
    expect(
      snapshot.groups.filter((group) => group.status === "keep"),
    ).toHaveLength(3);
    expect(
      snapshot.groups.find((group) => group.paths.length === 2)?.reason,
    ).toContain("历史记录");
    const chosen = snapshot.groups.filter(
      (group) =>
        group.paths.length === 2 ||
        group.paths[0]?.endsWith("old.danmaku.jsonl"),
    );
    const response = await request("POST", "/recording-cache/clean", {
      id: snapshot.id,
      groups: chosen.map(({ id }) => id),
    });
    expect(response.json()).toEqual({
      removed: { files: 3, bytes: 15 },
      skipped: [],
      failed: [],
    });
    for (const target of [hidden, gaps, legacy])
      await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    for (const target of [
      markers,
      index,
      temporaryGaps,
      keptMarkers,
      unrelated,
    ])
      await expect(readFile(target, "utf8")).resolves.toBe("cache");
  });

  it("rechecks replaced files, restored videos, new active tasks and redirected directories", async () => {
    const replaced = await file("one/.cache/replaced.flv.seekindex.jsonl");
    const associated = await file("one/.danmaku/restored.danmaku.jsonl");
    const active = await file("one/.cache/new.flv.markers.json");
    const outside = path.join(
      temporary,
      "outside",
      "deleted.flv.seekindex.jsonl",
    );
    await mkdir(path.dirname(outside));
    await writeFile(outside, "cache");
    await file("two/.cache/deleted.flv.seekindex.jsonl");
    const snapshot = await scan();
    await writeFile(replaced, "replacement");
    await file("one/restored.mkv", "video");
    recording("one/new.flv", true);
    await rm(path.join(directory, "two/.cache"), { recursive: true });
    await symlink(
      path.dirname(outside),
      path.join(directory, "two/.cache"),
      "junction",
    );

    const response = await request("POST", "/recording-cache/clean", {
      id: snapshot.id,
      groups: snapshot.groups.map(({ id }) => id),
    });
    expect(response.json()).toMatchObject({
      removed: { files: 0, bytes: 0 },
      skipped: expect.arrayContaining(
        [
          "one/.cache/replaced.flv.seekindex.jsonl",
          "one/.danmaku/restored.danmaku.jsonl",
          "one/.cache/new.flv.markers.json",
          "two/.cache/deleted.flv.seekindex.jsonl",
        ].map((file) => path.normalize(file)),
      ),
    });
    for (const target of [associated, active, outside])
      await expect(readFile(target, "utf8")).resolves.toBe("cache");
    await expect(readFile(replaced, "utf8")).resolves.toBe("replacement");
  });

  it("invalidates old paths and pages through a scan across the 100-record history boundary", async () => {
    const oldFile = await file("room/.danmaku/previous.danmaku.jsonl");
    recording("room/previous.flv");
    for (let index = 0; index < 120; index++)
      recording(`room/history-${index}.flv`);
    for (let index = 0; index < 32; index++)
      await file(`room/.cache/deleted-${index}.flv.seekindex.jsonl`);

    const previous = await scan();
    const review = await request(
      "GET",
      `/recording-cache?id=${previous.id}&status=review`,
    );
    expect(review.json().groups[0].reason).toContain("历史记录");
    const lastPage = await request(
      "GET",
      `/recording-cache?id=${previous.id}&page=2&status=cleanable`,
    );
    expect(lastPage.json()).toMatchObject({
      total: 32,
      groups: [expect.anything(), expect.anything()],
    });

    const newDirectory = path.join(temporary, "new");
    await mkdir(newDirectory);
    expect(
      (await request("PUT", "", { recordingDirectory: newDirectory }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await request("POST", "/recording-cache/clean", {
          id: previous.id,
          groups: [0],
        })
      ).statusCode,
    ).toBe(409);
    expect((await scan()).total).toBe(0);
    await expect(readFile(oldFile, "utf8")).resolves.toBe("cache");
  });

  it("selects all eligible groups across pages and preserves excluded and protected files", async () => {
    const indexFiles = await Promise.all(
      Array.from({ length: 102 }, (_, index) =>
        file(`room/.cache/deleted-${index}.flv.seekindex.jsonl`),
      ),
    );
    const reviewFile = await file("room/.cache/moved.flv.markers.json");
    await file("room/protected.flv");
    const protectedFile = await file(
      "room/.cache/protected.flv.seekindex.jsonl",
    );
    const snapshot = await scan();
    expect(snapshot).not.toHaveProperty("scannedAt");

    const firstPage = await request(
      "GET",
      `/recording-cache?id=${snapshot.id}&status=cleanable`,
    );
    const { groups, selectable } = firstPage.json<
      typeof snapshot & {
        selectable: { groups: number; files: number; bytes: number };
      }
    >();
    expect(groups).toHaveLength(30);
    expect(selectable).toEqual({ groups: 102, files: 102, bytes: 510 });
    const excluded = groups[0]!;
    const excludedFile = path.join(directory, excluded.paths[0]!);

    const filtered = await request("POST", "/recording-cache/clean", {
      id: snapshot.id,
      all: "cleanable",
      except: [excluded.id],
    });
    expect(filtered.json()).toEqual({
      removed: { files: 101, bytes: 505 },
      skipped: [],
      failed: [],
    });
    for (const target of [excludedFile, reviewFile, protectedFile])
      await expect(readFile(target, "utf8")).resolves.toBe("cache");
    await expect(
      readFile(indexFiles.find((target) => target !== excludedFile)!),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const remaining = await scan();
    const unfiltered = await request("POST", "/recording-cache/clean", {
      id: remaining.id,
      all: "all",
      except: [],
    });
    expect(unfiltered.json().removed).toEqual({ files: 2, bytes: 10 });
    await expect(readFile(protectedFile, "utf8")).resolves.toBe("cache");
  });
});
