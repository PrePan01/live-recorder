import { isPlatform } from '../../types/room.js';
import { validateRoomPolicy, type RoomPolicyPatch } from '../../config/room-policy.js';
import { saveXiaohongshuSource } from '../../platform/xiaohongshu/source-store.js';
import { exportPlans, restorePlans } from './config-plans.js';
import { encodeBackup, FILE_LIMIT, registerBackupParser, saveBackup } from './config-file.js';
import { exportStorage, restoreStorage, type StorageBackup } from './config-storage.js';
import { restoreAlerts } from './config-alerts.js';
import { portableOpenList, removeDerivedSettings, restoreSettings } from './config-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import { validateBackup } from './config-validation.js';
import { MAIL_PASSWORD_KEY, OPENLIST_TOKEN_KEY } from '../../security/keys.js';
import { normalizeXiaohongshuUrl, parseXiaohongshuUrl } from '../../platform/xiaohongshu/url.js';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../types/error.js';
import type { AppSettings } from '../../types/index.js';
import type { Services } from '../../core/services.js';
import { settingsView } from './settings-view.js';
import { nativePickSaveFile } from './settings.js';
import { exportPredictionArchive, importPredictionArchive, type PredictionArchive, type PredictionImportSummary } from '../../core/prediction-archive.js';

import { exportRecordingArchive, importRecordingArchive, type RecordingArchive, type RecordingImportSummary } from './config-recordings.js';

type Mode = 'full' | 'config';
interface BackupOptions {
  mode?: Mode | undefined;
  appearance?: ExportConfig['appearance'];
  previewShortcuts?: Record<string, unknown> | undefined;
  preferences?: Record<string, unknown> | undefined;
}

export interface ExportConfig {
  version: 1;
  exportedAt: string;
  mode?: Mode;
  storage: StorageBackup;
  preferences?: Record<string, unknown> | undefined;
  openlist?: ReturnType<typeof portableOpenList>;
  appearance?: { showGlobalSearch?: boolean; showStatusBarAlerts?: boolean; showLiveRoomCover?: boolean };
  previewShortcuts?: Record<string, unknown> | undefined;
  settings: Awaited<ReturnType<typeof settingsView>>;
  rooms: Array<ReturnType<Services['rooms']['list']>[number] & ReturnType<typeof exportPlans>>;
  tags: ReturnType<Services['tags']['list']>;
  alerts?: ReturnType<Services['alerts']['list']>;
  /** 已结束录制的历史元数据（不含录像文件），供恢复录制历史与统计看板。 */
  recordings?: RecordingArchive;
  /** 开播预测的样本与校准数据；按 platform+url 归属，导入时映射到本地房间。 */
  prediction?: PredictionArchive;
  xiaohongshuSources: Array<{ profileUrl: string; roomUrl: string; profileRequestUrl?: string | null }>;
}

export interface ImportConfigInput extends BackupOptions {
  storage?: StorageBackup;
  openlist?: ExportConfig['openlist'];
  version?: number;
  settings?: Partial<AppSettings>;
  rooms?: Array<{ id?: string; favorited?: boolean; sortOrder?: number; platform: string; url: string; displayName?: string; enabled?: boolean; danmakuEnabled?: boolean | null; tags?: unknown[] } & RoomPolicyPatch & Partial<ReturnType<typeof exportPlans>>>;
  tags?: unknown[];
  alerts?: ExportConfig['alerts'];
  recordings?: unknown;
  prediction?: unknown;
  xiaohongshuSources?: ExportConfig['xiaohongshuSources'];
}

/** Resolve legacy backup profile keys without making network requests. */
function persistedRoomUrl(services: Services, platform: string, url: string): string {
  if (platform !== 'xiaohongshu' || parseXiaohongshuUrl(url)?.kind !== 'profile') return url;
  const source = services.db.prepare('SELECT room_url FROM xiaohongshu_sources WHERE profile_url=?').get(normalizeXiaohongshuUrl(url)) as { room_url: string } | undefined;
  return source && parseXiaohongshuUrl(source.room_url)?.kind === 'room' ? normalizeXiaohongshuUrl(source.room_url) : url;
}

