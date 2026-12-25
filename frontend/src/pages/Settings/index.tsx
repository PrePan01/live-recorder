import { useCallback, useEffect, useRef, useState } from "react";
import { useBlocker, useLocation, useNavigate } from "react-router-dom";
import { App, Alert, Button, Input, Typography } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useAlertStore } from "../../stores/alertStore";
import { useRoomStore } from "../../stores/roomStore";
import { useServiceStore } from "../../stores/serviceStore";
import { fetchSelfCheck, type SelfCheckItem } from "../../api/service";
import { describeError } from "../../utils/error/errorMap";
import { ApiError } from "../../types/error";
import { formatBytes } from "../../utils/format";
import { useSettingsModelContext } from "./model/SettingsContext";
import { SettingsProvider } from "./model/SettingsProvider";
import {
  BY_ID,
  SECTIONS,
  searchSettings,
  type SettingDefinition,
} from "./model/catalog";
import {
  OrdinaryRow,
  SaveStatus,
  SettingsSection,
} from "./components/SettingsPrimitives";
import {
  AppearancePanel,
  RecordingPanel,
  MonitoringPanel,
  DirectoryRow,
  NamingPanel,
  PipelinePanel,
} from "./components/SettingsPanels";
import { AuthorizationPanel } from "./components/AuthorizationPanel";
import { NotificationPanel } from "./components/NotificationPanels";
import { ConnectionPanel } from "./components/ConnectionPanel";
import ResetSettingsCard from "./components/ResetSettingsCard";
import SelfDiagnosticsCard from "./components/SelfDiagnosticsCard";
import AlertsCard from "./components/AlertsCard";
import MemphisRadioGroup from "../../components/MemphisRadioGroup";
import { StorageManagementPanel, type StorageTab } from "./components/storage/StorageManagementPanel";
import { ShortcutsPanel } from "./components/ShortcutsPanel";
import SettingsFooter from "./components/SettingsFooter";
import SettingsConfigImportExport from "./components/SettingsConfigImportExport";
import { useConfigExport } from "./hooks/useConfigExport";
import { previewShortcutDefinitions } from "../../constant/previewShortcutConstants";

