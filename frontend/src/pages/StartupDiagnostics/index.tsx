import { Alert, App, Button, Card, Space, Spin, Typography } from "antd";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { bridge, useBootStore } from "../../stores/bootStore";
import type { DiagnosticEnvironment } from "../../types/desktop";
import {
  diagnosticSummary,
  environmentText,
  startupIssue,
  type StartupAction,
} from "../../utils/error/startup";
import { StartupActions } from "../Startup/StartupActions";

export default function StartupDiagnostics() {
  const { diagnostics, refreshDiagnostics, state, loading } = useBootStore();
  const navigate = useNavigate();
  const { message } = App.useApp();
  const [env, setEnv] = useState<DiagnosticEnvironment>();
  const ready = state === "ready";
  const issue = state === "degraded" ? startupIssue(diagnostics[0]) : null;
  const actions: StartupAction[] = issue ? [...issue.actions] : [];
  if (bridge.isDesktop) {
    if (ready) actions.push("retry", "restart");
    for (const kind of ["logs", "data"] as const) {
      if (!actions.includes(kind)) actions.push(kind);
    }
  }

  useEffect(() => {
    void bridge
      .diagnosticEnvironment()
      .then(setEnv)
      .catch(() => {
        setEnv({ version: "", os: "系统信息不可用", arch: "" });
      });
  }, []);

  useEffect(() => {
    void refreshDiagnostics();
    if (!loading) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void refreshDiagnostics();
    }, 1000);
    return () => clearInterval(timer);
  }, [refreshDiagnostics, loading]);

  const copy = async () => {
    if (!env) return;
    try {
      const text = diagnosticSummary(diagnostics, env, ready);
      if (bridge.isDesktop) await writeText(text);
      else await navigator.clipboard.writeText(text);
      void message.success("已复制诊断摘要，不含原始日志和个人路径。");
    } catch {
      void message.error("复制失败，请检查剪贴板权限。");
    }
  };

  return (
    <div className="lr-diagnostics-page">
      <Card
        title="启动诊断"
        extra={
          <Button
            onClick={() =>
              navigate(ready ? "/monitor" : "/startup", { replace: true })
            }
          >
            {ready ? "返回工作台" : "返回启动页"}
          </Button>
        }
      >
        <Space orientation="vertical" style={{ width: "100%" }} size="middle">
          {env && (
            <Typography.Text type="secondary">
              {environmentText(env)}
            </Typography.Text>
          )}
          {issue ? (
            <Alert
              type="error"
              showIcon
              title={issue.title}
              description={
                <>
                  {issue.message}
                  <br />
                  错误代码 <Typography.Text code>{issue.code}</Typography.Text>
                </>
              }
            />
          ) : ready ? (
            <Alert type="success" showIcon title="本地服务运行正常" />
          ) : (
            <Space>
              <Spin size="small" />
              {diagnostics[0]?.message || "正在检查本地服务"}
            </Space>
          )}
          {diagnostics
            .filter(
              (item) => item.key === "verified" || item.key === "repairFailed",
            )
            .map((item) => (
              <Alert
                key={item.key}
                type={item.status === "ok" ? "success" : "warning"}
                showIcon
                title={item.message}
              />
            ))}
          <Space wrap>
            <StartupActions actions={actions} />
            <Button
              onClick={() => void copy()}
              disabled={!env || loading || (!issue && !ready)}
            >
              复制诊断信息
            </Button>
          </Space>
          {diagnostics[0]?.detail && (
            <details>
              <summary style={{ cursor: "pointer" }}>查看详情</summary>
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  maxHeight: "40vh",
                  overflow: "auto",
                }}
              >
                {diagnostics[0].detail}
              </pre>
            </details>
          )}
        </Space>
      </Card>
    </div>
  );
}
