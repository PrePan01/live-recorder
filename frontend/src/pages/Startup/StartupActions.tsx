import { App, Button } from 'antd';
import { bridge, useBootStore } from '../../stores/bootStore';
import type { StartupAction } from '../../utils/error/startup';

const labels = {
  data: '打开数据目录', logs: '打开日志目录', retry: '重试连接',
  restart: '重启服务', download: '前往官网下载',
};

export function StartupActions({ actions }: { actions: StartupAction[] }) {
  const { message } = App.useApp();
  const { boot, restart, loading } = useBootStore();
  const run = async (action: StartupAction) => {
    try {
      switch (action) {
        case 'retry': return await boot();
        case 'restart': return await restart();
        case 'download': return await bridge.openPath('https://live-rec.bspartner.top/');
        default: return await bridge.openDiagnosticDirectory(action);
      }
    } catch {
      void message.error(action === 'download'
        ? '无法打开浏览器，请访问 https://live-rec.bspartner.top/'
        : '目录不存在或无法访问，请检查磁盘和目录权限。');
    }
  };
  return actions.map((action, i) => (
    <Button key={action} type={i === 0 ? 'primary' : 'default'} disabled={loading}
      onClick={() => void run(action)}>
      {labels[action]}
    </Button>
  ));
}
