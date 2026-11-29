import { useEffect, useState } from 'react';
import { App, Button, Tag } from 'antd';
import { FolderOpenOutlined, StopOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { openWallRecording, startWallRecording, stopWallRecording } from '../../../api/wallRecordings';
import { applyWallTask, flushWallLayout, refreshWallTask, syncWallLayout, useWallRecordingStore, wallSnapshot } from '../../../stores/wallRecordingStore';
import { useWallStore } from '../../../stores/wallStore';
import type { Room } from '../../../types/room';
import { ApiError } from '../../../types/error';
import styles from '../index.module.css';

export default function WallRecordingControls({ rooms }: { rooms: Room[] }) {
  const { message } = App.useApp();
  const { task, syncError } = useWallRecordingStore();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const active = task?.state === 'recording';
  const saving = task?.state === 'saving';
  const savedUntil = task?.state === 'completed' && !task.error && task.endedAt
    ? Date.parse(task.endedAt) + 10_000
    : undefined;

  useEffect(() => {
    void refreshWallTask().catch(() => {});
    return useWallStore.subscribe((next, previous) => {
      if (next.grid !== previous.grid || next.roomIds !== previous.roomIds || next.roomAudio !== previous.roomAudio)
        syncWallLayout();
    });
  }, []);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (savedUntil === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, savedUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [savedUntil]);

  const toggle = async () => {
    setBusy(true);
    try {
      if (active) {
        // The stop endpoint still needs to be usable during an update failure.
        await flushWallLayout().catch(() => {});
        applyWallTask(await stopWallRecording(task.id));
      } else {
        applyWallTask(await startWallRecording(wallSnapshot(0)));
        setNow(Date.now());
        syncWallLayout();
      }
    } catch (error) {
      void refreshWallTask().catch(() => {});
      message.error(error instanceof ApiError ? error.message : '直播墙录制操作失败');
    } finally {
      setBusy(false);
    }
  };

  const elapsedSeconds = active ? Math.max(0, Math.floor((now - Date.parse(task.startedAt)) / 1000)) : 0;
  const elapsed = [Math.floor(elapsedSeconds / 3600), Math.floor(elapsedSeconds / 60) % 60, elapsedSeconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  const saveMessage = task?.error ? `已保存部分录像 · ${task.error}` : '录像已保存';

  return (
    <div className={styles.recordingControls}>
      {active && (
        <div className={styles.recordingDetails} role="group" aria-label="录制状态">
          <Tag color="red" title={`录制中 ${elapsed}`}>
            <span className={styles.recordingLabel}>录制中 </span>{elapsed}
          </Tag>
          {syncError && (
            <span className={`${styles.recordingMessage} ${styles.warning}`} role="status" title="正在重试同步直播墙">
              正在重试同步直播墙
            </span>
          )}
        </div>
      )}
      {task?.state === 'completed' && (savedUntil === undefined || now < savedUntil) && (
        <div className={styles.recordingDetails}>
          <span className={`${styles.recordingMessage} ${task.error ? styles.warning : ''}`} role="status" title={saveMessage}>
            {saveMessage}
          </span>
          <Button size="small" icon={<FolderOpenOutlined />} onClick={() => {
            void openWallRecording(task.id, 'open').catch(error => message.error(error instanceof ApiError ? error.message : '打开录像目录失败'));
          }}>
            打开目录
          </Button>
        </div>
      )}
      {task?.state === 'failed' && (
        <div className={styles.recordingDetails}>
          <span className={`${styles.recordingMessage} ${styles.error}`} role="alert" title={task.error ?? '录像保存失败'}>
            {task.error ?? '录像保存失败'}
          </span>
        </div>
      )}
      {task?.state === 'recovery_pending' && (
        <div className={styles.recordingDetails}>
          <span className={styles.recordingMessage} role="status" title="录像暂无法校验或保存，查看录制历史时会重试">
            录像待恢复
          </span>
        </div>
      )}
      <Button
        className={styles.recordButton}
        type="primary"
        danger={active || saving}
        icon={active || saving ? <StopOutlined /> : <VideoCameraOutlined />}
        disabled={!active && !saving && rooms.length === 0}
        loading={busy || saving}
        onClick={() => void toggle()}
      >
        {saving ? '正在保存录像' : active ? '停止录制' : '录制直播墙'}
      </Button>
    </div>
  );
}
