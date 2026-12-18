import { App, Button, Popconfirm, Space } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { cancelUpload, retryUpload, type UploadJob } from '../api/openlist';
import { retryUploadAndSync, useUploadStore } from '../stores/uploadStore';
import { classifyUploadError } from '../utils/upload/uploadError';

export function UploadActions({ id, status, error }: Pick<UploadJob, 'id' | 'status' | 'error'>) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const run = async (action: 'retry' | 'cancel' | 'restart' | 'verify' | 'continue') => {
    if (busy) return;
    setBusy(true);
    try {
      if (action === 'retry') await retryUploadAndSync(id);
      else
        useUploadStore
          .getState()
          .upsert(await (action === 'cancel' ? cancelUpload(id) : retryUpload(id, action)));
    } catch {
      message.error('操作失败，请检查本地服务后重试');
    } finally {
      setBusy(false);
    }
  };
  const { code } = classifyUploadError(error);
  if (status === 'failed' && error?.includes('已变化'))
    return (
      <Popconfirm
        title="请核对当前文件、账号和目标目录。确认重新上传并保留本地文件？"
        onConfirm={() => run('restart')}
      >
        <Button disabled={busy} size="small">
          重新上传
        </Button>
      </Popconfirm>
    );
  if (status === 'unconfirmed')
    return (
      <Space wrap>
        {error?.includes('请先恢复原 OpenList') && (
          <Button size="small" onClick={() => navigate('/settings#upload')}>
            恢复原服务地址
          </Button>
        )}
        {error?.includes('已确认缺片') && (
          <Button disabled={busy} size="small" onClick={() => void run('continue')}>
            继续上传
          </Button>
        )}
        <Popconfirm
          title="重新校验远端文件？"
          description="无法查询原会话时，可能需要读回整个云端文件进行比对。"
          onConfirm={() => run('verify')}
        >
          <Button disabled={busy} size="small">
            重新校验
          </Button>
        </Popconfirm>
        <Popconfirm title="重新上传可能覆盖云端已有文件，确定继续？" onConfirm={() => run('restart')}>
          <Button disabled={busy} size="small" danger>
            重新上传
          </Button>
        </Popconfirm>
      </Space>
    );
  if (status === 'queued' || status === 'running')
    return (
      <Popconfirm title="停止本地上传？已交给云端的任务可能仍会完成。" onConfirm={() => run('cancel')}>
        <Button size="small" disabled={busy}>
          取消上传
        </Button>
      </Popconfirm>
    );
  if (status !== 'failed' && status !== 'cancelled') return null;
  return (
    <Space wrap>
      {code !== 'SOURCE_DELETED' && (
        <Button size="small" loading={busy} onClick={() => void run('retry')}>
          {code === 'OPENLIST_2FA_REQUIRED' ? '输入验证码' : '重试'}
        </Button>
      )}
      {[
        'OPENLIST_AUTH_FAILED',
        'OPENLIST_FORBIDDEN',
        'TOKEN_MISSING',
        'CONFIG_OR_FILE_MISSING',
        'NETWORK',
        'WEBDAV_405',
      ].includes(code) && (
        <Button size="small" onClick={() => navigate('/settings#upload')}>
          前往设置
        </Button>
      )}
    </Space>
  );
}