async function buildExportConfig(services: Services, options: BackupOptions = {}): Promise<ExportConfig> {
  const mode = options.mode ?? 'full';
  if (mode !== 'config' && mode !== 'full') throw new AppError('CONFIG_INVALID', '无法识别备份模式');
  const display = options.appearance && typeof options.appearance === 'object' ? options.appearance : {};
  const appearance = Object.fromEntries(['showGlobalSearch', 'showStatusBarAlerts', 'showLiveRoomCover']
    .filter(key => typeof Reflect.get(display, key) === 'boolean')
    .map(key => [key, Reflect.get(display, key)]));
  return {
    storage: exportStorage(services, mode === 'full'),
    ...(options.mode && { mode }),
    appearance,
    preferences: options.preferences,
    previewShortcuts: options.previewShortcuts,
    openlist: portableOpenList(services.settings.load()?.openlist),
    version: 1,
    exportedAt: services.clock.iso(),
    settings: await settingsView(services),
    rooms: services.rooms.list().map(room => ({ ...room, ...exportPlans(services, room.id), liveEmailNotificationEnabled: false })),
    tags: services.tags.list(),
    ...(mode === 'full' && {
      alerts: services.alerts.list({ limit: -1 }),
      recordings: exportRecordingArchive(services),
      prediction: exportPredictionArchive(services),
    }),
    xiaohongshuSources: services.db.prepare(`SELECT s.profile_url AS profileUrl, s.room_url AS roomUrl, s.profile_request_url AS profileRequestUrl FROM xiaohongshu_sources s
      JOIN rooms r ON r.platform='xiaohongshu' AND (r.url=s.profile_url OR r.url=s.room_url)`).all() as ExportConfig['xiaohongshuSources'],
  };
}

// 文件只保留能迁移的字段。旧版 GET 接口继续提供完整设置视图和房间对象。
async function buildBackupFile(services: Services, options: BackupOptions, compressed = true) {
  const config = await buildExportConfig(services, { ...options, mode: options.mode ?? 'full' });
  const settings = { ...config.settings };
  removeDerivedSettings(settings);
  const rooms = config.rooms.map(room => ({
    id: room.id, platform: room.platform, url: room.url, displayName: room.displayName,
    enabled: room.enabled, favorited: room.favorited, sortOrder: room.sortOrder,
    checkIntervalSec: room.checkIntervalSec, quality: room.quality, recordingDirectory: room.recordingDirectory,
    autoRecord: room.autoRecord, liveNotificationEnabled: room.liveNotificationEnabled,
    danmakuEnabled: room.danmakuEnabled, uploadEnabled: room.uploadEnabled,
    tags: room.tags.map(({ name, color }) => ({ name, color })),
    schedules: room.schedules, keywordPlans: room.keywordPlans,
  }));
  return encodeBackup({ ...config, settings, rooms }, compressed);
}

function compressedPath(target: string) {
  if (/\.json\.gz$/i.test(target)) return target;
  return target.replace(/\.(json|gz)$/i, '') + '.json.gz';
}

export async function writeCompressedBackup(services: Services, target: string, options: BackupOptions) {
  const path = compressedPath(target);
  await saveBackup(path, await buildBackupFile(services, options));
  return path;
}

// 保留旧的 JSON 写入入口，也支持指定 .json.gz 文件。
export async function exportConfigToPath(
  services: Services, target: string, appearance?: Record<string, unknown>,
  previewShortcuts?: BackupOptions['previewShortcuts'], mode: Mode = 'full',
): Promise<string> {
  const options = { appearance, previewShortcuts, mode };
  if (/\.gz$/i.test(target)) return writeCompressedBackup(services, target, options);
  const filePath = /\.json$/i.test(target) ? target : target + '.json';
  await saveBackup(filePath, await buildBackupFile(services, options, false));
  return filePath;
}

