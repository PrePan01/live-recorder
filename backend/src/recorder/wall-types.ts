export const WALL_LAYOUTS = {
  '2x2': { columns: 2, rows: 2 },
  '3x3': { columns: 3, rows: 3 },
  '3x1': { columns: 3, rows: 1 },
} as const;

export function wallTileLayout(grid: WallSnapshot['grid'], width: number, height: number) {
  const { columns, rows } = WALL_LAYOUTS[grid];
  // YUV420 chroma uses 2×2 blocks. Keep each tile and its origin even.
  const tileWidth = Math.floor(width / columns / 2) * 2;
  const tileHeight = Math.floor(height / rows / 2) * 2;
  return {
    columns, rows, width: tileWidth, height: tileHeight,
    left: Math.floor((width - columns * tileWidth) / 4) * 2,
    top: Math.floor((height - rows * tileHeight) / 4) * 2,
  };
}

export interface WallSnapshot {
  grid: keyof typeof WALL_LAYOUTS;
  slots: Array<string | null>;
  audioGains: Record<string, number>;
  revision: number;
}

export interface WallRecording {
  id: string;
  title: string;
  state: 'recording' | 'saving' | 'recovery_pending' | 'completed' | 'failed';
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  sizeBytes: number;
  filePath: string | null;
  error: string | null;
}

export interface WallTask extends WallRecording {
  snapshot: WallSnapshot;
  connectedRoomIds: string[];
}

export type WallWorkerInput =
  | { type: 'layout'; snapshot: WallSnapshot }
  | { type: 'source'; key: string; generation: number; chunk: Uint8Array }
  | { type: 'reset'; key: string; generation: number }
  | { type: 'stop' };

export type WallWorkerEvent =
  | { type: 'ack'; key: string; generation: number; bytes: number }
  | { type: 'sourceFailed'; key: string; generation: number }
  | { type: 'connected'; roomId: string; connected: boolean }
  | { type: 'done'; frames: number; error: string | null };
