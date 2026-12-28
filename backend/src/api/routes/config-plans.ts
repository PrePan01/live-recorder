import type { Services } from '../../core/services.js';
import { foldKeywordCase, validateKeywordPlan } from '../../core/keyword-plan.js';
import { AppError } from '../../types/error.js';
import { computeNextRunAt, validateSchedule } from './schedules.js';

export function exportPlans(services: Services, roomId: string) {
  return {
    schedules: services.schedules.listForRoom(roomId).map(({ id, daysOfWeek, startTime, endTime, timezone, enabled }) =>
      ({ id, daysOfWeek, startTime, endTime, timezone, enabled })),
    keywordPlans: services.keywordPlans.listForRoom(roomId).map(({ id, includeKeywords, excludeKeywords, enabled }) =>
      ({ id, includeKeywords, excludeKeywords, enabled })),
  };
}

type Plan = { id?: string | undefined; enabled: boolean };

// 先保留同 ID 的本机修改，再按规则匹配旧备份。原文件中有多份相同规则时按份数恢复。
function merge<T extends Plan>(current: T[], incoming: T[], key: (plan: T) => string, create: (plan: T) => void) {
  const byId = new Map(current.map(plan => [plan.id, plan]));
  const seen = new Set<string>();
  let preserved = 0;
  const unmatched = incoming.filter(plan => {
    if (plan.id === undefined) return true;
    if (typeof plan.id !== 'string' || !plan.id || seen.has(plan.id)) {
      throw new AppError('CONFIG_INVALID', '录制计划 ID 重复或无效');
    }
    seen.add(plan.id);
    const local = byId.get(plan.id);
    if (!local) return true;
    byId.delete(plan.id);
    if (key(plan) !== key(local) || local.enabled !== plan.enabled) preserved++;
    return false;
  });
  const groups = new Map<string, T[]>();
  for (const local of byId.values()) {
    const group = groups.get(key(local)) ?? [];
    group.push(local);
    groups.set(key(local), group);
  }
  for (const plan of unmatched) {
    const group = groups.get(key(plan));
    if (!group?.length) create(plan);
    else {
      const exact = group.findIndex(local => local.enabled === plan.enabled);
      if (exact < 0) preserved++;
      group.splice(Math.max(0, exact), 1);
    }
  }
  return preserved;
}

export function restorePlans(services: Services, roomId: string, input: Partial<ReturnType<typeof exportPlans>>) {
  if (input.schedules === undefined && input.keywordPlans === undefined) return 0;
  const current = exportPlans(services, roomId);
  const schedules = (input.schedules ?? []).map(plan => {
    if (typeof plan?.enabled !== 'boolean') throw new AppError('CONFIG_INVALID', '定时计划开关格式错误');
    if (plan.id && services.schedules.get(plan.id) && !current.schedules.some(p => p.id === plan.id)) {
      throw new AppError('CONFIG_INVALID', '定时计划 ID 已属于其他房间');
    }
    return { id: plan.id, ...validateSchedule(plan) };
  });
  const keywords = (input.keywordPlans ?? []).map(plan => {
    const validated = validateKeywordPlan(plan);
    if (plan.id && services.db.prepare('SELECT 1 FROM recording_keyword_plans WHERE id=? AND room_id<>?').get(plan.id, roomId)) {
      throw new AppError('CONFIG_INVALID', '关键词计划 ID 已属于其他房间');
    }
    return { ...validated, id: plan.id };
  });
  const preserved = merge(current.schedules, schedules,
    p => JSON.stringify([[...p.daysOfWeek].sort(), p.startTime, p.endTime]), plan => {
      const saved = services.schedules.create({ roomId, ...plan }, plan.id);
      if (saved.enabled) services.schedules.update(saved.id, { nextRunAt: computeNextRunAt(saved, services.clock.now()) });
    });
  const words = (list: string[]) => list.map(foldKeywordCase).sort();
  return preserved + merge(current.keywordPlans, keywords,
    p => JSON.stringify([words(p.includeKeywords), words(p.excludeKeywords)]),
    plan => services.keywordPlans.create(roomId, plan, plan.id));
}
