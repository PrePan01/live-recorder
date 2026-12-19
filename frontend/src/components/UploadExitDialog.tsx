import { App, Button, Modal, Space } from "antd";
import { useEffect, useState } from "react";
import { useExitWait, cancelWait } from "../stores/uploadExitStore";
import { bridge, useBootStore } from "../stores/bootStore";
import { http } from "../api/client";
import { EndpointResolver } from "../api/endpoint";

interface ExitSnapshot {
  recordings: number;
  uploads: number;
  finishing: boolean;
  starts: number;
  failures: number;
}

export default function UploadExitDialog() {
  const { message } = App.useApp();
  const waiting = useExitWait((s) => s.waiting);
  const [request, setRequest] = useState<"quit" | "restart" | null>(null);
  const [snapshot, setSnapshot] = useState<ExitSnapshot | null>();
  useEffect(() => {
    const show = (e: Event) => {
      const action = (e as CustomEvent<"quit" | "restart">).detail;
      setRequest(action);
      setSnapshot(undefined);
    };
    window.addEventListener("lr:exit-request", show);
    return () => window.removeEventListener("lr:exit-request", show);
  }, []);
  useEffect(() => {
    if (!request) return;
    let disposed = false;
    const load = () =>
      void http
        .get<ExitSnapshot>("/service/exit-status", { timeout: 3000 })
        .then(({ data }) => {
          if (!disposed) setSnapshot(data);
        })
        .catch(() => {
          if (!disposed) setSnapshot(null);
        });
    load();
    const timer = setInterval(load, 3500);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [request]);
  const restart = request === "restart";
  const wait = async () => {
    const instanceId = EndpointResolver.instanceId;
    if (!snapshot || !instanceId || !bridge.waitForUploads) return;
    setRequest(null);
    useExitWait.setState({ waiting: true });
    try {
      await bridge.waitForUploads(instanceId, snapshot.starts, snapshot.failures);
    } catch (err) {
      message.warning(String(err), 8);
    } finally {
      useExitWait.setState({ waiting: false });
    }
  };
  const now = async () => {
    setRequest(null);
    if (waiting) await cancelWait();
    if (restart) await useBootStore.getState().restart();
    else await bridge.quit();
  };
  const canWait =
    snapshot &&
    !restart &&
    !!bridge.waitForUploads &&
    !!EndpointResolver.instanceId &&
    (snapshot.uploads > 0 || snapshot.recordings > 0 || snapshot.finishing);
  return (
    <Modal
      open={request !== null}
      title={restart ? "重新启动服务？" : "退出应用？"}
      onCancel={() => setRequest(null)}
      footer={
        <Space wrap>
          <Button type="primary" onClick={() => setRequest(null)}>
            继续运行
          </Button>
          {waiting ? (
            <Button onClick={() => void cancelWait().then(() => setRequest(null))}>取消自动退出</Button>
          ) : canWait ? (
            <Button onClick={() => void wait()}>上传完成后退出</Button>
          ) : null}
          <Button danger disabled={snapshot === undefined} onClick={() => void now()}>
            {restart ? "立即重启" : "立即退出"}
          </Button>
        </Space>
      }
    >
      {snapshot === undefined ? (
        "正在检查任务…"
      ) : snapshot === null ? (
        "暂时无法确认任务状态，立即操作可能中断录制或上传。"
      ) : (
        <>
          {snapshot.recordings || snapshot.uploads || snapshot.finishing ? (
            <p>
              正在录制 {snapshot.recordings} 个直播间，{snapshot.uploads} 个上传任务尚未完成。
              {snapshot.finishing ? "仍有文件正在处理。" : ""}
            </p>
          ) : null}
          <p>{restart ? "重启" : "退出"}将停止本地服务，中断进行中的录制和上传。</p>
          {canWait ? (
            <p>等待期间会继续监控。若有新录制开始、上传失败或结果待确认，应用会取消自动退出并提醒你。</p>
          ) : null}
        </>
      )}
    </Modal>
  );
}
