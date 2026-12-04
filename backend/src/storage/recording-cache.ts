import { randomUUID } from "node:crypto";
import {
  lstatSync,
  realpathSync,
  unlinkSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  DANMAKU_DIRECTORY,
  DANMAKU_GAPS_SUFFIX,
  DANMAKU_SUFFIX,
} from "../danmaku/store.js";
import { listRecordingBufferTargets } from "../recorder/buffered-writer.js";
import { AppError } from "../types/error.js";
import {
  KEPT_MARKER_DIRECTORY,
  MARKER_SUFFIX,
  RECORDING_CACHE_DIRECTORY,
} from "./recording-markers.js";
import { SEEK_INDEX_SUFFIX } from "./seek-index.js";

type Kind = "danmaku" | "markers" | "seek";
type Status = "keep" | "cleanable" | "review";
type SelectableStatus = Exclude<Status, "keep">;
type CleanSelection =
  { groups: number[] } | { all: SelectableStatus | "all"; except: number[] };
type Usage = { files: number; bytes: number };
type Reference = { file_path: string; active: number };
type Member = { file: string; stat: BigIntStats };
type Group = Usage & {
  id: number;
  kind: Kind;
  status: Status;
  reason: string;
  paths: string[];
};
type Candidate = {
  group: Group;
  room: string;
  stem: string;
  parent: string;
  name: string;
  members: Member[];
  hasTemp: boolean;
};
type Root = { configured: string; resolved: string; stat: BigIntStats };
type Scan = {
  id: string;
  root: Root;
  candidates: Candidate[];
  byStatus: Map<Status, Candidate[]>;
  usage: Record<Kind, Record<Status, Usage>>;
  unreadableDirectories: number;
};

const MEDIA = /\.(?:flv|mp4|mkv|ts|webm|mov|m4v|avi)$/i;
const PAGE_SIZE = 30;
const MANUAL_SELECTION_LIMIT = 100;
const VERIFY_BATCH_SIZE = 8;
const selectableStatuses = ["cleanable", "review"] as const;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function stemKey(file: string): string {
  return file.normalize("NFC").toLowerCase();
}

function mediaStems(names: string[]): Set<string> {
  // A media symlink, or even a directory occupying the expected path, makes the association uncertain.
  return new Set(
    names
      .filter((name) => MEDIA.test(name))
      .map((name) => stemKey(name.replace(MEDIA, ""))),
  );
}

