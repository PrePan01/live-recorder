const messages = {
  DISK_FULL: '磁盘空间不足，请释放空间后重新下载更新。',
  DATA_ACCESS: '无法访问更新文件，请检查更新缓存目录的读写权限。',
  IO_FAILED: '无法读写更新文件，请检查磁盘后重试。',
  UNTRUSTED_PACKAGE: '无法验证安装包来源，已阻止安装。请从官网下载完整安装包。',
  PACKAGE_CORRUPT: '安装包不完整或已损坏，请重新下载。',
  STOP_FAILED: '本地服务未能停止，已取消更新。请结束录制后重启应用再试。',
  RESTORE_FAILED: '安装程序和本地服务均未能启动，请重新打开应用。',
  INSTALLER_FAILED: '无法启动更新程序，请重试或从官网下载完整安装包。',
  DOWNLOAD_TIMEOUT: '更新下载超时，请检查网络后重试。',
  DOWNLOAD_INTERRUPTED: '更新下载中断，请点击版本号重新下载。',
  UPDATE_NETWORK: '无法连接更新服务器，请检查网络后重试。',
  INVALID_MANIFEST: '更新信息无效，请稍后重新检查更新。',
  UNSUPPORTED_PLATFORM: '当前版本没有适用于此系统的安装包。',
};

export function updateMessage(error: unknown, phase: 'check' | 'download' | 'install') {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (typeof code === 'string' && Object.hasOwn(messages, code))
    return messages[code as keyof typeof messages];
  return {
    check: '检查更新失败，请稍后重试。',
    download: '下载更新失败，请稍后点击版本号重试。',
    install: '安装更新失败，请重试或从官网下载完整安装包。',
  }[phase];
}
