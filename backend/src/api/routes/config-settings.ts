import type { Services } from '../../core/services.js';
import type { AppSettings, OpenListConfig } from '../../types/index.js';
import { DEFAULT_SETTINGS } from '../../config/defaults.js';
import { validateSettings } from '../../config/schema.js';
import { AppError } from '../../types/error.js';

export function removeDerivedSettings(settings: Partial<AppSettings>) {
  for (const key of ['autoUpload', 'detectionLoad', 'checkIntervalDefaults', 'douyinCookie', 'bilibiliCookie',
    'xiaohongshuCookie', 'youtubeCookie', 'douyuCookie', 'huyaCookie', 'openlist']) {
    Reflect.deleteProperty(settings, key);
  }
  if (settings.mail) Reflect.deleteProperty(settings.mail, 'passwordSet');
  if (settings.qmsg && typeof settings.qmsg === 'object') Reflect.deleteProperty(settings.qmsg, 'keySet');
}

export function portableOpenList(config?: Partial<OpenListConfig>) {
  if (!config) return undefined;
  const { enabled = false, serverUrl = '', username = '', directoryTemplate = '{room}/{date}', deleteSourceAfterUpload = false } = config;
  if (typeof enabled !== 'boolean' || typeof deleteSourceAfterUpload !== 'boolean' ||
      typeof serverUrl !== 'string' || typeof username !== 'string' || typeof directoryTemplate !== 'string') {
    throw new AppError('CONFIG_INVALID', 'OpenList 配置格式错误');
  }
  // OpenList 使用独立的令牌字段，URL 内误填的认证信息不随文件搬运。
  const address = URL.parse(serverUrl);
  if (address && (address.username || address.password || address.search || address.hash)) {
    address.username = address.password = address.search = address.hash = '';
    return { enabled, serverUrl: address.href, username, directoryTemplate, deleteSourceAfterUpload };
  }
  return { enabled, serverUrl, username, directoryTemplate, deleteSourceAfterUpload };
}

export function restoreSettings(services: Services, settings: Partial<AppSettings>, openlist: Partial<OpenListConfig> | undefined, hasToken: boolean, hasPassword: boolean) {
  const current = services.settings.load() ?? (structuredClone(DEFAULT_SETTINGS) as AppSettings);
  const merged: AppSettings = {
    ...current, ...settings,
    checkIntervalSec: { ...DEFAULT_SETTINGS.checkIntervalSec, ...current.checkIntervalSec, ...settings.checkIntervalSec },
    mail: { ...current.mail, ...settings.mail },
  };
  // 密码不随配置迁移。已有邮件连接及其收件人作为整体保留，不能借用本机密码。
  let mail: 'preserved' | 'disabled' | undefined;
  if (settings.mail !== undefined) {
    const input = settings.mail;
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        [input.host, input.username, input.from].some(value => value !== undefined && typeof value !== 'string') ||
        [input.enabled, input.secure].some(value => value !== undefined && typeof value !== 'boolean') ||
        (input.recipients !== undefined && (!Array.isArray(input.recipients) || input.recipients.some(v => typeof v !== 'string')))) {
      throw new AppError('CONFIG_INVALID', '邮件配置格式错误');
    }
    if (hasPassword || current.mail.host || current.mail.username || current.mail.enabled || current.mail.recipients.length) {
      merged.mail = current.mail;
      mail = 'preserved';
    } else if (merged.mail.enabled || merged.mail.host || merged.mail.username) {
      merged.mail.enabled = false;
      mail = 'disabled';
    }
  }
  // 旧版 settings 可能含有视图派生值，不能写回凭证状态或绕过本机上传设置。
  removeDerivedSettings(merged);
  if (current.openlist) merged.openlist = current.openlist;
  const remote = portableOpenList(openlist);
  const preserve = hasToken || !!current.openlist?.serverUrl || !!current.openlist?.username || !!current.openlist?.enabled;
  if (remote && !preserve) {
    merged.openlist = { ...remote, enabled: false, hasToken: false };
  }
  if (merged.recordingDirectory === '' && current.recordingDirectory) merged.recordingDirectory = current.recordingDirectory;
  validateSettings(merged);
  services.settings.save(merged);
  return { mail, openlist: remote ? (preserve ? 'preserved' : 'disabled') : undefined };
}
