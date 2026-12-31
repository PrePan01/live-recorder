import { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Layout, Menu } from "antd";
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
import PreviewHost from "./preview/PreviewHost";

import { reportError } from "../utils/error/errorDiagnostics";
import { readPref, writePref, type PrefCodec } from "../utils/prefStorage";

const { Sider, Content, Footer } = Layout;

const sidebarCollapsedCodec: PrefCodec<boolean> = {
  read: (raw) => raw === "true",
  write: (value) => String(value),
};

function readSidebarCollapsed() {
  return readPref(
    LOCAL_STORAGE_KEYS.sidebarCollapsed,
    false,
    sidebarCollapsedCodec,
  );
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
  const selectedItem = ITEMS.find((item) => pathname.startsWith(item.key));
  const committedPath = useRef(pathname);
  const navigationId = useRef(0);
  const { mode } = useAppTheme();
  const [sidebarCollapsed, setSidebarCollapsed] =
    useState(readSidebarCollapsed);
  useEffect(() => {
    const restore = () => setSidebarCollapsed(readSidebarCollapsed());
    window.addEventListener("lr-sidebar-restored", restore);
    return () => window.removeEventListener("lr-sidebar-restored", restore);
  }, []);
  const [sidebarBelowBreakpoint, setSidebarBelowBreakpoint] = useState(false);

  useLayoutEffect(() => {
    committedPath.current = pathname;
    contentRef.current?.scrollTo({ top: 0, left: 0 });
  }, [pathname]);

  function selectPage(key: string) {
    if (key === pathname && key === window.location.pathname) return;
    // A blocked settings change keeps the old URL. A lazy page commits its
    // loading boundary immediately, independently of the module download.
    const id = ++navigationId.current;
    const navigation = navigate(key, { flushSync: true });
    let phase = navigation ? "未结束" : "未返回导航任务";
    void navigation?.then(
      () => { phase = "已结束"; },
      (error) => {
        phase = "失败";
        reportError("navigation.error", error);
      },
    );

    // Only the mismatch timer depends on the URL having changed synchronously.
    if (window.location.pathname !== key || committedPath.current === key) return;
    window.setTimeout(() => {
      if (
        !contentRef.current ||
        navigationId.current !== id ||
        window.location.pathname !== key ||
        committedPath.current === key
      ) return;
      reportError(
        "navigation.commit",
        `页面未切换 ${committedPath.current} → ${key}，导航${phase}，窗口${document.visibilityState}`,
      );
    }, 3000);
  }

  const handleSidebarCollapse = (
    collapsed: boolean,
    type: "clickTrigger" | "responsive",
  ) => {
    if (type !== "clickTrigger") return;

    setSidebarCollapsed(collapsed);
    writePref(
      LOCAL_STORAGE_KEYS.sidebarCollapsed,
      collapsed,
      sidebarCollapsedCodec,
    );
  };

  const title = selectedItem?.label ?? (pathname === "/recovery" ? "自愈工作台" : undefined);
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
            selectedKeys={[selectedItem?.key ?? ""]}
            items={ITEMS}
            onClick={({ key }) => selectPage(key)}
            className="lr-app-menu"
          />
          <AppVersion />
        </Sider>
        <Content ref={contentRef} className="lr-app-content">
          <div className="lr-app-content__inner">
            {/* Keep navigation and the status bar alive when one page fails. */}
            <LazyRouteErrorBoundary key={pathname}>
              <Suspense fallback={<RouteLoading title={title} />}>
                <Outlet />
              </Suspense>
            </LazyRouteErrorBoundary>
          </div>
        </Content>
      </Layout>
      <Footer className="lr-app-footer">
        <StatusBar />
      </Footer>
      <PreviewHost />
    </Layout>
  );
}