export default function SettingsPage() {
  return (
    <SettingsProvider>
      <SettingsContent />
    </SettingsProvider>
  );
}
function SettingsContent() {
  const model = useSettingsModelContext();
  const hasUnsaved = model.hasUnsaved;
  const { message, modal } = App.useApp();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const rooms = useRoomStore((s) => s.rooms);
  const status = useServiceStore((s) => s.status);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string>("appearance");
  const [storageTab, setStorageTab] = useState<StorageTab>("cache");
  const [menuOpen, setMenuOpen] = useState(false);
  const [checks, setChecks] = useState<SelfCheckItem[] | null>(null);
  const [checking, setChecking] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const prepareLeave = async (): Promise<boolean> => {
    if (await model.flush()) return true;
    return new Promise((resolve) =>
      modal.confirm({
        title: "还有未保存的修改",
        content:
          "部分配置尚未提交、输入有误或保存失败。继续离开将不保留这些内容。",
        okText: "继续离开",
        cancelText: "返回编辑",
        onOk: async () => {
          await model.discardAll();
          resolve(true);
        },
        onCancel: () => resolve(false),
      }),
    );
  };
  const { exporting, onExport } = useConfigExport(prepareLeave);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      currentLocation.pathname !== nextLocation.pathname && hasUnsaved(),
  );
  const resolvingBlock = useRef(false);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      resolvingBlock.current = false;
      return;
    }
    if (resolvingBlock.current) return;
    resolvingBlock.current = true;
    void prepareLeave()
      .then((leave) => {
        if (leave) blocker.proceed?.();
        else blocker.reset?.();
      })
      .catch(() => blocker.reset?.());
  });
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (hasUnsaved()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [hasUnsaved]);
  useEffect(() => {
    void useAlertStore.getState().fetchAlerts();
    void useServiceStore.getState().fetchStatus();
  }, []);
  const locate = useCallback((id: string) => {
    const target = document.getElementById(id);
    if (!target) return;
    let ancestor: HTMLElement | null = target;
    while (ancestor) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
      ancestor = ancestor.parentElement;
    }
    // Platform authorization anchors contain an advanced manual editor.
    if (BY_ID[id]?.secret || id === "pipeline")
      target.querySelectorAll("details").forEach((d) => {
        d.open = true;
      });
    const frame = requestAnimationFrame(() => {
      target.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
        block: "start",
      });
      const control =
        target.querySelector<HTMLElement>(
          'input:not([disabled]),[role="switch"]:not([disabled]),[role="combobox"]:not([disabled]),[role="slider"]',
        ) ?? target.querySelector<HTMLElement>("button:not([disabled])");
      control?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const settingsLoaded = !!model.models.settings;
  const initialHashHandled = useRef(false);
  useEffect(() => {
    if (!hash) return;
    const id = decodeURIComponent(hash.slice(1));
    if (!initialHashHandled.current) {
      initialHashHandled.current = true;
      if (id === "storage-files") {
        setStorageTab("files");
        return locate("cache-management");
      }
      if (id === "cache-management") setStorageTab("cache");
    }
    return locate(id === "storage-files" ? "cache-management" : id);
  }, [hash, locate, settingsLoaded]);
  const jump = (id: string) => {
    let target = id;
    if (id === "storage-files") {
      setStorageTab("files");
      target = "cache-management";
    } else if (id === "storage-cache") {
      setStorageTab("cache");
      target = "cache-management";
    }
    setQuery("");
    setMenuOpen(false);
    navigate({ hash: `#${target}` });
    locate(target);
  };
  useEffect(() => {
    const root = rootRef.current;
    const scroll = root?.closest(".lr-app-content");
    if (!root || !scroll) return;
    const update = () => {
      const top =
        scroll.getBoundingClientRect().top +
        (window.innerWidth < 1100 || window.innerHeight <= 600 ? 160 : 30);
      let id: string = "appearance";
      const sections = root.querySelectorAll<HTMLElement>(
        "[data-settings-section]",
      );
      for (const i in sections) {
        if (
          sections[i].getBoundingClientRect &&
          sections[i].getBoundingClientRect().top <= top
        )
          id = sections[i].id;
      }
      setActive(id);
    };
    scroll.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    update();
    return () => {
      scroll.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  const runSelfCheck = async () => {
    setChecking(true);
    setChecks(null);
    try {
      setChecks(await fetchSelfCheck());
    } catch (e) {
      message.error(
        e instanceof ApiError ? describeError(e.code, e.message) : "自检失败",
      );
    } finally {
      setChecking(false);
    }
  };

  const shortcutQuery = query.trim().toLowerCase();
  const shortcutResults = shortcutQuery
    ? previewShortcutDefinitions
        .filter(({ label }) =>
          `${label} 快捷键 直播预览`.includes(shortcutQuery),
        )
        .map(({ id, label }) => ({
          id: `shortcut-${id}`,
          label,
          section: "shortcuts",
        }))
    : [];
  const cacheResults =
    shortcutQuery &&
    "缓存 缓存管理 录像数据文件 录制文件 清理 磁盘空间".includes(shortcutQuery)
      ? [
          {
            id: "storage-cache",
            label: "缓存",
            section: "cache-management",
          },
        ]
      : [];
  const storageFileResults =
    shortcutQuery &&
    "存储上限 回收站 自动清理 存储管理 文件".includes(shortcutQuery)
      ? [
          {
            id: "storage-files",
            label: "存储上限与回收站",
            section: "cache-management",
          },
        ]
      : [];
  const results: Pick<
    SettingDefinition,
    "id" | "label" | "section" | "description"
  >[] = [
    ...searchSettings(query, false, () => false),
    ...shortcutResults,
    ...cacheResults,
    ...storageFileResults,
  ];
  const cacheDirectory = String(
    model.models.settings?.recordingDirectory ?? "",
  );
  const panels = {
    appearance: <AppearancePanel />,
    shortcuts: <ShortcutsPanel />,
    recording: <RecordingPanel />,
    monitoring: <MonitoringPanel />,
    files: (
      <>
        <DirectoryRow id="recording-directory" />
        <OrdinaryRow id="recording-platform-subfolder" />
        <OrdinaryRow id="recording-room-subfolder" />
        <NamingPanel />
      </>
    ),
    "cache-management": (
      <StorageManagementPanel
        directory={cacheDirectory}
        tab={storageTab}
      />
    ),
    highlights: (
      <>
        <OrdinaryRow id="highlight-enabled" />
        <OrdinaryRow id="highlight-buffer" />
      </>
    ),
    pipeline: <PipelinePanel />,
    authorization: <AuthorizationPanel />,
    notifications: (
      <>
        <NotificationPanel />
      </>
    ),
    upload: <ConnectionPanel domain="openlist" />,
  };
  const diskFree = status?.disk?.freeBytes;
  const diskTotal = status?.disk?.totalBytes;
  const diskDanger =
    diskFree !== undefined &&
    diskTotal !== undefined &&
    (diskFree < 20_000_000_000 ||
      (diskTotal > 0 && diskFree / diskTotal < 0.1));
  return (
    <div ref={rootRef} className="lr-page lr-settings-page">
      <div className="lr-page-header lr-settings-header">
        <div>
          <Typography.Title level={3} style={{ margin: 0 }}>
            设置
          </Typography.Title>
        </div>
        <SettingsConfigImportExport
          prepareLeave={prepareLeave}
          onExport={onExport}
          exporting={exporting}
        />
      </div>
      <div className="lr-settings-toolbar">
        <Input
          aria-label="搜索设置"
          placeholder="搜索设置"
          prefix={<SearchOutlined />}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          allowClear
        />
        <SaveStatus />
      </div>
      {Object.entries(model.loadErrors)
        .filter(([domain]) => domain !== "defaults")
        .map(([domain, error]) => (
          <Alert
            key={domain}
            className={
              domain === "openlist" ? "lr-upload-warning-alert" : undefined
            }
            type="error"
            showIcon
            title={error}
            action={
              <Button onClick={() => void model.reload()}>重试加载</Button>
            }
          />
        ))}
      {query.trim() ? (
        <div className="lr-settings-results" aria-label="设置搜索结果">
          {!results.length && <div>没有对应的设置</div>}
          {results.map((def) => (
            <button key={def.id} onClick={() => jump(def.id)}>
              <strong>{def.label}</strong>
              <span>{SECTIONS.find((s) => s[0] === def.section)?.[1]}</span>
              {def.description && <small>{def.description}</small>}
            </button>
          ))}
        </div>
      ) : null}
      {diskDanger && (
        <Alert
          type="warning"
          showIcon
          title={`磁盘可用空间不足：剩余 ${formatBytes(diskFree!)}，可能无法开启新的录制。`}
        />
      )}
      <div className="lr-settings-layout">
        <nav
          className={`lr-settings-nav${menuOpen ? " is-open" : ""}`}
          aria-label="设置目录"
        >
          <Button
            className="lr-settings-nav__toggle"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            {SECTIONS.find((s) => s[0] === active)?.[1]}
          </Button>
          <div className="lr-settings-nav__items">
            {SECTIONS.map(([id, title]) => (
              <div key={id}>
                <a
                  href={`#${id}`}
                  aria-current={active === id ? "location" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    jump(id);
                  }}
                >
                  {title}
                </a>
              </div>
            ))}
          </div>
        </nav>
        <div className="lr-settings-content">
          {SECTIONS.map(([id, title]) => (
            <SettingsSection
              key={id}
              id={id}
              title={title}
              action={
                id === "cache-management" ? (
                  <MemphisRadioGroup
                    aria-label="存储管理内容"
                    value={storageTab}
                    options={[
                      { value: "cache", label: "缓存" },
                      { value: "files", label: "文件" },
                    ]}
                    onChange={(e) =>
                      setStorageTab(
                        e.target.value === "files" ? "files" : "cache",
                      )
                    }
                  />
                ) : undefined
              }
            >
              {id !== "maintenance" ? (
                panels[id]
              ) : (
                <>
                  <div className="lr-settings-runtime">
                    <SelfDiagnosticsCard
                      checks={checks}
                      checking={checking}
                      runSelfCheck={runSelfCheck}
                      rooms={rooms}
                    />
                    <AlertsCard />
                  </div>
                  <div className="lr-settings-danger">
                    <ResetSettingsCard
                      onExport={onExport}
                      exporting={exporting}
                      beforeReset={prepareLeave}
                    />
                  </div>
                </>
              )}
            </SettingsSection>
          ))}
        </div>
      </div>
      <SettingsFooter />
    </div>
  );
}
