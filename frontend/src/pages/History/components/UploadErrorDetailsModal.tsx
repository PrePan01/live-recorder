import { CopyOutlined } from "@ant-design/icons";
import { App, Button, Modal, Space, Tag, Typography } from "antd";
import type { Recording } from "../../../types/recording";
import { classifyUploadError } from "../../../utils/upload/uploadError";

export default function UploadErrorDetailsModal({
  recording,
  onClose,
}: {
  recording: Recording | null;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const title = recording?.streamTitle || recording?.id;
  const raw = recording?.upload?.error ?? "未知错误";
  const { code, action } = classifyUploadError(raw);

  const copyError = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      message.success("错误详情已复制");
    } catch {
      message.error("复制失败，请手动复制");
    }
  };

  return (
    <Modal
      title={`上传错误详情${recording ? `：${title}` : ""}`}
      open={recording !== null}
      onCancel={onClose}
      footer={[
        <Button
          key="copy"
          icon={<CopyOutlined />}
          onClick={() => void copyError()}
        >
          复制错误详情
        </Button>,
        <Button
          key="close"
          type="primary"
          onClick={onClose}
        >
          关闭
        </Button>,
      ]}
      destroyOnHidden
    >
      {recording ? (
        <Space orientation="vertical" style={{ width: "100%" }} size={12}>
          <div>
            <Typography.Text
              type="secondary"
              style={{ display: "block", fontSize: 12 }}
            >
              错误码
            </Typography.Text>
            <Tag color="red">
              {code}
            </Tag>
          </div>
          <div>
            <Typography.Text
              type="secondary"
              style={{ display: "block", fontSize: 12 }}
            >
              处理建议
            </Typography.Text>
            <Typography.Text>
              {action}
            </Typography.Text>
          </div>
          <div>
            <Typography.Text
              type="secondary"
              style={{ display: "block", fontSize: 12 }}
            >
              详细原因（原始错误）
            </Typography.Text>
            <Typography.Paragraph
              style={{ margin: 0 }}
              copyable={{ text: raw }}
            >
              <Typography.Text type="danger">
                {raw}
              </Typography.Text>
            </Typography.Paragraph>
          </div>
        </Space>
      ) : null}
    </Modal>
  );
}
