import { useEffect } from 'react';
import { Button, Result, Space, Steps, Spin, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useBootStore } from '../../stores/bootStore';
import { startupIssue, startupSteps } from '../../utils/error/startup';
import { StartupActions } from './StartupActions';

export default function Startup({ redirectOnReady = true }: { redirectOnReady?: boolean }) {
  const {
    state,
    refreshDiagnostics,
    diagnostics,
    loading,
    slow,
  } = useBootStore();
  const navigate = useNavigate();
  // 原生接口返回前尚不能确认健康检查完成，不按计时器伪造启动进度。
  const { steps, current } = startupSteps(diagnostics[0]?.key);
  useEffect(() => {
    if (!loading) return;
    void refreshDiagnostics();
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshDiagnostics();
    }, 1000);
    return () => clearInterval(timer);
  }, [loading, refreshDiagnostics]);

  useEffect(() => {
    if (state === 'ready') {
      void refreshDiagnostics();
      if (redirectOnReady) navigate('/monitor', { replace: true });
    }
  }, [state, navigate, refreshDiagnostics, redirectOnReady]);

  if (state === 'degraded') {
    const issue = startupIssue(diagnostics[0]);
    return (
      <div className="lr-startup-page lr-startup-page--centered">
        <Result
          status="warning"
          title={issue.title}
          subTitle={issue.message}
          extra={
            <Space wrap>
              <StartupActions actions={issue.actions} />
              <Button onClick={() => navigate('/startup-diagnostics')}>查看诊断</Button>
            </Space>
          }
        />
      </div>
    );
  }

  if (state === 'existing-instance') {
    return (
      <div className="lr-startup-page lr-startup-page--centered">
        <Result
          status="info"
          title="已有实例在运行"
          subTitle="已将现有窗口带到前台，本窗口将自动关闭。"
          extra={<Button onClick={() => window.close()}>关闭本窗口</Button>}
        />
      </div>
    );
  }

  return (
    <div className="lr-startup-page lr-startup-page--loading">
      <Typography.Title level={3} style={{ margin: 0 }}>
        Live Recorder
      </Typography.Title>
      <Spin size="large" />
      <Typography.Text>
        {diagnostics[0]?.message || '正在检查本地服务'}
      </Typography.Text>
      {slow && (
        <Typography.Text type="secondary">
          启动耗时较长，仍在等待当前进程；完成后会自动进入工作台。
        </Typography.Text>
      )}
      <Button type="link" onClick={() => navigate('/startup-diagnostics')}>
        查看启动详情
      </Button>
      <Steps
        current={state === 'ready' ? steps.length - 1 : current}
        orientation="vertical"
        size="small"
        style={{ maxWidth: 320, marginTop: 8 }}
        items={steps.map((title) => ({ title }))}
      />
    </div>
  );
}
