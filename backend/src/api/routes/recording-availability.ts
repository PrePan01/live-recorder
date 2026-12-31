import type { FastifyInstance } from 'fastify';
import type { Services } from '../../core/services.js';
import { RecordingAvailability, type Target } from '../../storage/recording-availability.js';
import { volumeRoot } from '../../storage/recording-volume.js';

// Only accept recording IDs. The database is authoritative for state and path.
export function registerAvailabilityRoutes(app: FastifyInstance, services: Services) {
  const { db } = services;
  const files = services.recordingFiles;
  const scanner = new RecordingAvailability(
    services.recordingBufferDirectory,
    undefined,
    undefined,
    files.io,
    files.volumes,
  );
  app.post('/api/v1/recordings/storage-changed', async () => {
    files.invalidate();
    return { ok: true };
  });
  for (const wall of [false, true]) {
    const source = wall ? 'wall_recordings' : 'recordings';
    const bindings = wall ? 'wall_recording_volumes' : 'recording_volumes';
    const path = wall ? 'filePath' : 'file_path';
    const url = wall ? 'wall-recordings' : 'recordings';
    app.post<{ Body: { ids: string[] } }>(
      `/api/v1/${url}/availability`,
      {
        schema: {
          body: {
            type: 'object',
            required: ['ids'],
            properties: {
              ids: {
                type: 'array',
                minItems: 1,
                maxItems: 100,
                items: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const generation = files.generation;
        const ids = [...new Set(request.body.ids)];
        const cleaned = wall
          ? '0'
          : "CASE WHEN r.file_path IS NULL THEN EXISTS(SELECT 1 FROM upload_jobs u WHERE u.recording_id = r.id AND u.status = 'ok') ELSE 0 END";
        const select =
          db.prepare(`SELECT r.id,r.${path} AS file,${wall ? "'wall'" : 'r.platform'} AS platform,
          r.${wall ? 'sizeBytes' : 'file_size_bytes'} AS expectedSize,r.${wall ? 'endedAt' : 'ended_at'} AS endedAt,
          ${cleaned} AS cleaned, v.root,v.volume_id AS volume,v.fingerprint
          FROM ${source} r LEFT JOIN ${bindings} v ON r.id=v.recording_id
          WHERE r.state='completed' AND r.id IN (${ids.map(() => '?').join(',')})`);
        const read = () => select.all(...ids) as (Target & { root: string | null; cleaned: number })[];
        const safe = (row: Target & { root: string | null }) =>
          !row.file ||
          ((row.root === null || row.root === (volumeRoot(row.file) ?? '')) &&
            !files.isActive(row.id, row.file) &&
            !files.occupied(row.id, row.file, wall));
        const controller = new AbortController();
        const cancel = () => controller.abort();
        reply.raw.once('close', cancel);
        try {
          const initial = read();
          const checked = await scanner.check(initial.filter(safe), controller.signal);
          if (controller.signal.aborted || services.resetting || !db.open) return { items: [] };
          const results = new Map(checked.map((item) => [item.id, item]));
          const paths = new Map(initial.map((r) => [r.id, r.file]));
          const items = read()
            .filter((r) => paths.get(r.id) === r.file)
            .map((row) => {
              const item = results.get(row.id);
              let status: import('../../storage/recording-availability.js').Availability = 'unknown';
              let relocated: string | undefined;
              if (
                item &&
                item.file === row.file &&
                item.fingerprint === row.fingerprint &&
                item.volume === row.volume &&
                generation === files.generation &&
                safe(row)
              ) {
                status = row.cleaned ? 'deleted' : item.status;
                if (item.relocated && files.relocate(row.id, wall, row.file!, item.relocated)) {
                  status = 'available';
                  relocated = item.relocated;
                }
              }
              return {
                id: row.id,
                file: row.file,
                status,
                relocated,
                recordOnly: !row.fingerprint || status === 'deleted',
              };
            });
          reply.header('Cache-Control', 'no-store');
          return { items };
        } finally {
          reply.raw.off('close', cancel);
        }
      },
    );
  }
}
