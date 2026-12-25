import type { Room } from './room';
import type { Recording } from './recording';
import type { Alert } from './alert';
import type { Settings } from './settings';
import type { DiskSpace, ServiceStatus } from './service';
import type { Diagnostic } from './diagnostic';
import type { UploadJob } from '../api/openlist';
import type { PipelineArtifact, PipelineRun } from './pipeline';
import type { DanmakuStatus } from './danmaku';
import type { StreamHealth } from './streamHealth';

export type ServerEvent =
  | { type: 'insights:changed'; roomIds: string[] | null }
  | { type: 'room:updated'; room: Room }
  | { type: 'desktop:notification'; notification: { title: string; body: string } }
  | { type: 'recording:updated'; recording: Recording }
  | { type: 'pipeline:updated'; pipeline: { run: PipelineRun; artifacts: PipelineArtifact[] } }
  | { type: 'recording:deleted'; recordingId: string }
  | { type: 'wall-recording:updated'; task: import('../api/wallRecordings').WallTask }
  | { type: 'alert:created'; alert: Alert }
  | { type: 'alert:updated'; alert: Alert }
  | { type: 'settings:updated'; settings: Settings }
  | { type: 'service:status'; serviceStatus: ServiceStatus }
  | { type: 'disk:space'; disk: DiskSpace }
  | { type: 'diagnostic:updated'; diagnostic: Diagnostic }
  | { type: 'upload:updated'; upload: UploadJob }
  | { type: 'danmaku:status'; status: DanmakuStatus }
  | { type: 'danmaku:saved'; recordingId: string }
  | { type: 'stream-health'; health: StreamHealth }
  | { type: 'clip-queue:updated' }
  | { type: 'storage:updated'; storage: { batchId: string | null; status: string } };

export const SSE_EVENT_NAMES = [
  'insights:changed',
  'room:updated',
  'desktop:notification',
  'recording:updated',
  'pipeline:updated',
  'recording:deleted',
  'wall-recording:updated',
  'alert:created',
  'alert:updated',
  'settings:updated',
  'service:status',
  'disk:space',
  'diagnostic:updated',
  'upload:updated',
  'danmaku:status',
  'danmaku:saved',
  'stream-health',
  'clip-queue:updated',
  'storage:updated',
] as const satisfies ServerEvent['type'][];
