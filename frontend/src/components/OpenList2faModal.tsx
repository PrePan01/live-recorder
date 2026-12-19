import { useCallback, useEffect, useRef, useState } from "react";
import { App, Input, Modal, Space, Typography } from "antd";
import { watchUploadChallenges } from "../stores/uploadChallenges";
import { submitOpenList2fa } from "../api/openlist";
import { ApiError } from "../types/error";
import { describeError } from "../utils/error/errorMap";

/** 全局 OpenList 2FA 一次性码弹窗：任一上传任务带「需要 2FA 验证」标记即弹出（#13）。
 * 挂在 App 根部，随 SSE upload:updated 实时更新，不受当前页面限制。 */
export default function OpenList2faModal() {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);

  const watcher = useRef<ReturnType<typeof watchUploadChallenges> | null>(null);
  useEffect(() => {
    const subscription = watchUploadChallenges((visible) => {
      setOpen(visible);
      if (!visible) {
        setCode("");
        setError(null);
      }
    });
    watcher.current = subscription;
    return subscription.stop;
  }, []);

  const handleSubmit = useCallback(
    async (otpCode: string) => {
      if (busy) return;
      const value = otpCode.trim();
      if (!/^\d{6}$/.test(value)) {
        setError("请输入 6 位数字验证码");
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const result = await submitOpenList2fa(value);
        watcher.current?.invalidate();
        setOpen(false);
        setCode("");
        message.success("验证成功，已恢复 " + (result.resumed ?? 0) + " 个上传任务");
      } catch (e) {
        // 验证失败：不关闭弹窗，框内提示并清空以便重输。
        const reason = e instanceof ApiError ? describeError(e.code, e.message) : "2FA 验证失败";
        setError(reason);
        setCode("");
        message.error(reason);
      } finally {
        setBusy(false);
      }
    },
    [busy, message],
  );

  return (
    <Modal
      title="OpenList 自动上传需要两步验证"
      open={open}
      zIndex={1200}
      onCancel={() => {
        watcher.current?.invalidate();
        setOpen(false);
        setCode("");
        setError(null);
      }}
      onOk={() => void handleSubmit(code)}
      okButtonProps={{ disabled: code.length !== 6 || busy }}
      confirmLoading={busy}
      okText="验证并恢复上传"
      cancelText="取消"
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }}>
        <Typography.Text type="secondary">
          OpenList 账号已开启两步验证（2FA）。请输入验证器应用中显示的验证码。
        </Typography.Text>
        <Input.OTP
          length={6}
          value={code}
          disabled={busy}
          autoFocus
          inputMode="numeric"
          onChange={(value) => {
            if (!/^\d*$/.test(value)) return;
            setCode(value);
            setError(null);
            if (value.length === 6) void handleSubmit(value);
          }}
        />
        {error ? <Typography.Text type="danger">{error}</Typography.Text> : null}
      </Space>
    </Modal>
  );
}
