import { Button, Tag, Tooltip } from 'antd';
import type { UploadTransfer } from '../api/openlist';
import { useDisplayClock } from '../hooks/useDisplayClock';
import { transferView } from '../utils/upload/transfer';

export function UploadProgressTag({ transfer, onOpen }: { transfer: UploadTransfer; onOpen: () => void }) {
  useDisplayClock(['sending', 'cloud', 'verifying', 'retrying'].includes(transfer.phase));
  const view = transferView(transfer);
  return (
    <Tooltip title={view.description || '查看上传详情'}>
      <Button size="small" type="link" onClick={onOpen} className={view.estimate ? 'lr-upload-history-progress' : undefined}>
        <Tag color={transfer.phase === 'unconfirmed' ? 'orange' : 'processing'}>{view.label}</Tag>
        {view.estimate && (
          <span className="lr-upload-estimate">
            {view.estimate.rate}<br />剩 {view.estimate.eta}
          </span>
        )}
      </Button>
    </Tooltip>
  );
}