function identity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return (
    identity(a, b) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function usageByStatus(): Record<Status, Usage> {
  return {
    keep: { files: 0, bytes: 0 },
    cleanable: { files: 0, bytes: 0 },
    review: { files: 0, bytes: 0 },
  };
}

function emptyUsage(): Scan["usage"] {
  return {
    danmaku: usageByStatus(),
    markers: usageByStatus(),
    seek: usageByStatus(),
  };
}

function cacheName(
  directory: string,
  name: string,
): { kind: Kind; name: string; stem: string } | null {
  if (directory !== RECORDING_CACHE_DIRECTORY) {
    const suffix = name.endsWith(DANMAKU_SUFFIX + DANMAKU_GAPS_SUFFIX)
      ? DANMAKU_SUFFIX + DANMAKU_GAPS_SUFFIX
      : DANMAKU_SUFFIX;
    if (name.endsWith(suffix) && name.length > suffix.length)
      return {
        kind: "danmaku",
        name: name.slice(0, -suffix.length),
        stem: name.slice(0, -suffix.length),
      };
    return null;
  }
  const kind = name.endsWith(MARKER_SUFFIX)
    ? "markers"
    : name.endsWith(SEEK_INDEX_SUFFIX)
      ? "seek"
      : null;
  if (!kind) return null;
  const video = name.slice(
    0,
    -(kind === "markers" ? MARKER_SUFFIX.length : SEEK_INDEX_SUFFIX.length),
  );
  if (!MEDIA.test(video)) return null;
  return { kind, name: video, stem: video.replace(MEDIA, "") };
}

function present(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export class RecordingCache {
  private latest: Scan | undefined;
  private working = false;

  constructor(
    private readonly dependencies: {
      directory: () => string;
      references: (activeOnly: boolean) => Reference[];
      bufferDirectory: string;
      fileMutationInProgress: () => boolean;
    },
  ) {}

  invalidateIfDirectoryChanged(): void {
    if (
      this.latest &&
      this.latest.root.configured !== this.dependencies.directory()
    )
      this.latest = undefined;
  }

  private async root(): Promise<Root> {
    const configured = this.dependencies.directory();
    try {
      if (!configured.trim()) throw new Error();
      const resolved = await realpath(configured);
      const stat = await lstat(resolved, { bigint: true });
      if (!stat.isDirectory()) throw new Error();
      return { configured, resolved, stat };
    } catch {
      throw new AppError(
        "RECORDING_DIRECTORY_INVALID",
        "录像保存路径不可访问，请检查目录后重新扫描。",
      );
    }
  }

  private rootIsCurrent(root: Root): boolean {
    try {
      return (
        root.configured === this.dependencies.directory() &&
        realpathSync(root.configured) === root.resolved &&
        identity(root.stat, lstatSync(root.resolved, { bigint: true }))
      );
    } catch {
      return false;
    }
  }

  private referenceKey(root: Root, file: string): string | undefined {
    const absolute = path.resolve(file);
    const configured = path.resolve(root.configured);
    if (inside(root.resolved, absolute))
      return stemKey(path.relative(root.resolved, absolute).replace(MEDIA, ""));
    if (inside(configured, absolute))
      return stemKey(path.relative(configured, absolute).replace(MEDIA, ""));
    return undefined;
  }

  private async referenceMap(
    root: Root,
    activeOnly: boolean,
  ): Promise<Map<string, boolean>> {
    const refs = new Map<string, boolean>();
    for (const { file_path, active } of this.dependencies.references(
      activeOnly,
    )) {
      const key = this.referenceKey(root, file_path);
      if (key !== undefined)
        refs.set(key, Boolean(active) || refs.get(key) === true);
    }
    for (const { target } of await listRecordingBufferTargets(
      this.dependencies.bufferDirectory,
    )) {
      const key = this.referenceKey(root, target);
      if (key !== undefined) refs.set(key, true);
    }
    return refs;
  }

  async scan() {
    if (this.working)
      throw new AppError("DIAGNOSTIC_CONFLICT", "正在扫描或清理，请稍后重试。");
    this.working = true;
    this.latest = undefined;
    try {
      const root = await this.root();
      const candidates: Candidate[] = [];
      const media = new Map<string, Set<string>>();
      let unreadableDirectories = 0;
      const bufferDirectory = await realpath(
        this.dependencies.bufferDirectory,
      ).catch(() => path.resolve(this.dependencies.bufferDirectory));
      const directories = [root.resolved];
      while (directories.length) {
        const room = directories.pop()!;
        let entries: Dirent[];
        try {
          entries = await readdir(room, { withFileTypes: true });
        } catch {
          if (room === root.resolved)
            throw new AppError(
              "RECORDING_DIRECTORY_INVALID",
              "无法读取录像保存路径。",
            );
          unreadableDirectories++;
          continue;
        }
        const start = candidates.length;
        if (!(await this.collect(candidates, room, room, "", entries)))
          unreadableDirectories++;
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const directory = path.join(room, entry.name);
          if (
            directory === bufferDirectory ||
            entry.name === KEPT_MARKER_DIRECTORY
          )
            continue;
          if (
            entry.name === DANMAKU_DIRECTORY ||
            entry.name === RECORDING_CACHE_DIRECTORY
          ) {
            try {
              const nested = await readdir(directory, { withFileTypes: true });
              if (
                !(await this.collect(
                  candidates,
                  room,
                  directory,
                  entry.name,
                  nested,
                ))
              )
                unreadableDirectories++;
            } catch {
              unreadableDirectories++;
            }
          } else if (!entry.name.startsWith(".")) {
            directories.push(directory);
          }
        }
        if (candidates.length > start)
          media.set(room, mediaStems(entries.map(({ name }) => name)));
      }

      const refs = candidates.length
        ? await this.referenceMap(root, false)
        : new Map<string, boolean>();
      if (!this.rootIsCurrent(root)) throw this.stale();
      const usage = emptyUsage();
      const byStatus = new Map<Status, Candidate[]>([
        ["keep", []],
        ["cleanable", []],
        ["review", []],
      ]);
      for (const candidate of candidates) {
        const { group, room, stem, members, hasTemp } = candidate;
        const referenced = refs.get(
          stemKey(path.relative(root.resolved, path.join(room, stem))),
        );
        group.paths = members.map(({ file }) =>
          path.relative(root.resolved, file),
        );
        if (referenced === true) {
          group.status = "keep";
          group.reason = "录制、后处理或恢复仍可能使用";
        } else if (media.get(room)?.has(stemKey(stem))) {
          group.status = "keep";
          group.reason = "同目录仍有同名录像";
        } else if (hasTemp) {
          group.status = "keep";
          group.reason = "文件正在写入或尚未归位";
        } else {
          group.status = group.kind === "seek" ? "cleanable" : "review";
          group.reason = `同目录找不到对应录像${referenced === false ? "，但历史记录中存在" : ""}`;
        }
        byStatus.get(group.status)!.push(candidate);
        usage[group.kind][group.status].files += group.files;
        usage[group.kind][group.status].bytes += group.bytes;
      }
      this.latest = {
        id: randomUUID(),
        root,
        candidates,
        byStatus,
        usage,
        unreadableDirectories,
      };
      return this.page(this.latest.id, 1);
    } finally {
      this.working = false;
    }
  }

  private async collect(
    candidates: Candidate[],
    room: string,
    parent: string,
    directory: string,
    entries: Dirent[],
  ): Promise<boolean> {
    const groups = new Map<string, Candidate>();
    const temp = new Set(
      entries
        .filter(({ name }) => name.endsWith(DANMAKU_GAPS_SUFFIX + ".part"))
        .map(({ name }) => name),
    );
    let complete = true;
    const files = entries.flatMap((entry) => {
      if (!entry.isFile()) return [];
      const parsed = cacheName(directory, entry.name);
      return parsed ? [{ parsed, file: path.join(parent, entry.name) }] : [];
    });
    for (let offset = 0; offset < files.length; offset += 16) {
      const batch = files.slice(offset, offset + 16);
      const found = await Promise.all(
        batch.map(({ file }) =>
          lstat(file, { bigint: true }).catch((error) => {
            if (!missing(error)) complete = false;
            return null;
          }),
        ),
      );
      for (const [index, { parsed, file }] of batch.entries()) {
        const stat = found[index];
        if (!stat?.isFile()) continue;
        const key = `${parsed.kind}:${parsed.name}`;
        let candidate = groups.get(key);
        if (!candidate) {
          candidate = {
            group: {
              id: candidates.length,
              kind: parsed.kind,
              files: 0,
              bytes: 0,
              paths: [],
              status: "keep",
              reason: "",
            },
            parent,
            room,
            name: parsed.name,
            stem: parsed.stem,
            members: [],
            hasTemp:
              parsed.kind === "danmaku" &&
              temp.has(
                parsed.name + DANMAKU_SUFFIX + DANMAKU_GAPS_SUFFIX + ".part",
              ),
          };
          groups.set(key, candidate);
          candidates.push(candidate);
        }
        candidate.members.push({ file, stat });
        candidate.group.files++;
        candidate.group.bytes += Number(stat.size);
      }
    }
    return complete;
  }

  private stale(): AppError {
    return new AppError(
      "DIAGNOSTIC_CONFLICT",
      "扫描结果已失效，请重新扫描当前录像路径。",
    );
  }

  private snapshot(id: string): Scan {
    const scan = this.latest;
    if (!scan || scan.id !== id || !this.rootIsCurrent(scan.root))
      throw this.stale();
    return scan;
  }

  page(id: string, page: number, status?: Status) {
    const scan = this.snapshot(id);
    const items = status ? scan.byStatus.get(status)! : scan.candidates;
    const selectable = { groups: 0, files: 0, bytes: 0 };
    for (const kind of selectableStatuses) {
      if (status && status !== kind) continue;
      selectable.groups += scan.byStatus.get(kind)!.length;
      for (const usage of Object.values(scan.usage)) {
        selectable.files += usage[kind].files;
        selectable.bytes += usage[kind].bytes;
      }
    }
    const offset = (page - 1) * PAGE_SIZE;
    return {
      id: scan.id,
      directory: scan.root.configured,
      usage: scan.usage,
      selectable,
      unreadableDirectories: scan.unreadableDirectories,
      total: items.length,
      pageSize: PAGE_SIZE,
      groups: items.slice(offset, offset + PAGE_SIZE).map(({ group }) => group),
    };
  }

  private selectedCandidates(
    scan: Scan,
    selection: CleanSelection,
  ): Candidate[] {
    if ("all" in selection) {
      if (selection.except.some((value) => !Number.isSafeInteger(value)))
        throw new AppError(
          "CONFIG_INVALID",
          "选中的文件无法清理，请刷新后重试。",
        );
      const excluded = new Set(selection.except);
      const statuses =
        selection.all === "all" ? selectableStatuses : [selection.all];
      return statuses.flatMap((status) =>
        scan.byStatus
          .get(status)!
          .filter(({ group }) => !excluded.has(group.id)),
      );
    }
    const ids = selection.groups;
    if (
      !ids.length ||
      ids.length > MANUAL_SELECTION_LIMIT ||
      ids.some((value) => !Number.isSafeInteger(value))
    )
      throw new AppError("CONFIG_INVALID", "每次请选择 1 至 100 组缓存。");
    return [...new Set(ids)].map((value) => {
      const candidate = scan.candidates[value];
      if (!candidate || candidate.group.status === "keep")
        throw new AppError(
          "CONFIG_INVALID",
          "选中的文件无法清理，请刷新后重试。",
        );
      return candidate;
    });
  }

  async clean(id: string, selection: CleanSelection) {
    if (this.working)
      throw new AppError("DIAGNOSTIC_CONFLICT", "正在扫描或清理，请稍后重试。");
    const scan = this.snapshot(id);
    const candidates = this.selectedCandidates(scan, selection);
    if (!candidates.length)
      throw new AppError("CONFIG_INVALID", "请选择要清理的缓存。");

    this.working = true;
    const result = {
      removed: { files: 0, bytes: 0 },
      skipped: [] as string[],
      failed: [] as string[],
    };
    try {
      const { root } = scan;
      const buffers = await listRecordingBufferTargets(
        this.dependencies.bufferDirectory,
      );
      const protectedKeys = new Set(
        buffers.map(({ target }) => this.referenceKey(root, target)),
      );
      const rooms = new Map<
        string,
        { stat: BigIntStats; media: Set<string> }
      >();
      for (
        let offset = 0;
        offset < candidates.length;
        offset += VERIFY_BATCH_SIZE
      ) {
        const batch = candidates.slice(offset, offset + VERIFY_BATCH_SIZE);
        await Promise.all(
          [...new Set(batch.map(({ room }) => room))].map(async (room) => {
            try {
              const stat = await lstat(room, { bigint: true });
              const previous = rooms.get(room);
              if (previous && unchanged(previous.stat, stat)) return;
              if (!stat.isDirectory()) {
                rooms.delete(room);
                return;
              }
              rooms.set(room, { stat, media: mediaStems(await readdir(room)) });
            } catch {
              rooms.delete(room);
            }
          }),
        );
        const busy =
          this.latest !== scan ||
          !this.rootIsCurrent(root) ||
          this.dependencies.fileMutationInProgress();
        const active = busy
          ? new Set()
          : new Set(
              this.dependencies
                .references(true)
                .map(({ file_path }) => this.referenceKey(root, file_path)),
            );
        for (const { group, room, parent, stem, name, members } of batch) {
          const key = stemKey(
            path.relative(root.resolved, path.join(room, stem)),
          );
          if (busy || active.has(key) || protectedKeys.has(key)) {
            result.skipped.push(...group.paths);
            continue;
          }
          try {
            // Keep this small batch synchronous so recorder and API mutations cannot start
            // between the final checks and unlink. Yield between batches.
            if (
              realpathSync(parent) !== parent ||
              !inside(root.resolved, parent)
            ) {
              result.skipped.push(...group.paths);
              continue;
            }
            const observed = rooms.get(room);
            if (
              !observed ||
              !unchanged(observed.stat, lstatSync(room, { bigint: true }))
            ) {
              result.skipped.push(...group.paths);
              continue;
            }
            const gaps = path.join(
              parent,
              name + DANMAKU_SUFFIX + DANMAKU_GAPS_SUFFIX,
            );
            const danmaku = path.join(parent, name + DANMAKU_SUFFIX);
            const newDanmakuMember =
              group.kind === "danmaku" &&
              (present(gaps + ".part") ||
                [gaps, danmaku].some(
                  (file) =>
                    !members.some((member) => member.file === file) &&
                    present(file),
                ));
            if (
              observed.media.has(stemKey(stem)) ||
              newDanmakuMember ||
              members.some(({ file, stat }) => {
                const current = lstatSync(file, { bigint: true });
                return !current.isFile() || !unchanged(stat, current);
              })
            ) {
              result.skipped.push(...group.paths);
              continue;
            }
          } catch (error) {
            (missing(error) ? result.skipped : result.failed).push(
              ...group.paths,
            );
            continue;
          }
          for (const member of members) {
            try {
              unlinkSync(member.file);
              result.removed.files++;
              result.removed.bytes += Number(member.stat.size);
            } catch (error) {
              (missing(error) ? result.skipped : result.failed).push(
                path.relative(root.resolved, member.file),
              );
            }
          }
          if (parent === room) {
            const observed = rooms.get(room)!;
            try {
              rooms.set(room, {
                ...observed,
                stat: lstatSync(room, { bigint: true }),
              });
            } catch {
              rooms.delete(room);
            }
          }
        }
      }
      return result;
    } finally {
      this.latest = undefined;
      this.working = false;
    }
  }
}
