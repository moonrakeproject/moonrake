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
import {
  ExtensionProvider,
  extensionHelpers,
  type MoonrakeExtension,
  useExtensions,
} from "./extensions";
import { RequireAuth } from "./lib/auth";
import AdminAccess from "./pages/admin/access";
import AdminSettings from "./pages/admin/settings";
import Login from "./pages/login/index";
import PluginDetail from "./pages/plugins/detail";
import Plugins from "./pages/plugins/index";
import Components from "./pages/projects/components/index";
import Projects from "./pages/projects/index";
import ProjectSettings from "./pages/projects/settings/index";
import SharedVariables from "./pages/projects/variables/index";
import Registries from "./pages/registries/index";
import SecretStoresPage from "./pages/secrets/index";

export interface MoonrakeAppArgs {
  readonly extensions?: readonly MoonrakeExtension[];
}

function AppRoutes() {
  const navigate = useNavigate();
  const extRoutes = extensionHelpers.collectRoutes(useExtensions());
  const defaultExtRoutes = extRoutes.filter(
    (r) => (r.container ?? "default") === "default",
  );
  const wideExtRoutes = extRoutes.filter((r) => r.container === "wide");
  const bareExtRoutes = extRoutes.filter((r) => r.container === "none");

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
            <Route path="/secrets" element={<SecretStoresPage />} />
            <Route path="/plugins" element={<Plugins />} />
            <Route path="/plugins/:name" element={<PluginDetail />} />
            <Route path="/admin/access" element={<AdminAccess />} />
            <Route path="/admin/settings" element={<AdminSettings />} />
            {defaultExtRoutes.map((r) => (
              <Route key={r.path} path={r.path} element={r.element} />
            ))}
          </Route>
          {wideExtRoutes.length > 0 && (
            <Route element={<PageContainer wide />}>
              {wideExtRoutes.map((r) => (
                <Route key={r.path} path={r.path} element={r.element} />
              ))}
            </Route>
          )}
          {bareExtRoutes.map((r) => (
            <Route key={r.path} path={r.path} element={r.element} />
          ))}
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
            <Route element={<PageContainer />}>
              <Route path="settings" element={<ProjectSettings />} />
            </Route>
          </Route>
        </Route>
      </Routes>
    </RouterProvider>
  );
}

export function MoonrakeApp({ extensions }: MoonrakeAppArgs = {}) {
  return (
    <ExtensionProvider extensions={extensions}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </ExtensionProvider>
  );
}

export default MoonrakeApp;
