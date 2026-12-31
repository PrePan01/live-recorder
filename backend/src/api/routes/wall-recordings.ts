import type { FastifyInstance } from 'fastify';
import { access, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WallRecorder } from '../../recorder/wall-recording.js';
import { AppError } from '../../types/error.js';
import { openSystemPath } from '../../utils/open-system-path.js';

const URL = '/api/v1/wall-recordings';

export function registerWallRecordingRoutes(app: FastifyInstance, recorder: WallRecorder): void {
  app.get(`${URL}/current`, async () => ({ task: recorder.current() }));
  app.post(URL, async (req, reply) => reply.code(201).send({ task: await recorder.start(req.body) }));
  app.patch<{ Params: { id: string } }>(`${URL}/:id`, async req => ({
    task: recorder.update(req.params.id, req.body),
  }));
  app.post<{ Params: { id: string } }>(`${URL}/:id/stop`, async req => ({
    task: await recorder.stop(req.params.id),
  }));
  app.get<{ Querystring: { page?: string; pageSize?: string } }>(URL, async req => {
    await recorder.recover();
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 25);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new AppError('CONFIG_INVALID', '录像分页参数无效');
    }
    return recorder.history(page, pageSize);
  });
  app.post<{ Params: { id: string } }>(`${URL}/:id/open`, async req => {
    const directory = dirname(recorder.file(req.params.id));
    await access(directory).catch(() => { throw new AppError('RESOURCE_NOT_FOUND', '录像目录不存在'); });
    await openSystemPath(directory);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>(`${URL}/:id/play`, async req => {
    const file = recorder.file(req.params.id);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || !info.size) throw new AppError('RESOURCE_NOT_FOUND', '录像文件不存在');
    await openSystemPath(file);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>(`${URL}/:id`, async (req, reply) => {
    await recorder.remove(req.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>(`${URL}/:id/remove-history`,async(req,reply)=>{
    await recorder.remove(req.params.id,true);
    return reply.code(204).send();
  });
}
