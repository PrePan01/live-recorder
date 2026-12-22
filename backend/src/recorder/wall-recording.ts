import { randomUUID } from "node:crypto";
import { access, mkdir, rename, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { PreviewManager } from "../api/websocket.js";
import type { Services } from "../core/services.js";
import { AppError } from "../types/error.js";
import {
  resolveWallRecordingQuality,
  WALL_RECORDING_RESOLUTIONS,
  type WallRecordingQuality,
} from "../types/settings.js";
import { resolveBin } from "../utils/ffmpeg.js";
import { detectPreviewHwEncoder } from "./hw-encode.js";
import { probeMediaFile } from "./integrity.js";
import {
  WALL_LAYOUTS,
  type WallRecording,
  type WallSnapshot,
  type WallTask,
  type WallWorkerEvent,
  type WallWorkerInput,
} from "./wall-types.js";

const MAX_PENDING_SOURCE_BYTES = 24 * 1024 * 1024;
const SOURCE_RETRY_MS = 2000;

interface Subscription {
  generation: number;
  pending: number;
  retryAt: number;
  release: () => void;
}

interface Session {
  task: WallTask;
  quality: WallRecordingQuality;
  persisted: boolean;
  worker: Worker | null;
  subscriptions: Map<string, Subscription>;
  startingSources: Set<string>;
  connected: Set<string>;
  sourceTimer?: ReturnType<typeof setInterval>;
  stopTimer?: ReturnType<typeof setTimeout>;
  done: Promise<WallTask>;
  resolve: (result: WallTask) => void;
  finishing: boolean;
  stopped: boolean;
}

function temporaryPath(file: string): string {
  return `${file}.partial`;
}

export class WallRecorder {
  private session: Session | null = null;
  private latest: WallTask | null = null;
  private closing = false;
  private generation = 0;
  private recovery: Promise<void> | undefined;
  private deleting = new Set<string>();

  constructor(
    private readonly services: Services,
    private readonly preview: PreviewManager,
  ) {}

  get busy(): boolean {
    return this.session !== null || this.recovery !== undefined;
  }

  get activeTaskId(): string | null {
    return this.session?.task.id ?? null;
  }

  hasSource(roomId: string): boolean {
    return this.session?.subscriptions.has(roomId) ?? false;
  }

  current(): WallTask | null {
    return this.session?.task ?? this.latest;
  }

  private publish(session: Session): void {
    session.task = {
      ...session.task,
      connectedRoomIds: [...session.connected],
    };
    this.services.events.emit({
      type: "wall-recording:updated",
      data: session.task,
    });
  }

  private snapshot(input: unknown): WallSnapshot {
    const body = input as
      (Partial<WallSnapshot> & { audioRoomId?: string | null }) | null;
    if (
      !body ||
      typeof body.grid !== "string" ||
      !Object.hasOwn(WALL_LAYOUTS, body.grid)
    ) {
      throw new AppError("CONFIG_INVALID", "直播墙布局无效");
    }
    const { columns, rows } = WALL_LAYOUTS[body.grid];
    if (
      !Array.isArray(body.slots) ||
      body.slots.length > columns * rows ||
      !Number.isSafeInteger(body.revision) ||
      body.revision! < 0 ||
      body.slots.some(
        (id) => id !== null && (typeof id !== "string" || id.length > 128),
      ) ||
      (body.audioRoomId != null && typeof body.audioRoomId !== "string") ||
      (body.audioGains !== undefined &&
        (body.audioGains === null ||
          typeof body.audioGains !== "object" ||
          Array.isArray(body.audioGains) ||
          Object.keys(body.audioGains).length > columns * rows ||
          Object.values(body.audioGains).some(
            (gain) => !Number.isFinite(gain) || gain < 0 || gain > 1,
          )))
    ) {
      throw new AppError("CONFIG_INVALID", "直播墙槽位或音源无效");
    }
    const slots = Array.from({ length: columns * rows }, (_, i) => {
      const id = body.slots![i];
      return id && this.services.rooms.get(id) ? id : null;
    });
    if (
      body.grid !== "3x1" &&
      new Set(slots.filter(Boolean)).size !== slots.filter(Boolean).length
    ) {
      throw new AppError("CONFIG_INVALID", "当前布局的直播间不能重复");
    }
    const audioGains = Object.fromEntries(
      slots.flatMap((id) => {
        if (!id) return [];
        const gain = body.audioGains
          ? Object.hasOwn(body.audioGains, id)
            ? body.audioGains[id]!
            : 1
          : body.audioRoomId === undefined || body.audioRoomId === id
            ? 1
            : 0;
        return [[id, gain] as const];
      }),
    );
    return { grid: body.grid, slots, revision: body.revision!, audioGains };
  }

  async start(input: unknown): Promise<WallTask> {
    if (
      this.closing ||
      this.session ||
      this.services.resetting ||
      this.services.manager.preparingUpdate
    )
      throw new AppError("DIAGNOSTIC_CONFLICT", "直播墙正在录制或正在收尾");
    const snapshot = this.snapshot(input);
    if (!snapshot.slots.some(Boolean))
      throw new AppError("CONFIG_INVALID", "请先添加直播间");
    const settings = this.services.settings.load();
    if (!settings?.recordingDirectory)
      throw new AppError("CONFIG_INVALID", "请先配置录像目录");
    const quality = resolveWallRecordingQuality(settings.wallRecordingQuality);
    const id = randomUUID();
    const startedAt = this.services.clock.iso();
    const title = `直播墙 ${startedAt.slice(0, 19).replace("T", " ").replaceAll(":", "-")}`;
    const filePath = path.join(
      settings.recordingDirectory,
      "直播墙",
      `${title}-${id.slice(0, 8)}.mp4`,
    );
    let resolve!: Session["resolve"];
    const done = new Promise<WallTask>((finish) => {
      resolve = finish;
    });
    this.services.manager.recordingStarts++;
    const task: WallTask = {
      id,
      title,
      state: "recording",
      startedAt,
      endedAt: null,
      durationMs: 0,
      sizeBytes: 0,
      filePath,
      error: null,
      snapshot,
      connectedRoomIds: [],
    };
    const session: Session = {
      task,
      quality,
      persisted: false,
      worker: null,
      subscriptions: new Map(),
      startingSources: new Set(),
      connected: new Set(),
      done,
      resolve,
      finishing: false,
      stopped: false,
    };
    this.session = session;
    this.services.manager.emitServiceStatus();
    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await access(path.dirname(filePath), constants.W_OK);
      const space = await this.services.diskGuard.inspect(
        settings.recordingDirectory,
      );
      const low =
        space.freeBytes < settings.diskGuard.minFreeBytes ||
        (space.freeBytes * 100) / Math.max(1, space.totalBytes) <
          settings.diskGuard.minFreePercent;
      this.services.events.emit({
        type: "disk:space",
        data: { directory: settings.recordingDirectory, ...space, low },
      });
      if (low)
        throw new AppError("DISK_SPACE_INSUFFICIENT", "录像目录磁盘空间不足");
      const encoder =
        settings.encodingMode === "software"
          ? null
          : await detectPreviewHwEncoder().catch(() => null);
      if (session.stopped)
        throw new AppError("DIAGNOSTIC_CONFLICT", "直播墙录制已停止");
      session.task = { ...session.task, startedAt: this.services.clock.iso() };
      this.services.db
        .prepare(
          "INSERT INTO wall_recordings (id, title, state, startedAt, filePath) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, title, "recording", session.task.startedAt, filePath);
      session.persisted = true;
      const source = import.meta.url.endsWith(".ts");
      const worker = new Worker(
        new URL(
          source ? "./wall-compositor.ts" : "./wall-compositor.js",
          import.meta.url,
        ),
        {
          workerData: {
            bin: resolveBin("ffmpeg"),
            target: temporaryPath(filePath),
            snapshot: session.task.snapshot,
            encoder,
            quality,
          },
          execArgv: source ? ["--import", "tsx"] : [],
        },
      );
      session.worker = worker;
      worker.on("message", (event: WallWorkerEvent) => {
        this.onWorkerEvent(session, event);
      });
      worker.on("error", () => this.finish(session, "后台合成进程异常退出"));
      worker.on("exit", () => this.finish(session, "后台合成进程已退出"));
      this.syncSources(session);
      session.sourceTimer = setInterval(
        () => this.refreshSources(session),
        SOURCE_RETRY_MS,
      );
      this.publish(session);
      return session.task;
    } catch (error) {
      if (session.worker) this.requestStop(session);
      else
        this.finish(
          session,
          error instanceof Error ? error.message : "启动直播墙录制失败",
        );
      await session.done;
      throw error;
    }
  }

  update(id: string, input: unknown): WallTask {
    const session = this.requireSession(id);
    if (session.stopped) return session.task;
    const snapshot = this.snapshot(input);
    if (snapshot.revision <= session.task.snapshot.revision)
      return session.task;
    const previous = session.task.snapshot;
    const resized = previous.grid !== snapshot.grid;
    session.task = { ...session.task, snapshot };
    session.worker?.postMessage({
      type: "layout",
      snapshot,
    } satisfies WallWorkerInput);
    if (
      resized ||
      snapshot.slots.some((id, index) => id !== previous.slots[index])
    )
      this.syncSources(session, resized);
    this.publish(session);
    return session.task;
  }

  async stop(id: string): Promise<WallTask> {
    const session = this.session;
    if (!session && this.latest?.id === id) return this.latest;
    const active = this.requireSession(id);
    this.requestStop(active);
    return active.done;
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.session) {
      this.requestStop(this.session);
      await this.session.done;
    }
    await this.recovery;
  }

  clearRecent(): void {
    this.latest = null;
  }

  private requireSession(id: string): Session {
    if (!this.session || this.session.task.id !== id)
      throw new AppError("RESOURCE_NOT_FOUND", "直播墙录制任务不存在");
    return this.session;
  }

  private requestStop(session: Session): void {
    if (session.stopped) return;
    session.stopped = true;
    session.task = { ...session.task, state: "saving" };
    this.releaseSources(session);
    this.publish(session);
    session.worker?.postMessage({ type: "stop" } satisfies WallWorkerInput);
    if (session.worker) {
      session.stopTimer = setTimeout(() => {
        void session.worker
          ?.terminate()
          .finally(() => this.finish(session, "录制收尾超时"));
      }, 5500);
    }
  }

  private releaseSources(session: Session): void {
    clearInterval(session.sourceTimer);
    for (const subscription of session.subscriptions.values())
      subscription.release();
    session.subscriptions.clear();
  }

  private syncSources(session: Session, resized = false): void {
    if (!session.worker || session.stopped) return;
    const desired = new Set(
      session.task.snapshot.slots.filter((id) => id !== null),
    );
    for (const [key, sub] of session.subscriptions) {
      if (desired.has(key) && !resized) continue;
      sub.release();
      session.subscriptions.delete(key);
      if (desired.has(key)) continue;
      session.connected.delete(key);
      session.worker.postMessage({
        type: "reset",
        key,
        generation: sub.generation,
      } satisfies WallWorkerInput);
    }
    for (const roomId of desired) {
      if (!session.subscriptions.has(roomId)) this.subscribe(session, roomId);
    }
    this.refreshSources(session);
  }

  private subscribe(session: Session, roomId: string): void {
    const worker = session.worker!;
    const sub: Subscription = {
      generation: ++this.generation,
      pending: 0,
      retryAt: 0,
      release: () => {},
    };
    session.subscriptions.set(roomId, sub);
    sub.release = this.preview.subscribeMedia(roomId, {
      ready: () => !session.stopped && performance.now() >= sub.retryAt,
      frame: (chunk) => {
        if (
          session.stopped ||
          performance.now() < sub.retryAt ||
          sub.pending + chunk.length > MAX_PENDING_SOURCE_BYTES
        )
          return false;
        const payload = Uint8Array.from(chunk);
        sub.pending += payload.byteLength;
        worker.postMessage(
          {
            type: "source",
            key: roomId,
            generation: sub.generation,
            chunk: payload,
          } satisfies WallWorkerInput,
          [payload.buffer],
        );
        return true;
      },
      reset: () => {
        if (performance.now() < sub.retryAt) return;
        sub.retryAt = performance.now() + 500;
        worker.postMessage({
          type: "reset",
          key: roomId,
          generation: sub.generation,
        } satisfies WallWorkerInput);
        sub.generation = ++this.generation;
        sub.pending = 0;
      },
    });
  }

  private refreshSources(session: Session): void {
    if (session.stopped) return;
    for (const roomId of session.subscriptions.keys()) {
      const room = this.services.rooms.get(roomId);
      if (
        !room ||
        (room.lastLiveStatus !== "live" && room.monitorState !== "recording") ||
        session.startingSources.has(roomId)
      )
        continue;
      session.startingSources.add(roomId);
      void this.services.manager
        .ensurePreviewStream(roomId)
        .catch(() => {})
        .finally(() => {
          session.startingSources.delete(roomId);
          if (!this.preview.hasClients(roomId))
            void this.services.manager
              .stopPreviewStream(roomId)
              .catch(() => {});
        });
    }
  }

  private onWorkerEvent(session: Session, event: WallWorkerEvent): void {
    if (event.type === "done") {
      this.finish(session, event.error);
      return;
    }
    if (session.stopped || this.session !== session) return;
    if (event.type === "connected") {
      if (event.connected && session.subscriptions.has(event.roomId))
        session.connected.add(event.roomId);
      else session.connected.delete(event.roomId);
      this.publish(session);
      return;
    }
    const sub = session.subscriptions.get(event.key);
    if (!sub || sub.generation !== event.generation) return;
    if (event.type === "ack") {
      sub.pending = Math.max(0, sub.pending - event.bytes);
      return;
    }
    sub.retryAt = performance.now() + SOURCE_RETRY_MS;
    setTimeout(() => {
      if (session.stopped || session.subscriptions.get(event.key) !== sub)
        return;
      // Acquire first so a decoder retry never briefly drops the last upstream owner.
      this.subscribe(session, event.key);
      sub.release();
    }, SOURCE_RETRY_MS).unref();
  }

  private finish(session: Session, reason: string | null): void {
    if (session.finishing) return;
    session.finishing = true;
    session.stopped = true;
    clearTimeout(session.stopTimer);
    this.releaseSources(session);
    if (session.task.state !== "saving") {
      session.task = { ...session.task, state: "saving" };
      this.publish(session);
    }
    const save = session.persisted
      ? this.save(session.task, reason, session.quality)
      : Promise.resolve({
          ...session.task,
          state: "failed" as const,
          filePath: null,
          endedAt: this.services.clock.iso(),
          error: reason,
        });
    void save
      .then((record) => {
        session.task = { ...session.task, ...record, connectedRoomIds: [] };
      })
      .catch(() => {
        session.task = {
          ...session.task,
          state: "failed",
          filePath: null,
          error: "保存直播墙录像失败",
          endedAt: this.services.clock.iso(),
        };
      })
      .finally(() => {
        session.connected.clear();
        this.latest = session.task;
        if (this.session === session) {
          this.session = null;
          this.services.manager.emitServiceStatus();
        }
        this.publish(session);
        session.resolve(session.task);
      });
  }

  private async finalizeFile(
    file: string,
    quality?: WallRecordingQuality,
  ): Promise<{
    state: "completed" | "failed" | "recovery_pending";
    error?: string;
    durationMs?: number;
    sizeBytes?: number;
  }> {
    const temporary = temporaryPath(file);
    try {
      // The final name may already exist if the service stopped between
      // publishing the file and committing its database row.
      const finished = await stat(file).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      const candidate = finished?.size ? file : temporary;
      const info = await stat(candidate);
      const probe = await probeMediaFile<{
        streams?: Array<{ width: number; height: number; duration?: string }>;
      }>(
        candidate,
        [
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height,duration",
        ],
        4500,
      );
      if (probe.outcome !== "ok")
        return probe.outcome === "failed"
          ? { state: "failed", error: probe.detail }
          : { state: "recovery_pending" };
      const stream = probe.data?.streams?.[0];
      const durationMs = Math.round(Number(stream?.duration) * 1000);
      const resolutions = quality
        ? [WALL_RECORDING_RESOLUTIONS[quality]]
        : Object.values(WALL_RECORDING_RESOLUTIONS);
      if (
        !Number.isFinite(durationMs) ||
        durationMs <= 0 ||
        !resolutions.some(
          ({ width, height }) =>
            width === stream?.width && height === stream.height,
        )
      ) {
        return { state: "failed", error: "没有可播放的视频轨道" };
      }
      if (candidate === temporary) await rename(temporary, file);
      return { state: "completed", sizeBytes: info.size, durationMs };
    } catch {
      // A missing directory, unavailable volume, or failed rename is retryable.
      return { state: "recovery_pending" };
    }
  }

  private async save(
    record: WallRecording,
    reason: string | null,
    quality?: WallRecordingQuality,
  ): Promise<WallRecording> {
    const file = record.filePath!;
    const {
      state,
      error,
      durationMs = 0,
      sizeBytes = 0,
    } = await this.finalizeFile(file, quality);
    const result: WallRecording = {
      ...record,
      endedAt: record.endedAt ?? this.services.clock.iso(),
      durationMs,
      sizeBytes,
      state,
      filePath: state === "completed" ? file : null,
      error: error ? [reason, error].filter(Boolean).join(" · ") : reason,
    };
    this.services.db
      .prepare(
        "UPDATE wall_recordings SET state = ?, endedAt = ?, durationMs = ?, sizeBytes = ?, error = ? WHERE id = ?",
      )
      .run(
        result.state,
        result.endedAt,
        durationMs,
        sizeBytes,
        result.error,
        result.id,
      );
    if (state === "completed" && quality) {
      void this.services.recordingFiles.capture(result, true);
    }
    return result;
  }

  recover(): Promise<void> {
    if (this.closing || this.services.resetting)
      return this.recovery ?? Promise.resolve();
    this.recovery ??= (async () => {
      const rows = this.services.db
        .prepare(
          `SELECT * FROM wall_recordings
         WHERE id <> ? AND (state IN ('recording', 'saving', 'recovery_pending')
           OR (state = 'failed' AND error IN ('没有可播放的录像', '上次录制意外中断')))`,
        )
        .all(this.activeTaskId ?? "") as WallRecording[];
      for (const row of rows) {
        if (this.closing || this.deleting.has(row.id)) continue;
        const reason =
          row.state === "recovery_pending" ? row.error : "上次录制意外中断";
        const recovered = await this.save(row, reason).catch(() => null);
        if (
          recovered &&
          this.latest?.id === row.id &&
          this.latest.state !== recovered.state
        ) {
          this.latest = { ...this.latest, ...recovered };
          this.services.events.emit({
            type: "wall-recording:updated",
            data: this.latest,
          });
        }
      }
    })().finally(() => {
      this.recovery = undefined;
    });
    return this.recovery;
  }

  history(
    page: number,
    pageSize: number,
  ): { items: WallRecording[]; total: number } {
    const items = this.services.db
      .prepare(
        "SELECT * FROM wall_recordings WHERE state IN ('completed', 'failed', 'recovery_pending') ORDER BY startedAt DESC LIMIT ? OFFSET ?",
      )
      .all(pageSize, (page - 1) * pageSize) as WallRecording[];
    const { total } = this.services.db
      .prepare(
        "SELECT COUNT(*) AS total FROM wall_recordings WHERE state IN ('completed', 'failed', 'recovery_pending')",
      )
      .get() as { total: number };
    return {
      items: items.map((row) =>
        row.state === "completed" ? row : { ...row, filePath: null },
      ),
      total,
    };
  }

  file(id: string): string {
    const row = this.get(id);
    if (row.state !== "completed" || !row.filePath)
      throw new AppError("RESOURCE_NOT_FOUND", "直播墙录像文件不可用");
    return row.filePath;
  }

  async remove(id: string, recordOnly = false): Promise<void> {
    if (this.deleting.has(id))
      throw new AppError("DIAGNOSTIC_CONFLICT", "直播墙录像正在删除");
    this.deleting.add(id);
    try {
      await this.recovery;
      const row = this.get(id);
      if (row.state === "recording" || row.state === "saving")
        throw new AppError("DIAGNOSTIC_CONFLICT", "直播墙录像仍在录制");
      if(!recordOnly && row.state !== "completed") throw new AppError("DIAGNOSTIC_CONFLICT", "未确认录像文件身份，已保留录像");
      const files=this.services.recordingFiles;
      await files.exclusive(row,true,async()=>{
        if(!recordOnly) await files.mutate(row,true);
        files.assertOwner(row,true);
        this.services.db.prepare("DELETE FROM wall_recordings WHERE id = ?").run(id);
      });
      if (this.latest?.id === id) this.latest = null;
    } finally {
      this.deleting.delete(id);
    }
  }

  private get(id: string): WallRecording {
    const row = this.services.db
      .prepare("SELECT * FROM wall_recordings WHERE id = ?")
      .get(id) as WallRecording | undefined;
    if (!row) throw new AppError("RESOURCE_NOT_FOUND", "直播墙录像不存在");
    return row;
  }
}
