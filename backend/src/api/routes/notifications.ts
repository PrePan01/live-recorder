import type { Analytics } from "../analytics/dispatch.js";
import { normalizeNotifications, validateNotifications } from '../../config/notifications.js';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../types/error.js';
import type { Services } from '../../core/services.js';
import { type NotificationPreference } from '../../types/index.js';
import type { AppSettings } from '../../types/index.js';
export { livePrediction } from "../analytics/insights.js";
export type { LivePrediction, PredictionConfidence } from '../../core/live-prediction.js';

/** V5 通知偏好读写（GET/PUT /settings/notifications，随 settings 存储）。 */
export function notificationPreference(services: Services): NotificationPreference {
  return normalizeNotifications(services.settings.load()?.notifications);
}

export function registerNotificationRoutes(app: FastifyInstance, services: Services, analytics: Analytics): void {
  app.get('/api/v1/settings/notifications', async (_req, reply) => {
    return reply.send({ notifications: notificationPreference(services) });
  });

  app.put('/api/v1/settings/notifications', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<NotificationPreference>;
    normalizeNotifications(body); // Reject malformed channel values before merging.
    const current = notificationPreference(services);
    const merged = normalizeNotifications({
      desktop: { ...current.desktop, ...(body.desktop ?? {}) },
      email: { ...current.email, ...(body.email ?? {}) },
      qq: { ...current.qq, ...(body.qq ?? {}) },
      dedupeWindowMinutes: body.dedupeWindowMinutes ?? current.dedupeWindowMinutes,
    });
    const err = validateNotifications(merged);
    if (err) throw err;
    const settings = services.settings.load() as AppSettings | null;
    const base = settings ?? ({ recordingDirectory: '' } as AppSettings);
    services.settings.save({ ...base, notifications: merged } as AppSettings);
    const view = await (await import('./settings-view.js')).settingsView(services);
    services.events.emit({ type: 'settings:updated', data: view });
    return reply.send({ notifications: merged });
  });

  // 一键测试：按当前偏好发一封测试通知（邮件走 SMTP；桌面通知 FE 侧触发，此处返回 ok 让 FE 弹系统通知）。
  app.post('/api/v1/notifications/test', async (_req, reply) => {
    const settings = services.settings.load();
    let email: 'sent' | 'skipped' | 'failed' = 'skipped';
    if (settings?.mail.host && settings.mail.enabled) {
      try {
        await services.mailer.send(settings.mail, {
          to: settings.mail.recipients,
          subject: '[直播录制助手] 通知测试',
          text: '这是一封通知测试邮件。',
        });
        email = 'sent';
      } catch {
        email = 'failed';
      }
    }
    return reply.send({ ok: true, desktop: true, email });
  });

  // 开播预测使用近 60 天观测；没有观测历史时才低权重回退到旧录像开始时间。
  app.get('/api/v1/rooms/:id/live-prediction', async (req, reply) => {
    const { id } = req.params as { id: string };
    const prediction = await analytics.request({ kind: 'prediction', roomId: id }, reply);
    if (prediction === null) throw new AppError('RESOURCE_NOT_FOUND', '房间不存在', { roomId: id, details: { resource: 'room' } });
    return reply.send(prediction);
  });
}

export { validateNotifications } from '../../config/notifications.js';
