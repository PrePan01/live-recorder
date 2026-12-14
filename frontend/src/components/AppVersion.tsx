import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Tooltip, Typography } from "antd";
import { bridge } from "../stores/bootStore";
import { useRoomStore } from "../stores/roomStore";
import { useServiceStore } from "../stores/serviceStore";
import { startUpdateMonitoring, useUpdateStore } from "../stores/updateStore";
import { updateMessage } from "../utils/error/update";
import type { UpdateState } from "../types/update";

const UPDATE_DIALOG_WIDTH = 520;

export default function AppVersion() {
  const { message, modal } = App.useApp();
  const state = useUpdateStore((s) => s.state);
  const checking = useUpdateStore((s) => s.checking);
  const browserVersion = useServiceStore((s) => s.status?.version);
  const rooms = useRoomStore((s) => s.rooms);
  const [installedVersion, setInstalledVersion] = useState("");
  const dialogOpen = useRef(false);
  const recordingNames = useMemo(
    () =>
      rooms
        .filter((room) => room.monitorState === "recording")
        .map((room) => room.displayName),
    [rooms],
  );
  useEffect(() => {
    if (bridge.isDesktop)
      void import("@tauri-apps/api/app")
        .then(({ getVersion }) => getVersion())
        .then(setInstalledVersion)
        .catch(() => {});
    return startUpdateMonitoring();
  }, []);
  const showInstall = useCallback(
    (snapshot: UpdateState) => {
      if (!snapshot.update || dialogOpen.current) return;
      dialogOpen.current = true;
      modal.confirm({
        title: `更新 ${snapshot.update.version} 已下载完成`,
        width: UPDATE_DIALOG_WIDTH,
        content: (
          <div>
            {snapshot.update.notes.length > 0 && (
              <ReleaseNotes notes={snapshot.update.notes} />
            )}
            {recordingNames.length > 0 && (
              <Typography.Text type="danger">
                {recordingNames.join("、")} 正在录制，开始安装会结束录制
              </Typography.Text>
            )}
          </div>
        ),
        okText: "立即安装",
        cancelText: "稍后",
        afterClose: () => {
          dialogOpen.current = false;
        },
        onOk: () =>
          useUpdateStore
            .getState()
            .install()
            .catch((error) => {
              void message.error(updateMessage(error, "install"));
            }),
      });
    },
    [modal, message, recordingNames],
  );
  useEffect(() => {
    if (!state?.nativeMacUpdate) return;
    let disposed = false;
    const listener = import("@tauri-apps/api/event").then(({ listen }) =>
      listen<string>("update:waiting", ({ payload }) => {
        if (!disposed) void message.info({ key: "update-waiting", content: payload, duration: 4 });
      }),
    );
    return () => { disposed = true; void listener.then((off) => off()); };
  }, [state?.nativeMacUpdate, message]);
  const previous = useRef(state?.phase);
  useEffect(() => {
    if (!state?.nativeMacUpdate && previous.current === "downloading" && state?.phase === "ready")
      showInstall(state);
    previous.current = state?.phase;
  }, [state, showInstall]);
  const percent = state?.update
    ? Math.min(
        100,
        Math.floor((state.downloaded / state.update.asset.size) * 100),
      )
    : 0;
  const showDownload = (snapshot: UpdateState) => {
    if (!snapshot.update || dialogOpen.current) return;
    dialogOpen.current = true;
    modal.confirm({
      title: `发现新版本 ${snapshot.update.version}`,
      width: UPDATE_DIALOG_WIDTH,
      content: (
        <div>
          <p>当前版本 {snapshot.currentVersion}</p>
          {snapshot.update.notes.length > 0 && (
            <ReleaseNotes notes={snapshot.update.notes} />
          )}
        </div>
      ),
      okText: "下载更新",
      cancelText: "稍后",
      afterClose: () => {
        dialogOpen.current = false;
      },
      onOk: () => {
        void useUpdateStore
          .getState()
          .download()
          .catch((error) => {
            // 失败给出可执行指引（重试=再点版本号重新触发下载）。
            void message.error(updateMessage(error, "download"));
          });
      },
    });
  };
  const click = async () => {
    if (!bridge.isDesktop) {
      void message.info("更新功能仅限桌面客户端");
      return;
    }
    if (checking || dialogOpen.current) return;
    let phase: "install" | "check" = "check";
    try {
      const latest = useUpdateStore.getState().state;
      if (latest?.nativeMacUpdate && latest.update) {
        phase = "install";
        await useUpdateStore.getState().install();
        return;
      }
      if (latest?.phase === "downloading") {
        void message.info(`正在下载安装包：${percent}%`);
        return;
      }
      if (latest?.phase === "ready") {
        showInstall(latest);
        return;
      }
      if (latest?.update) {
        showDownload(latest);
        return;
      }
      const result = await useUpdateStore.getState().check();
      if (result?.nativeMacUpdate && result.update) {
        phase = "install";
        await useUpdateStore.getState().install();
      } else if (result?.update) showDownload(result);
      else void message.success("当前已是最新版本");
    } catch (error) {
      void message.error(updateMessage(error, phase));
    }
  };
  const title = checking
    ? "正在检查更新…"
    : state?.nativeMacUpdate && state.update
      ? `发现新版本 ${state.update.version}，点击更新`
    : state?.phase === "downloading"
      ? `正在下载 ${percent}%`
      : state?.phase === "ready"
        ? "更新已就绪，点击安装"
        : state?.update
          ? `发现新版本 ${state.update.version}，点击下载`
          : "点击检查更新";
  return (
    <div className="lr-app-version">
      <Tooltip title={title}>
        <button
          className="lr-version-button"
          type="button"
          onClick={() => void click()}
          aria-label={title}
          aria-busy={checking}
        >
          {state?.update
            ? "有新版本！"
            : bridge.isDesktop
              ? state?.currentVersion || installedVersion
              : (browserVersion ?? "")}
          {state?.update && (
            <span
              className="lr-version-track"
              role={state.phase === "downloading" ? "progressbar" : undefined}
              aria-label="安装包下载进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={
                state.phase === "downloading" ? percent : undefined
              }
            >
              <span
                style={{
                  width: `${state.phase === "downloading" ? percent : 100}%`,
                }}
              />
            </span>
          )}
        </button>
      </Tooltip>
    </div>
  );
}

function ReleaseNotes({ notes }: { notes: string[] }) {
  return (
    <div>
      <strong>本次更新</strong>
      <ul>
        {notes.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </div>
  );
}
