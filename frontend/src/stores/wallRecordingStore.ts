import { create } from 'zustand';
import { fetchWallTask, updateWallRecording, type WallSnapshot, type WallTask } from '../api/wallRecordings';
import { DEFAULT_WALL_AUDIO, getWallCapacity, useWallStore } from './wallStore';

interface WallRecordingState {
  task: WallTask | null;
  pending: WallSnapshot | null;
  syncError: boolean;
}

export const useWallRecordingStore = create<WallRecordingState>(() => ({
  task: null, pending: null, syncError: false,
}));

let request: Promise<void> | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let refreshEpoch = 0;

function stateRank(state: WallTask['state']): number {
  if (state === 'recording') return 0;
  if (state === 'saving') return 1;
  return state === 'recovery_pending' ? 2 : 3;
}

export function applyWallTask(task: WallTask): void {
  const state = useWallRecordingStore.getState();
  const previous = state.task;
  if (previous?.id === task.id) {
    if (stateRank(previous.state) > stateRank(task.state) || previous.snapshot.revision > task.snapshot.revision) return;
  } else if (previous && previous.startedAt > task.startedAt) {
    return;
  }
  refreshEpoch++;
  const pending = task.state === 'recording' && task.id === previous?.id &&
    state.pending && state.pending.revision > task.snapshot.revision ? state.pending : null;
  useWallRecordingStore.setState({ task, pending, syncError: pending ? state.syncError : false });
}

export async function refreshWallTask(): Promise<void> {
  const epoch = ++refreshEpoch;
  const task = await fetchWallTask();
  if (epoch !== refreshEpoch) return;
  if (task) applyWallTask(task);
  else useWallRecordingStore.setState({ task: null, pending: null, syncError: false });
}

export function wallSnapshot(revision: number): WallSnapshot {
  const { grid, roomIds, roomAudio } = useWallStore.getState();
  const slots = Array.from({ length: getWallCapacity(grid) }, (_, i) => roomIds[i] ?? null);
  const audioGains = Object.fromEntries(slots.flatMap(id => {
    if (!id) return [];
    const { muted, volume } = roomAudio[id] ?? DEFAULT_WALL_AUDIO;
    return [[id, muted ? 0 : volume] as const];
  }));
  return { grid, slots, audioGains, revision };
}

export function syncWallLayout(): void {
  const { task, pending } = useWallRecordingStore.getState();
  if (task?.state !== 'recording') return;
  const current = pending ?? task.snapshot;
  const next = wallSnapshot(current.revision + 1);
  if (current.grid === next.grid &&
      Object.entries(next.audioGains).every(([id, gain]) => gain === current.audioGains?.[id]) &&
      current.slots.every((slot, index) => slot === next.slots[index])) return;
  useWallRecordingStore.setState({ pending: next });
  void flushWallLayout().catch(() => {});
}

export function flushWallLayout(): Promise<void> {
  if (request) return request;
  clearTimeout(retry);
  request = (async () => {
    for (;;) {
      const { task, pending } = useWallRecordingStore.getState();
      if (task?.state !== 'recording' || !pending) return;
      applyWallTask(await updateWallRecording(task.id, pending));
    }
  })().catch(error => {
    useWallRecordingStore.setState({ syncError: true });
    retry = setTimeout(() => { void flushWallLayout().catch(() => {}); }, 1500);
    throw error;
  }).finally(() => { request = null; });
  return request;
}
