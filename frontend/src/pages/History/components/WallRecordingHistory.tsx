import { useCallback, useEffect, useMemo, useState } from 'react';
import { App, Table, Typography, type TableColumnsType } from 'antd';
import { RecordingActions, RecordingStatusCell } from './RecordingTableCells';
import { listWallRecordings, openWallRecording, removeWallRecording, type WallRecording } from '../../../api/wallRecordings';
import { useResizableColumns } from '../../../hooks/useResizableColumns';
import { ApiError } from '../../../types/error';
import { refreshWallTask, useWallRecordingStore } from '../../../stores/wallRecordingStore';
import { formatBytes, formatDurationChineseMs, formatTime } from '../../../utils/format';

const PAGE_SIZE = 25;

export default function WallRecordingHistory() {
  const { message } = App.useApp();
  const task = useWallRecordingStore(state => state.task);
  const completion = task?.endedAt ? `${task.id}:${task.state}:${task.endedAt}` : '';
  const [page, setPage] = useState(1);
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<{ items: WallRecording[]; total: number }>({ items: [], total: 0 });
  const [settled, setSettled] = useState('');
  const requestKey = `${page}:${revision}:${completion}`;

  useEffect(() => {
    let current = true;
    void listWallRecordings(page, PAGE_SIZE).then(value => {
      if (!current) return;
      setResult(value);
      if (page > 1 && !value.items.length) setPage(Math.max(1, Math.ceil(value.total / PAGE_SIZE)));
    }).catch(error => {
      if (current) message.error(error instanceof ApiError ? error.message : '直播墙录像加载失败');
    }).finally(() => {
      if (current) setSettled(requestKey);
    });
    return () => { current = false; };
  }, [page, requestKey, message]);

  const operate = useCallback(async (recording: WallRecording, action: 'play' | 'open' | 'delete') => {
    try {
      if (action === 'delete') {
        await removeWallRecording(recording.id);
        refresh(value => value + 1);
        if (task?.id === recording.id) void refreshWallTask().catch(() => {});
      } else {
        await openWallRecording(recording.id, action);
      }
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '直播墙录像操作失败');
    }
  }, [message, task?.id]);

  const wallColumns = useMemo<TableColumnsType<WallRecording>>(() => [
    {
      title: '标题',
      dataIndex: 'title',
      width: 300,
      ellipsis: true,
      render: (title: string) => (
        <div className="lr-history-title-cell">
          <Typography.Text ellipsis title={title}>{title}</Typography.Text>
        </div>
      ),
    },
    { title: '开始', dataIndex: 'startedAt', width: 165, render: formatTime },
    { title: '时长', dataIndex: 'durationMs', width: 105, render: (value: number) => value ? formatDurationChineseMs(value) : '—' },
    {
      title: '状态',
      dataIndex: 'state',
      width: 130,
      render: (state: WallRecording['state'], row) => (
        <RecordingStatusCell
          state={state === 'saving' || state === 'recovery_pending' ? 'processing' : state}
          label={state === 'recovery_pending' ? '待恢复' : state === 'completed' && row.error ? '已保存部分录像' : undefined}
          detail={(row.error || state === 'recovery_pending') && (
            <Typography.Text type={state === 'failed' ? 'danger' : 'warning'}>
              {row.error ?? '录像暂无法校验或保存，可在录像目录可用后重新打开历史页重试'}
            </Typography.Text>
          )}
        />
      ),
    },
    { title: '大小', dataIndex: 'sizeBytes', width: 95, render: formatBytes },
    {
      title: '操作',
      key: 'actions',
      width: 180,
      fixed: 'right',
      render: (_, row) => (
        <RecordingActions
          playDisabled={row.state !== 'completed' || !row.filePath}
          directoryDisabled={row.state !== 'completed' || !row.filePath}
          onPlay={() => void operate(row, 'play')}
          onOpenDirectory={() => void operate(row, 'open')}
          onDelete={() => operate(row, 'delete')}
        />
      ),
    },
  ], [operate]);
  const { columns, components } = useResizableColumns(wallColumns);

  return (
    <Table<WallRecording>
      rowKey="id"
      columns={columns}
      components={components}
      dataSource={result.items}
      loading={settled !== requestKey}
      locale={{ emptyText: '暂无直播墙录像' }}
      sticky={{ offsetScroll: 8 }}
      scroll={{ x: 975 }}
      pagination={{ current: page, pageSize: PAGE_SIZE, total: result.total, showSizeChanger: false, onChange: setPage }}
    />
  );
}
