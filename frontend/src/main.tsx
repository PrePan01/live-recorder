import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "dayjs/locale/zh-cn";
import dayjs from "dayjs";
import App from "./App";
import { AppThemeProvider } from "./theme";
import AppErrorBoundary from "./components/AppErrorBoundary";
import ReactMountedMarker from "./components/ReactMountedMarker";
import { bridge, useBootStore } from "./stores/bootStore";
import { useServiceStore } from "./stores/serviceStore";
import "./styles/index.css";

dayjs.locale("zh-cn");

if (bridge.isDesktop) {
  void useBootStore
    .getState()
    .boot()
    .then(() => {
      const service = useServiceStore.getState();
      if (useBootStore.getState().state === "ready" && !service.status) {
        void service.fetchStatus();
      }
    });
}

console.log("[live-recorder] main.tsx executing, rendering React root...");

const router = createBrowserRouter([{ path: "*", element: <App /> }]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReactMountedMarker />
    <ConfigProvider locale={zhCN}>
      <AppThemeProvider>
        <AntdApp>
          <AppErrorBoundary>
            <RouterProvider router={router} />
          </AppErrorBoundary>
        </AntdApp>
      </AppThemeProvider>
    </ConfigProvider>
  </StrictMode>,
);
