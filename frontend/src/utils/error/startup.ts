import type { DiagnosticItem, DiagnosticEnvironment } from '../../types/desktop';

export type StartupAction = 'download' | 'logs' | 'data' | 'retry' | 'restart';

function issue(title: string, message: string, ...actions: StartupAction[]) {
  return { title, message, actions };
}

const issues = {
  INSTALLATION_CORRUPTED: issue('安装文件损坏，请重新安装', '请从官网下载完整安装包，退出应用后重新安装。', 'download'),
  INSTALL_DISK_FULL: issue('安装目录所在磁盘空间不足', '请释放安装目录所在磁盘的空间，然后重试。', 'retry'),
  INSTALL_ACCESS: issue('无法读写安装文件', '请检查安装目录的读写权限，然后重试。', 'retry'),
  INSTALL_BUSY: issue('安装文件正在被占用', '请关闭占用安装文件的其他程序，然后重试。', 'retry'),
  INSTALL_IO_FAILED: issue('无法校验或修复安装文件', '请检查安装目录和磁盘是否可用，然后重试。', 'retry'),
  DATABASE_CORRUPT: issue('本地数据库无法读取', '检测到数据库损坏或格式异常。请保留原始数据，复制诊断信息并联系开发者。', 'logs'),
  DATABASE_BUSY: issue('本地数据库正在被占用', '请关闭其他正在使用该数据库的应用实例，然后重试。', 'retry'),
  DATABASE_OPEN_FAILED: issue('无法打开本地数据库', '请确认数据目录所在磁盘可用，并检查目录的读写权限。', 'data', 'retry'),
  DATA_ACCESS: issue('无法读写本地文件', '请检查数据和日志目录的访问权限，然后重试。', 'data', 'retry'),
  IO_FAILED: issue('无法读写本地文件', '请确认磁盘可用，并在启动诊断中查看具体原因。', 'retry'),
  DISK_FULL: issue('磁盘空间不足', '请释放应用数据所在磁盘的空间，然后重试。', 'retry'),
  PORT_UNAVAILABLE: issue('本地服务端口不可用', '请检查端口配置、占用情况和本地网络访问权限。', 'retry'),
  INSTANCE_BUSY: issue('应用数据目录正在被占用', '请先确认其他窗口没有正在进行的录制，再退出其他实例并重试。', 'retry'),
  START_TIMEOUT: issue('本地服务启动超时', '服务可能仍在启动。请先重试连接，持续无法连接时再重启服务。', 'retry', 'restart'),
  SERVICE_EXITED: issue('本地服务异常退出', '请重启服务。如果问题持续，请复制诊断信息并联系开发者。', 'restart'),
  REPEATED_EXIT: issue('本地服务多次异常退出', '5 分钟内多次退出，已暂停自动恢复。请查看诊断后重启服务。', 'restart'),
  RUNTIME_FAILED: issue('无法运行本地服务', '请检查应用的运行权限，并在启动诊断中查看具体原因。', 'retry'),
  BROWSER_OFFLINE: issue('未连接到本地服务', '请先启动后端服务，再重试连接。', 'retry'),
  START_FAILED: issue('应用启动失败', '请重试连接。如果问题持续，请复制诊断信息并联系开发者。', 'retry', 'restart'),
};

export function startupIssue(item?: DiagnosticItem) {
  const code = item?.code && Object.hasOwn(issues, item.code)
    ? item.code as keyof typeof issues
    : 'START_FAILED';
  return { code, ...issues[code] };
}

export function startupSteps(phase?: string) {
  const steps = ['检查运行环境', '启动本地服务', '检查服务状态', '进入工作台'];
  if (phase === 'stopping') steps.splice(1, 0, '停止旧服务');
  if (phase === 'verify') steps.splice(2, 0, '校验与修复文件');
  if (phase === 'retrying') steps.splice(2, 0, '重新启动服务');
  const current = phase === 'retrying' || phase === 'verify' || phase === 'health' ? 2 : phase === 'starting' || phase === 'stopping' ? 1 : 0;
  return { steps, current };
}

export function environmentText(env: DiagnosticEnvironment) {
  const os = env.os === 'macos' ? 'macOS' : env.os === 'windows' ? 'Windows' : env.os;
  return [env.version && 'Live Recorder ' + env.version, os, env.arch].filter(Boolean).join(' · ');
}

// Copy only allowlisted fields. Raw logs can contain room URLs, tokens, paths and cookies.
export function diagnosticSummary(items: DiagnosticItem[], env: DiagnosticEnvironment, ready: boolean) {
  const error = startupIssue(items[0]);
  const lines = [environmentText(env), ready ? '本地服务运行正常' : error.title];
  if (!ready) lines.push(error.code, error.message);
  for (const item of items) {
    if (item.key === 'repairFailed') lines.push('校验或修复未完成');
    if (item.key === 'verified') {
      const count = item.message.match(/修复了 (\d+) 个文件/)?.[1];
      lines.push(count ? '已修复文件数：' + count : '校验已完成');
    }
  }
  return lines.join('\n');
}
