import { RouterProvider } from "react-aria-components";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useHref,
  useNavigate,
} from "react-router";
import Layout from "./components/layout";
import PageContainer from "./components/page/container";
import {
  EnvironmentGuard,
  EnvironmentRedirect,
} from "./components/project/env-switcher";
import { RequireAuth } from "./lib/auth";
import AdminAccess from "./pages/admin/access";
import AdminSettings from "./pages/admin/settings";
import Login from "./pages/login/index";
import PluginDetail from "./pages/plugins/detail";
import Plugins from "./pages/plugins/index";
import Projects from "./pages/projects/index";
import Components from "./pages/projects/components/index";
import ProjectSettings from "./pages/projects/settings/index";
import SharedVariables from "./pages/projects/variables/index";
import Registries from "./pages/registries/index";

function AppRoutes() {
  const navigate = useNavigate();

  return (
    <RouterProvider navigate={navigate} useHref={useHref}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          element={
            <RequireAuth>
              <Layout />
            </RequireAuth>
          }
        >
          <Route element={<PageContainer />}>
            <Route path="/" element={<Projects />} />
            <Route path="/projects" element={<Projects />} />
            <Route path="/registries" element={<Registries />} />
            <Route path="/plugins" element={<Plugins />} />
            <Route path="/plugins/:name" element={<PluginDetail />} />
            <Route path="/admin/access" element={<AdminAccess />} />
            <Route path="/admin/settings" element={<AdminSettings />} />
          </Route>
          <Route path="/projects/:project">
            <Route index element={<Navigate to="components" replace />} />
            <Route
              path="components"
              element={
                <EnvironmentRedirect page="components">
                  <Components />
                </EnvironmentRedirect>
              }
            />
            <Route
              path="variables"
              element={<EnvironmentRedirect page="variables" />}
            />
            <Route path="environments/:env" element={<EnvironmentGuard />}>
              <Route index element={<Navigate to="components" replace />} />
              <Route path="components" element={<Components />} />
              <Route element={<PageContainer />}>
                <Route path="variables" element={<SharedVariables />} />
              </Route>
            </Route>
            <Route element={<PageContainer wide />}>
              <Route path="settings" element={<ProjectSettings />} />
            </Route>
          </Route>
        </Route>
      </Routes>
    </RouterProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