export function registerConfigRoutes(app: FastifyInstance, services: Services, invalidateAnalytics: () => void): void {
  const checkIdle = () => {
    if (services.manager.busy || services.manager.preparingUpdate || services.resetting) {
      throw new AppError('DIAGNOSTIC_CONFLICT', '正在录制、处理录制任务或重置应用，请结束后再导入备份');
    }
  };
  registerBackupParser(app, checkIdle);
  app.get('/api/v1/config/export', async (req, reply) => {
    return reply.send({ config: await buildExportConfig(services, { mode: (req.query as BackupOptions).mode }) });
  });

  app.post('/api/v1/config/download', async (req, reply) => {
    const bytes = await buildBackupFile(services, (req.body ?? {}) as BackupOptions);
    return reply.type('application/gzip').send(bytes);
  });

  app.post('/api/v1/config/export-file', async (req, reply) => {
    if (process.env.VITEST === 'true') return reply.send({ ok: true, saved: false, path: null, reason: 'cancelled' });
    const options = (req.body ?? {}) as BackupOptions;
    const name = options.mode === 'config' ? 'config' : 'backup';
    const picked = await nativePickSaveFile({
      defaultName: `live-recorder-${name}-${services.clock.iso().slice(0, 10)}.json.gz`,
      extension: 'json.gz', filter: 'Gzip (*.json.gz)|*.json.gz',
    });
    if (picked.status === 'unsupported') return reply.send({ ok: true, saved: false, path: null, reason: 'no-dialog' });
    if (picked.status === 'cancelled') return reply.send({ ok: true, saved: false, path: null, reason: 'cancelled' });
    try {
      const filePath = await writeCompressedBackup(services, picked.path, options);
      return reply.send({ ok: true, saved: true, path: filePath, reason: null });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CONFIG_EXPORT_FAILED', '无法写入所选位置');
    }
  });

  app.post('/api/v1/config/import', { bodyLimit: FILE_LIMIT, onRequest: async () => checkIdle() }, async (req, reply) => {
    const incoming = (req.body as { config?: ImportConfigInput } | null)?.config;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      throw new AppError('CONFIG_LOAD_FAILED', '导入内容缺失');
    }
    checkIdle();
    validateBackup(incoming);
    const key = 'backup-import:' + createHash('sha256').update(JSON.stringify(incoming)).digest('hex');
    const hasToken = incoming.openlist ? await services.secretStore.has(OPENLIST_TOKEN_KEY) : false;
    const hasPassword = incoming.settings?.mail ? await services.secretStore.has(MAIL_PASSWORD_KEY) : false;
    const apply = () => {
      checkIdle();
      try {
        return services.db.transaction(() => {
          // 收据与业务数据在同一事务提交。重试或并发请求不能重放覆盖用户后续修改。
          const receipt = services.settings.getRaw(key);
          if (receipt) {
            const prior = JSON.parse(receipt) as ReturnType<typeof applyBackup> & { importId: string };
            return {
              ...prior, repeated: true, appliedSettings: false, importedRooms: 0, importedAlerts: 0,
              skippedRooms: prior.skippedRooms + prior.importedRooms,
              recordings: prior.recordings && { ...prior.recordings, recordings: 0 },
              prediction: prior.prediction && { ...prior.prediction, events: 0, forecasts: 0, intervals: 0, recordingSessions: 0 },
            };
          }
          const saved = applyBackup(services, incoming, hasToken, hasPassword);
          const result = { ...saved, repeated: false, importId: randomUUID() };
          if (!saved.recordings?.skippedRooms && !saved.prediction?.skippedRooms) {
            services.settings.setRaw(key, JSON.stringify(result));
          }
          return result;
        })();
      } catch (error) {
        services.schedules.reloadIndex();
        services.keywordPlans.reloadIndex();
        throw error;
      }
    };
    const result = incoming.storage ? await services.storageCleanup.serializeBackupRestore(apply) : apply();
    const warnings: string[] = [];
    const refresh = async (name: string, run: () => unknown) => {
      try { await run(); } catch { warnings.push(name); }
    };
    if (!result.repeated) {
      if (incoming.storage) await refresh('存储状态', () => services.events.emit({
        type: 'storage:updated', data: { batchId: null, status: 'changed' },
      }));
      if (result.openlist === 'disabled') await refresh('上传状态', () => services.uploader.resetAccount());
      await refresh('监控调度', () => services.scheduler.reschedule());
      if (result.recordings || result.prediction) {
        services.statsCache = undefined;
        await refresh('统计缓存', invalidateAnalytics);
      }
      if (result.appliedSettings) await refresh('设置通知', async () => {
        services.events.emit({ type: 'settings:updated', data: await settingsView(services) });
      });
    }
    return reply.send({ ...result, warnings, appearance: incoming.appearance,
      previewShortcuts: incoming.previewShortcuts, preferences: incoming.preferences });
  });
}

