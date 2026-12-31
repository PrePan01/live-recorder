import { notifyInsightChange } from '../stores/insightChanges';
import { useEffect } from 'react';
import { App } from 'antd';
import { EndpointResolver } from '../api/endpoint';
import { SSE_EVENT_NAMES } from '../types/events';
import type { ServerEvent } from '../types/events';
import type { Room } from '../types/room';
import type { Recording } from '../types/recording';
import type { Alert } from '../types/alert';
import type { Settings } from '../types/settings';
import type { DiskSpace, ServiceStatus } from '../types/service';
import type { Diagnostic } from '../types/diagnostic';
import type { UploadJob } from '../api/openlist';
import type { PipelineArtifact, PipelineRun } from '../types/pipeline';
import type { DanmakuStatus } from '../types/danmaku';
import type { StreamHealth } from '../types/streamHealth';
import { applyServerEvent } from '../stores/applyEvent';
import { bridge, useBootStore } from '../stores/bootStore';
import { useServiceStore } from '../stores/serviceStore';
import { resumeRoomStatus, useRoomStore } from '../stores/roomStore';
import { refreshStreamHealth, useStreamHealthStore } from '../stores/streamHealthStore';
import { refreshWallTask } from '../stores/wallRecordingStore';
import type { WallTask } from '../api/wallRecordings';

const RECONNECT_DELAYS_MS = [5_000, 15_000, 45_000];

/**
 * SSE 契约的 data 是资源本身，而不是 `{ type, resource }` 包装对象。
 * 在此处按事件名补回 store 所需的字段，避免房间新增/删除事件将 undefined
 * 写入 Zustand 后导致页面渲染异常。
 */
function toServerEvent(type: ServerEvent['type'], payload: Record<string, unknown>): ServerEvent {
  switch (type) {
    case 'insights:changed':
      return { type, roomIds: payload.roomIds as string[] | null };
    case 'room:updated':
      return { type, room: payload as unknown as Room };
    case 'desktop:notification':
      return { type, notification: payload as { title: string; body: string } };
    case 'recording:updated':
      return { type, recording: payload as unknown as Recording };
    case 'pipeline:updated':
      return {
        type,
        pipeline: payload as unknown as {
          run: PipelineRun;
          artifacts: PipelineArtifact[];
        },
      };
    case 'recording:deleted':
      return { type, recordingId: (payload as { id: string }).id };
    case 'wall-recording:updated':
      return { type, task: payload as unknown as WallTask };
    case 'alert:created':
    case 'alert:updated':
      return { type, alert: payload as unknown as Alert };
    case 'settings:updated':
      return { type, settings: payload as unknown as Settings };
    case 'service:status':
      return { type, serviceStatus: payload as unknown as ServiceStatus };
    case 'disk:space':
      return { type, disk: payload as unknown as DiskSpace };
    case 'diagnostic:updated':
      return { type, diagnostic: payload as unknown as Diagnostic };
    case 'upload:updated':
      return { type, upload: payload as unknown as UploadJob };
    case 'danmaku:status':
      return { type, status: payload as unknown as DanmakuStatus };
    case 'danmaku:saved':
      return { type, recordingId: (payload as { recordingId: string }).recordingId };
    case 'stream-health':
      return { type, health: payload as unknown as StreamHealth };
    case 'clip-queue:updated':
      return { type };
    case 'storage:updated':
      return { type, storage: payload as { batchId: string | null; status: string } };
  }
}

/** 契约 v1.3：SSE 标准帧（event: 名称 + data: JSON），data 不内嵌 type。 */
export function useSSE() {
  const ready = useBootStore((state) => state.state === 'ready');
  const { message } = App.useApp();
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let applyingSnapshot = false;
    const buffered: Array<{ type: ServerEvent['type']; raw: string }> = [];

    const setConnected = (v: boolean) => useServiceStore.getState().setSseConnected(v);

    const handle = (type: ServerEvent['type'], raw: string) => {
      if (applyingSnapshot) {
        buffered.push({ type, raw });
        return;
      }
      try {
        const payload = JSON.parse(raw) as Record<string, unknown>;
        const event = toServerEvent(type, payload);
        if (event.type === 'desktop:notification') {
          void bridge.notify(event.notification.title, event.notification.body).catch(() => undefined);
        } else {
          applyServerEvent(event);
          if (event.type === 'alert:created' && event.alert.errorCode === 'ROOM_RECORDING_DIRECTORY_FALLBACK') {
            void message.error(event.alert.message);
          }
        }
      } catch {
        /* 忽略坏帧 */
      }
    };

    const connect = () => {
      if (disposed) return;
      es?.close();
      es = new EventSource(`${EndpointResolver.base}/events`);
      es.onopen = () => {
        resumeRoomStatus();
        attempt = 0;
        setConnected(true);
        // Apply an authoritative room/status snapshot first. Events arriving
        // while either request is in flight are retained and then replayed in
        // receive order, so reconnect cannot regress to an older state.
        applyingSnapshot = true;
        void Promise.all([
          // Reconnect requires an authoritative snapshot; navigation cache
          // must never hide state that changed while SSE was disconnected.
          useRoomStore.getState().fetchRooms(true),
          useServiceStore.getState().fetchStatus(),
          refreshStreamHealth(),
          refreshWallTask().catch(() => undefined),
        ]).catch(() => undefined).finally(() => {
          if (disposed) return;
          applyingSnapshot = false;
          notifyInsightChange(null);
          for (const event of buffered.splice(0)) handle(event.type, event.raw);
        });
      };
      for (const name of SSE_EVENT_NAMES) {
        es.addEventListener(name, (msg) => handle(name, (msg as MessageEvent<string>).data));
      }
      es.onerror = () => {
        setConnected(false);
        es?.close();
        es = null;
        if (disposed) return;
        // 无限重连：退避序列循环（5/15/45s），避免 3 次后永久断开导致状态不更新。
        const delay = RECONNECT_DELAYS_MS[attempt % RECONNECT_DELAYS_MS.length];
        timer = setTimeout(connect, delay);
        attempt += 1;
      };
    };

    const resume = () => {
      if (document.visibilityState === 'visible') resumeRoomStatus();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    connect();
    // 基准地址变化（boot 注入实例端口）时重连。
    let lastBase = EndpointResolver.base;
    const unsub = EndpointResolver.subscribe((base) => {
      if (disposed) return;
      if (base === lastBase) return;
      lastBase = base;
      useStreamHealthStore.getState().reset();
      if (timer) clearTimeout(timer);
      attempt = 0;
      connect();
    });
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      if (timer) clearTimeout(timer);
      unsub();
      es?.close();
      setConnected(false);
    };
  }, [ready, message]);
}
