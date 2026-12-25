import { Modal } from "antd";
import type { LimitConfirmation } from "../../../../api/storage";
import { formatBytes } from "../../../../utils/format";

export interface StorageLimitConfirmState {
  scope: "global" | "room";
  roomId?: string;
  roomName?: string;
  valueMb: number;
  confirmation: LimitConfirmation;
  changed?: boolean;
}

const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");

export function StorageLimitConfirmModal({
  confirm,
  onCancel,
  onConfirm,
}: {
  confirm: StorageLimitConfirmState | null;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  return (
    <Modal
      className="lr-storage-confirm-modal"
      open={!!confirm}
      title={
        confirm?.scope === "global"
          ? "确认新的全局存储上限"
          : `确认 ${confirm?.roomName ?? ""} 的存储上限`
      }
      okText="确认"
      cancelText="取消"
      onOk={() => void onConfirm()}
      onCancel={onCancel}
    >
      {confirm && (
        <div className="lr-storage-confirm">
          {confirm.changed && (
            <p>
              确认期间清理名单发生变化，以下为最新名单，请重新核对后再确认。
            </p>
          )}
          <p>
            新上限为<strong>{size(confirm.valueMb)}</strong>
            ，低于当前已保存录像文件大小。
            <br />
            {(confirm.confirmation.uncleanableCount ?? 0) > 0 ? (
              <>确认后会保存上限，但存在部分无法自动清理的录像，需要手动处理</>
            ) : (
              <>
                确认后会保存上限，并将超出大小的
                <strong>{confirm.confirmation.candidateCount}条录像</strong>
                移入系统回收站（
                <strong>{size(confirm.confirmation.candidateBytes)}</strong>）
              </>
            )}
          </p>
          <ul>
            {confirm.confirmation.candidates.map((item) => (
              <li key={item.recordingId}>
                <strong>{item.title || item.recordingId}</strong>(
                {formatBytes(item.sizeBytes)})
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
