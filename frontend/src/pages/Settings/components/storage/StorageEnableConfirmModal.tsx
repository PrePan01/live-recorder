import { Modal } from "antd";

export function StorageEnableConfirmModal({
  open,
  loading,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  loading: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      className="lr-storage-confirm-modal lr-storage-enable-confirm-modal"
      open={open}
      title="确认开启自动清理"
      okText="确认开启"
      cancelText="取消"
      confirmLoading={loading}
      onOk={onConfirm}
      onCancel={onCancel}
    >
      <div className="lr-storage-confirm lr-storage-enable-confirm">
        <p className="lr-storage-enable-confirm__warning">
          数据无价，谨慎开启自动清理！
        </p>
        <p>
          启用自动清理后，将在录像文件大小超出设置的上限时，按录像创建时间从旧至新自动将超出设置大小的录像移动至系统回收站。
        </p>
        <p>设置为 0 时表示不设上限</p>
      </div>
    </Modal>
  );
}
