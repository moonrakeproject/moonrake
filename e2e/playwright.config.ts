import { defineConfig } from "@playwright/test";

import {
  BASE_URL,
  DEX_HOST,
  DEX_PORT,
  FORWARD_PORT,
  KUBECONFIG,
  MOONRAKE_NAMESPACE,
  MOONRAKE_URL,
  storageState,
} from "./config.ts";

const kubectl = `kubectl --kubeconfig "${KUBECONFIG}"`;

export default defineConfig({
  testDir: "./src/specs",
  fullyParallel: true,
  workers: process.env.PW_WORKERS ? Number(process.env.PW_WORKERS) : undefined,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: "list",
  webServer: [
    ...(MOONRAKE_URL
      ? []
      : [
          {
            command: `${kubectl} -n ${MOONRAKE_NAMESPACE} port-forward svc/moonrake-ui ${FORWARD_PORT}:8080`,
            url: `${BASE_URL}/healthz`,
            reuseExistingServer: true,
            timeout: 60_000,
          },
        ]),
    {
      command: `${kubectl} -n dex port-forward svc/dex ${DEX_PORT}:${DEX_PORT}`,
      url: `http://localhost:${DEX_PORT}/dex/.well-known/openid-configuration`,
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    // The UI redirects to Dex at its in-cluster address; send the browser to
    // the port-forward instead.
    launchOptions: {
      args: [`--host-resolver-rules=MAP ${DEX_HOST} 127.0.0.1`],
    },
  },
  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts/ },
    // Schedule the serial plugin chain before `chromium` so a worker starts the
    // critical path immediately after `setup` while other workers run `chromium`.
    {
      name: "plugins-lifecycle",
      dependencies: ["setup"],
      testMatch: /plugins-lifecycle\.spec\.ts/,
      fullyParallel: false,
      use: { browserName: "chromium", storageState: storageState("admin") },
    },
    {
      name: "plugins-rbac-and-actions",
      dependencies: ["plugins-lifecycle"],
      testMatch: /plugins-rbac-and-actions\.spec\.ts/,
      fullyParallel: false,
      use: { browserName: "chromium", storageState: storageState("admin") },
    },
    {
      name: "plugins-upgrade-and-isolation",
      dependencies: ["plugins-rbac-and-actions"],
      testMatch: /plugins-upgrade-and-isolation\.spec\.ts/,
      fullyParallel: false,
      use: { browserName: "chromium", storageState: storageState("admin") },
    },
    {
      name: "chromium",
      dependencies: ["setup"],
      testIgnore: /plugins-.*\.spec\.ts/,
      use: { browserName: "chromium", storageState: storageState("admin") },
    },
  ],
});