function applyBackup(services: Services, incoming: ImportConfigInput, hasToken: boolean, hasPassword: boolean) {
  const appliedSettings = incoming.settings !== undefined;
  const { openlist, mail } = incoming.settings
    ? restoreSettings(services, incoming.settings, incoming.openlist, hasToken, hasPassword) : {};
  let preservedPlans = 0;
  const roomIds = new Map<string, string>();
  const tagIds = new Map<string, string>();
  const order = new Map<string, number>();
  let importedRooms = 0;
  let skippedRooms = 0;
  // 标签 ID 只在源安装内有效；按名称复用本地标签，兼容旧备份的 rooms[].tags。
  const restoreTag = (input: unknown): string | null => {
    if (!input || typeof input !== 'object') return null;
    const tag = input as { name?: unknown; color?: unknown };
    const name = typeof tag.name === 'string' ? tag.name.trim() : '';
    if (!name || name.length > 30) return null;
    const existing = services.tags.findByName(name);
    if (existing) return existing.id;
    const color = typeof tag.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(tag.color) ? tag.color : '#1677ff';
    return services.tags.create({ name, color }).id;
  };
  if (Array.isArray(incoming.tags)) {
    try {
      services.db.transaction(() => {
        for (const tag of incoming.tags!) {
          const id = restoreTag(tag);
          if (id && tag && typeof tag === 'object' && 'id' in tag && typeof tag.id === 'string') tagIds.set(tag.id, id);
        }
      })();
    } catch {
      throw new AppError('CONFIG_LOAD_FAILED', '标签导入失败');
    }
  }
  if (Array.isArray(incoming.xiaohongshuSources)) {
    for (const source of incoming.xiaohongshuSources) {
      if (typeof source?.profileUrl !== 'string' || typeof source.roomUrl !== 'string' || parseXiaohongshuUrl(source.profileUrl)?.kind !== 'profile') {
        throw new AppError('CONFIG_INVALID', '小红书主页信息无效');
      }
      const canonical = normalizeXiaohongshuUrl(source.profileUrl);
      const profileRequest = typeof source.profileRequestUrl === 'string' && parseXiaohongshuUrl(source.profileRequestUrl)?.kind === 'profile' &&
        normalizeXiaohongshuUrl(source.profileRequestUrl) === canonical ? source.profileRequestUrl : null;
      if (parseXiaohongshuUrl(source.roomUrl)?.kind !== 'room' && !(source.roomUrl === '' && profileRequest)) {
        throw new AppError('CONFIG_INVALID', '小红书房间关联无效');
      }
      saveXiaohongshuSource(services.db, canonical, source.roomUrl);
      services.db.prepare('INSERT INTO xiaohongshu_sources (profile_url,room_url,profile_request_url) VALUES (?,?,?) ON CONFLICT(profile_url) DO UPDATE SET room_url=excluded.room_url, profile_request_url=COALESCE(excluded.profile_request_url,xiaohongshu_sources.profile_request_url)')
        .run(canonical, source.roomUrl ? normalizeXiaohongshuUrl(source.roomUrl) : '', profileRequest);
    }
  }
  if (Array.isArray(incoming.rooms)) {
    const matched = new Set<string>();
    const existing = new Map(services.rooms.list().map((r) => [`${r.platform}|${r.url}`, r]));
    try {
      for (const item of incoming.rooms) {
        if (!item || typeof item.url !== 'string' || !isPlatform(item.platform)) {
          if (incoming.mode) throw new AppError('CONFIG_INVALID', '房间信息无效，已回滚');
          continue;
        }
        const policy = validateRoomPolicy({ ...item });
        // 旧版备份默认携带 null，合并时不应重新开启本机已关闭的房间。
        if (policy.uploadEnabled === null) delete policy.uploadEnabled;
        // 旧版备份可能仅订阅邮件；新版将其并入开播提醒，废弃位不再保留为开启状态。
        if (policy.liveEmailNotificationEnabled === true) policy.liveNotificationEnabled = true;
        if (policy.liveEmailNotificationEnabled !== undefined) policy.liveEmailNotificationEnabled = false;
        const url = persistedRoomUrl(services, item.platform, item.url);
        const key = `${item.platform}|${url}`;
        if (matched.has(key)) throw new AppError('CONFIG_INVALID', '多个备份房间指向同一直播间，未应用更改');
        matched.add(key);
        let room = existing.get(key);
        if (room) skippedRooms += 1;
        else {
          room = services.rooms.create({
            platform: item.platform,
            url,
            displayName: typeof item.displayName === 'string' ? item.displayName : '',
            enabled: item.enabled ?? true,
          });
          existing.set(key, room);
          importedRooms += 1;
        }
        if (policy.recordingDirectory !== undefined &&
            (services.manager.isRoomActive(room.id) || services.manager.isRoomStarting(room.id))) {
          delete policy.recordingDirectory;
        }
        if (typeof item.id === 'string') roomIds.set(item.id, room.id);
        if (Number.isSafeInteger(item.sortOrder)) order.set(room.id, item.sortOrder!);
        if (Object.keys(policy).length || typeof item.favorited === 'boolean') {
          services.rooms.update(room.id, { ...policy, ...(typeof item.favorited === 'boolean' && { favorited: item.favorited }) });
        }
        preservedPlans += restorePlans(services, room.id, item);
        if (Array.isArray(item.tags)) {
          const roomId = room.id;
          services.db.transaction(() => {
            // 合并已有房间的关联，重复导入不清除本地标签或产生重复关联。
            const ids = new Set(services.tags.tagsForRoom(roomId).map((tag) => tag.id));
            for (const tag of item.tags!) {
              const id = restoreTag(tag);
              if (id) ids.add(id);
            }
            services.tags.setRoomTags(roomId, [...ids]);
          })();
        }
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CONFIG_LOAD_FAILED', '房间导入失败，已回滚');
    }
  }
  if (order.size) {
    const sorted = [...order.keys()].sort((a, b) => order.get(a)! - order.get(b)!);
    const rest = services.rooms.list().map(room => room.id).filter(id => !order.has(id));
    services.rooms.reorder([...sorted, ...rest]);
  }
  const verifiedIds = new Set<string>();
  let recordings: RecordingImportSummary | null = null;
  if (incoming.recordings !== undefined) {
    try {
      recordings = importRecordingArchive(services, incoming.recordings, verifiedIds, persistedRoomUrl);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CONFIG_LOAD_FAILED', '录制历史导入失败');
    }
  }
  // 预测数据必须排在房间导入之后：房间先落地，样本才能按 platform+url 找到归属。
  let prediction: PredictionImportSummary | null = null;
  if (incoming.prediction !== undefined) {
    try {
      const archive = incoming.prediction as { rooms?: unknown } | null;
      const normalized = Array.isArray(archive?.rooms) ? { ...archive, rooms: archive.rooms.map(group => {
        if (!group || typeof group.platform !== 'string' || typeof group.url !== 'string') return group;
        return { ...group, url: persistedRoomUrl(services, group.platform, group.url) };
      }) } : incoming.prediction;
      prediction = importPredictionArchive(services, normalized);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CONFIG_LOAD_FAILED', '开播预测数据导入失败');
    }
  }
  if (incoming.mode && (recordings?.skippedRooms || prediction?.skippedRooms)) {
    throw new AppError('CONFIG_INVALID', '备份历史记录无法关联到房间，未应用更改');
  }
  const importedAlerts = restoreAlerts(services, incoming.alerts, roomIds);
  return {
    storage: restoreStorage(services, incoming.storage, roomIds, verifiedIds),
    unmatchedProtections: incoming.storage?.protectedIds?.filter(id => !verifiedIds.has(id)).length ?? 0,
    ok: true, appliedSettings, importedRooms, skippedRooms, importedAlerts, recordings, prediction, openlist,
    preservedPlans, mail,
    roomIds: Object.fromEntries(roomIds), tagIds: Object.fromEntries(tagIds),
  };
}
