import { retryableLazy } from "./retryableLazy";
import { Suspense } from "react";
import { createRoutesFromElements, Navigate, Outlet, Route } from "react-router-dom";
import App, { SetupGuard } from "../App";
import AppLayout from "../components/AppLayout";
import LazyRouteErrorBoundary from "../components/LazyRouteErrorBoundary";
import RouteLoading from "../components/RouteLoading";
import Rooms from "../pages/Rooms";
import History from "../pages/History";
import Monitor from "../pages/Monitor";
import Startup from "../pages/Startup";
import StartupDiagnostics from "../pages/StartupDiagnostics";
import { getRouteLoader } from "./preload";

// Descendant <Routes> would switch useNavigate to the history navigator,
// which drops flushSync before the data router receives the sidebar click.
export const appRoutes = createRoutesFromElements(
  <Route element={<App />}>
    <Route path="/startup" element={<Startup />} />
    <Route path="/startup-diagnostics" element={<StartupDiagnostics />} />
    <Route element={<SetupGuard />}>
      <Route
        element={
          <LazyRouteErrorBoundary>
            <Suspense fallback={<RouteLoading />}>
              <Outlet />
            </Suspense>
          </LazyRouteErrorBoundary>
        }
      >
        <Route path="/setup" Component={retryableLazy(() => import("../pages/Setup"))} />
      </Route>
      <Route element={<AppLayout />}>
        <Route path="/rooms" element={<Rooms />} />
        <Route path="/monitor" element={<Monitor />} />
        <Route path="/history" element={<History />} />
        <Route path="/recovery" Component={retryableLazy(getRouteLoader("/recovery"))} />
        <Route path="/stats" Component={retryableLazy(getRouteLoader("/stats"))} />
        <Route path="/wall" Component={retryableLazy(getRouteLoader("/wall"))} />
        <Route path="/settings" Component={retryableLazy(getRouteLoader("/settings"))} />
      </Route>
    </Route>
    <Route path="/" element={<Navigate to="/monitor" replace />} />
    <Route path="*" element={<Navigate to="/monitor" replace />} />
  </Route>,
);
