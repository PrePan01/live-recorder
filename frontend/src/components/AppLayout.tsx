import { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { Layout, Menu, Spin } from "antd";
import {
  DashboardOutlined,
  HistoryOutlined,
  SettingOutlined,
  VideoCameraOutlined,
  BarChartOutlined,
  AppstoreOutlined,
} from "@ant-design/icons";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import StatusBar from "./StatusBar";
import { useAppTheme } from "../theme";
import AppVersion from "./AppVersion";
import LazyRouteErrorBoundary from "./LazyRouteErrorBoundary";
import RouteLoading from "./RouteLoading";
import { preloadRoute } from "../routes/preload";
import DeferredPreviewModal from "./DeferredPreviewModal";
import { usePreviewStore } from "../stores/previewStore";
import { useRoomStore } from "../stores/roomStore";

import { readPref, writePref, type PrefCodec } from "../utils/prefStorage";

const { Sider, Content, Footer } = Layout;

const sidebarCollapsedCodec: PrefCodec<boolean> = {
  read: (raw) => raw === "true",
  write: (value) => String(value),
};

function readSidebarCollapsed() {
  return readPref(LOCAL_STORAGE_KEYS.sidebarCollapsed, false, sidebarCollapsedCodec);
}

const ITEMS = [
  {
    key: "/monitor",
    icon: <DashboardOutlined />,
    label: "监控总览",
  },
  {
    key: "/rooms",
    icon: <VideoCameraOutlined />,
    label: "直播间",
  },
  {
    key: "/history",
    icon: <HistoryOutlined />,
    label: "录制历史",
  },
  {
    key: "/wall",
    icon: <AppstoreOutlined />,
    label: "直播墙",
  },
  {
    key: "/stats",
    icon: <BarChartOutlined />,
    label: "统计看板",
  },
  {
    key: "/settings",
    icon: <SettingOutlined />,
    label: "设置",
  },
].map((item) => {
  const preload = () => preloadRoute(item.key);
  return { ...item, onMouseEnter: preload, onFocus: preload };
});

export default function AppLayout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const contentRef = useRef<HTMLDivElement>(null);
  // Keep the clicked item responsive while the next route is rendering. The
  // route update is intentionally lower priority so a heavy page cannot make
  // the navigation surface feel stuck.
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const { mode } = useAppTheme();
  const activeModal = usePreviewStore((s) => s.activeModal);
  const closeModal = usePreviewStore((s) => s.closeModal);
  const activeModalRoom = useRoomStore((s) =>
    activeModal ? s.rooms.find((room) => room.id === activeModal.roomId) : null,
  );
  const [sidebarCollapsed, setSidebarCollapsed] =
    useState(readSidebarCollapsed);
  const [sidebarBelowBreakpoint, setSidebarBelowBreakpoint] = useState(false);

  useEffect(() => {
    setPendingPath(null);
  }, [pathname]);

  // The layout's content area stays mounted across routes, so reset its scroll
  // position before paint. Otherwise a tall page can leave the next page
  // rendered at the same vertical offset.
  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0, left: 0 });
  }, [pathname]);

  // A blocked/cancelled navigation must keep the current route selected.
  const selectedPath = isPending ? pendingPath ?? pathname : pathname;

  const handleSidebarCollapse = (
    collapsed: boolean,
    type: "clickTrigger" | "responsive",
  ) => {
    // Sider emits a responsive event while it mounts. It reflects the current
    // viewport rather than a user choice, so saving it would overwrite the
    // remembered state on every refresh.
    if (type !== "clickTrigger") return;

    setSidebarCollapsed(collapsed);
    writePref(LOCAL_STORAGE_KEYS.sidebarCollapsed, collapsed, sidebarCollapsedCodec);
  };

  return (
    <Layout className="lr-app-shell">
      <Layout>
        <Sider
          className="lr-app-sider"
          theme={mode === "dark" ? "dark" : "light"}
          width={180}
          collapsible
          breakpoint="md"
          collapsedWidth={48}
          collapsed={sidebarBelowBreakpoint || sidebarCollapsed}
          onCollapse={handleSidebarCollapse}
          onBreakpoint={setSidebarBelowBreakpoint}
        >
          <div className="lr-app-brand">
            <img src="/icon1.png" alt="直播录制台" draggable={false} />
            <span>直播录制台</span>
          </div>
          <Menu
            mode="inline"
            selectedKeys={[
              ITEMS.find((i) => selectedPath.startsWith(i.key))?.key ?? "",
            ]}
            items={ITEMS}
            onClick={({ key }) => {
              const destination = String(key);
              // Browser history may already have changed while React still shows the previous route.
              if (destination === pathname && destination === window.location.pathname && !isPending) return;
              if (destination === "/rooms" || destination === "/history") {
                // These routes can commit their shell without rendering the list.
                void navigate(destination, { flushSync: true });
              } else {
                setPendingPath(destination);
                startTransition(() => navigate(destination));
              }
            }}
            className="lr-app-menu"
          />
          <AppVersion />
        </Sider>
        <Content
          ref={contentRef}
          className="lr-app-content"
        >
          <div className="lr-app-content__inner">
            {/* Keep navigation and the status bar alive when one page fails. */}
            <LazyRouteErrorBoundary key={pathname}>
              <Suspense fallback={<RouteLoading />}>
                <Outlet />
              </Suspense>
            </LazyRouteErrorBoundary>
          </div>
          {isPending ? (
            <div
              role="status"
              aria-label="正在加载页面"
              className="lr-route-pending"
            >
              <Spin />
            </div>
          ) : null}
        </Content>
      </Layout>
      <Footer
        className="lr-app-footer"
      >
        <StatusBar />
      </Footer>
      {activeModal && activeModalRoom ? (
        <DeferredPreviewModal
          room={activeModalRoom}
          defaultWidth={activeModal.defaultWidth}
          enableHighlights={activeModal.enableHighlights}
          onClose={closeModal}
        />
      ) : null}
    </Layout>
  );
}
