import assert from "node:assert/strict";
import test from "node:test";
import type { DefinedPanel } from "@moonrake/plugin";
import type { ComponentType } from "react";
import type { Component, EnvVar, Plugin } from "../src/lib/api/types.ts";
import { pluginPanels } from "../src/lib/plugins/panels.ts";
import { preferences, type StorageLike } from "../src/lib/preferences-store.ts";

function makePlugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    name: "postgres",
    ref: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
    scope: { type: "Cluster" },
    enabled: true,
    approvedCapabilities: [],
    status: {
      phase: "Ready",
      version: "1.0.0",
      resolvedDigest: "sha256:abcdef1234567890",
      uiEntry: "entry.js",
      panels: [],
      actions: [],
    },
    ...overrides,
  };
}

function makeComponent(
  name: string,
  spec: Partial<Component["spec"]> = {},
): Component {
  return {
    name,
    createdAt: "2026-01-01T00:00:00Z",
    spec: {
      plugin: "postgres",
      componentType: "postgres",
      ...spec,
    },
    status: {},
  };
}

function DummyPanel(): null {
  return null;
}

function makePanel(
  overrides: Partial<DefinedPanel> & { readonly id: string; readonly title: string },
): DefinedPanel {
  return {
    componentTypes: ["postgres"],
    component: async () => ({ default: DummyPanel }),
    ...overrides,
  };
}

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

test("loadPluginEntry loads entry.js once per plugin@digest or dev URL and caches results", async () => {
  const cache = new Map<string, Promise<readonly DefinedPanel[]>>();
  const resolvedCache = new Map<string, readonly DefinedPanel[]>();
  const importedUrls: string[] = [];

  const pgPanel = makePanel({ id: "query", title: "Query" });
  const devPanel = makePanel({ id: "dev-panel", title: "Dev Panel" });

  const importer = async (url: string): Promise<unknown> => {
    importedUrls.push(url);
    if (url.includes("/dev/ui/")) {
      return { default: [devPanel] };
    }
    return { default: [pgPanel] };
  };

  const pgPlugin = makePlugin();
  assert.equal(
    pluginPanels.getPluginEntryCacheKey(pgPlugin),
    "postgres@sha256:abcdef1234567890",
  );

  const first = await pluginPanels.loadPluginEntry({
    plugin: pgPlugin,
    importer,
    cache,
    resolvedCache,
  });
  const second = await pluginPanels.loadPluginEntry({
    plugin: pgPlugin,
    importer,
    cache,
    resolvedCache,
  });

  assert.equal(first.length, 1);
  assert.equal(first[0]?.id, "query");
  assert.deepEqual(second, first);
  assert.deepEqual(importedUrls, [
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/entry.js",
  ]);

  // Dev plugin caches by dev session URL.
  const devPlugin = makePlugin({
    name: "dev-pg",
    ref: "http://127.0.0.1:5173",
    dev: true,
    status: {
      phase: "Ready",
      resolvedDigest: "dev",
      uiEntry: "entry.js",
    },
  });
  assert.equal(
    pluginPanels.getPluginEntryCacheKey(devPlugin),
    "/api/plugins/dev-pg/dev/ui/entry.js",
  );

  const devLoaded = await pluginPanels.loadPluginEntry({
    plugin: devPlugin,
    importer,
    cache,
    resolvedCache,
  });
  await pluginPanels.loadPluginEntry({
    plugin: devPlugin,
    importer,
    cache,
    resolvedCache,
  });

  assert.equal(devLoaded.length, 1);
  assert.equal(devLoaded[0]?.id, "dev-panel");
  assert.deepEqual(importedUrls, [
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/entry.js",
    "/api/plugins/dev-pg/dev/ui/entry.js",
  ]);
});

test("loadPluginEntry isolates broken modules, non-array exports, and invalid entries", async () => {
  const warnings: string[] = [];
  const warn = (msg: string) => {
    warnings.push(msg);
  };

  // 1. Dynamic import throws (network failure / syntax error)
  const brokenPlugin = makePlugin({ name: "broken" });
  const brokenResult = await pluginPanels.loadPluginEntry({
    plugin: brokenPlugin,
    cache: new Map(),
    resolvedCache: new Map(),
    warn,
    importer: async () => {
      throw new Error("404 Not Found");
    },
  });
  assert.deepEqual(brokenResult, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /Failed to load plugin UI entry/);

  // 2. Module default export is not an array
  const nonArrayResult = await pluginPanels.loadPluginEntry({
    plugin: makePlugin({ name: "bad-export" }),
    cache: new Map(),
    resolvedCache: new Map(),
    warn,
    importer: async () => ({ default: { notAnArray: true } }),
  });
  assert.deepEqual(nonArrayResult, []);
  assert.equal(warnings.length, 2);

  // 3. Array contains one valid panel and one malformed panel
  const validPanel = makePanel({ id: "valid", title: "Valid" });
  const partialResult = await pluginPanels.loadPluginEntry({
    plugin: makePlugin({ name: "partial" }),
    cache: new Map(),
    resolvedCache: new Map(),
    warn,
    importer: async () => ({
      default: [
        validPanel,
        { id: "missing-component", title: "Bad", componentTypes: ["*"] },
      ],
    }),
  });
  assert.equal(partialResult.length, 1);
  assert.equal(partialResult[0]?.id, "valid");
  assert.equal(warnings.length, 3);
});

test("evaluatePanelVisible evaluates can proxy, settings, component, defaults, and isolates throws", () => {
  const allowedActions = pluginPanels.extractAllowedActionsForPlugin({
    pluginName: "postgres",
    actions: {
      "postgres.query": true,
      "postgres.backups-list": true,
      "postgres.backups-create": false,
      "redis.flush": true,
    },
  });

  const component = {
    name: "primary-db",
    type: "postgres",
    project: "acme",
    environment: "prod",
  };
  const settings = { backupsEnabled: true, version: "16" };

  // Omitted visible defaults to true
  assert.equal(
    pluginPanels.evaluatePanelVisible({
      panel: makePanel({ id: "overview", title: "Overview" }),
      pluginName: "postgres",
      allowedActions,
      settings,
      component,
    }),
    true,
  );

  // Nested action proxy (can.backups.list()) + settings + component check
  const backupsPanel = makePanel({
    id: "backups",
    title: "Backups",
    visible: ({ can, settings: s, component: c }) => {
      const backupsNode = can.backups;
      const listFn: unknown =
        backupsNode !== undefined
          ? Reflect.get(backupsNode, "list")
          : undefined;
      const createFn: unknown =
        backupsNode !== undefined
          ? Reflect.get(backupsNode, "create")
          : undefined;
      const listAllowed = typeof listFn === "function" ? listFn() : false;
      const createAllowed = typeof createFn === "function" ? createFn() : false;
      return (
        listAllowed &&
        !createAllowed &&
        s.backupsEnabled === true &&
        c.name === "primary-db" &&
        c.type === "postgres" &&
        c.project === "acme" &&
        c.environment === "prod"
      );
    },
  });

  assert.equal(
    pluginPanels.evaluatePanelVisible({
      panel: backupsPanel,
      pluginName: "postgres",
      allowedActions,
      settings,
      component,
    }),
    true,
  );

  // Denied action hides panel; other plugin's actions do not leak
  const deniedPanel = makePanel({
    id: "flush",
    title: "Flush",
    visible: ({ can }) =>
      typeof can.flush === "function" ? can.flush() : false,
  });
  assert.equal(
    pluginPanels.evaluatePanelVisible({
      panel: deniedPanel,
      pluginName: "postgres",
      allowedActions,
      settings,
      component,
    }),
    false,
  );

  // Throwing visible() defaults to false and logs warning
  const warnings: string[] = [];
  const throwingPanel = makePanel({
    id: "boom",
    title: "Boom",
    visible: () => {
      throw new Error("plugin bug");
    },
  });
  assert.equal(
    pluginPanels.evaluatePanelVisible({
      panel: throwingPanel,
      pluginName: "postgres",
      allowedActions,
      settings,
      component,
      warn: (msg) => warnings.push(msg),
    }),
    false,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /visible\(\) threw an error/);
});

test("loadLazyPanelComponent fetches chunk once, caches resolved component, and clears cache on error", async () => {
  const cache = new Map<string, Promise<ComponentType>>();
  const resolvedCache = new Map<string, ComponentType>();
  let calls = 0;

  const loader = async () => {
    calls += 1;
    return { default: DummyPanel };
  };

  const first = await pluginPanels.loadLazyPanelComponent({
    cacheKey: "postgres@sha256:abc:backups",
    loader,
    cache,
    resolvedCache,
  });
  const second = await pluginPanels.loadLazyPanelComponent({
    cacheKey: "postgres@sha256:abc:backups",
    loader,
    cache,
    resolvedCache,
  });

  assert.equal(first, DummyPanel);
  assert.equal(second, DummyPanel);
  assert.equal(calls, 1);
  assert.equal(
    pluginPanels.getCachedPanelComponent(
      "postgres@sha256:abc:backups",
      resolvedCache,
    ),
    DummyPanel,
  );

  // Failed load clears cache so subsequent retry succeeds
  let attempt = 0;
  const flakyLoader = async () => {
    attempt += 1;
    if (attempt === 1) {
      throw new Error("transient chunk error");
    }
    return { default: DummyPanel };
  };

  await assert.rejects(
    () =>
      pluginPanels.loadLazyPanelComponent({
        cacheKey: "postgres@sha256:abc:flaky",
        loader: flakyLoader,
        cache,
        resolvedCache,
      }),
    /transient chunk error/,
  );
  assert.equal(cache.has("postgres@sha256:abc:flaky"), false);

  const recovered = await pluginPanels.loadLazyPanelComponent({
    cacheKey: "postgres@sha256:abc:flaky",
    loader: flakyLoader,
    cache,
    resolvedCache,
  });
  assert.equal(recovered, DummyPanel);
  assert.equal(attempt, 2);
});

test("uniform tab ordering places component tabs, core tabs, divider, and shared tabs with Customize hiding", () => {
  const storage = createMemoryStorage();
  const user = "alice";

  const pgPlugin = makePlugin({
    name: "postgres",
    status: {
      phase: "Ready",
      resolvedDigest: "sha256:1111",
      uiEntry: "entry.js",
    },
  });
  const monitorPlugin = makePlugin({
    name: "monitor",
    status: {
      phase: "Ready",
      resolvedDigest: "sha256:2222",
      uiEntry: "entry.js",
    },
  });

  const pgPanels: readonly DefinedPanel[] = [
    makePanel({
      id: "query",
      title: "Query",
      componentTypes: ["postgres"],
      visible: ({ can }) =>
        typeof can.query === "function" ? can.query() : false,
    }),
    makePanel({
      id: "backups",
      title: "Backups",
      componentTypes: ["postgres"],
    }),
    makePanel({
      id: "hidden-by-rbac",
      title: "Admin Tools",
      componentTypes: ["postgres"],
      visible: ({ can }) =>
        typeof can.admin === "function" ? can.admin() : false,
    }),
  ];

  const monitorPanels: readonly DefinedPanel[] = [
    makePanel({
      id: "pg-inspector",
      title: "PG Inspector",
      componentTypes: ["postgres/postgres"],
    }),
    makePanel({
      id: "metrics",
      title: "Metrics",
      componentTypes: ["*"],
    }),
    makePanel({
      id: "traces",
      title: "Traces",
      componentTypes: ["*"],
    }),
  ];

  const loadedEntries = new Map<string, readonly DefinedPanel[]>([
    ["postgres@sha256:1111", pgPanels],
    ["monitor@sha256:2222", monitorPanels],
  ]);

  const component = makeComponent("primary-db", {
    plugin: "postgres",
    componentType: "postgres",
  });
  const coreTabs = [
    { id: "settings", label: "Settings" },
    { id: "logs", label: "Logs" },
    { id: "events", label: "Events" },
  ];

  const resolveAndBuild = () => {
    const userPrefs = preferences.load({ user, storage });
    const resolved = pluginPanels.resolveDrawerPluginPanels({
      plugins: [pgPlugin, monitorPlugin],
      loadedEntries,
      component,
      project: "acme",
      environment: "prod",
      settings: {},
      actionCapabilities: {
        "postgres.query": true,
        "postgres.admin": false,
      },
      isPanelHidden: (pluginName, panelId) =>
        userPrefs.hiddenPanels.includes(
          preferences.panelKey(pluginName, panelId),
        ),
    });

    const ordered = pluginPanels.buildDrawerTabOrder({
      componentTabs: resolved.visibleComponentPanels.map((e) => ({
        id: e.tabId,
        label: e.panel.title,
      })),
      coreTabs,
      sharedTabs: resolved.visibleSharedPanels.map((e) => ({
        id: e.tabId,
        label: e.panel.title,
      })),
    });

    return { resolved, ordered };
  };

  // 1. Default: [Query, Backups, PG Inspector] -> [Settings, Logs, Events] -> | -> [Metrics, Traces]
  const initial = resolveAndBuild();
  assert.deepEqual(
    initial.ordered.map((item) => ({
      id: item.tab.id,
      dividerBefore: item.dividerBefore,
    })),
    [
      { id: "plugin:postgres:query", dividerBefore: false },
      { id: "plugin:postgres:backups", dividerBefore: false },
      { id: "plugin:monitor:pg-inspector", dividerBefore: false },
      { id: "settings", dividerBefore: false },
      { id: "logs", dividerBefore: false },
      { id: "events", dividerBefore: false },
      { id: "plugin:monitor:metrics", dividerBefore: true },
      { id: "plugin:monitor:traces", dividerBefore: false },
    ],
  );
  assert.equal(initial.resolved.hiddenPanelCount, 0);
  assert.equal(initial.resolved.allMatchedPanels.length, 5);

  // 2. Hide one component tab (backups) and one shared tab (metrics) via Customize
  preferences.togglePanel({
    user,
    plugin: "postgres",
    panelId: "backups",
    storage,
  });
  preferences.togglePanel({
    user,
    plugin: "monitor",
    panelId: "metrics",
    storage,
  });

  const afterPartialHide = resolveAndBuild();
  assert.deepEqual(
    afterPartialHide.ordered.map((item) => ({
      id: item.tab.id,
      dividerBefore: item.dividerBefore,
    })),
    [
      { id: "plugin:postgres:query", dividerBefore: false },
      { id: "plugin:monitor:pg-inspector", dividerBefore: false },
      { id: "settings", dividerBefore: false },
      { id: "logs", dividerBefore: false },
      { id: "events", dividerBefore: false },
      { id: "plugin:monitor:traces", dividerBefore: true },
    ],
  );
  assert.equal(afterPartialHide.resolved.hiddenPanelCount, 2);

  // 3. Hide the remaining shared tab (traces) -> divider disappears completely!
  preferences.togglePanel({
    user,
    plugin: "monitor",
    panelId: "traces",
    storage,
  });

  const afterAllSharedHidden = resolveAndBuild();
  assert.deepEqual(
    afterAllSharedHidden.ordered.map((item) => ({
      id: item.tab.id,
      dividerBefore: item.dividerBefore,
    })),
    [
      { id: "plugin:postgres:query", dividerBefore: false },
      { id: "plugin:monitor:pg-inspector", dividerBefore: false },
      { id: "settings", dividerBefore: false },
      { id: "logs", dividerBefore: false },
      { id: "events", dividerBefore: false },
    ],
  );
  assert.equal(afterAllSharedHidden.resolved.hiddenPanelCount, 3);
  assert.equal(
    afterAllSharedHidden.ordered.some((item) => item.dividerBefore),
    false,
  );
});

test("loadPluginEntry evicts cache on transient failure so subsequent retry recovers", async () => {
  const cache = new Map<string, Promise<readonly DefinedPanel[]>>();
  const resolvedCache = new Map<string, readonly DefinedPanel[]>();
  const warnings: string[] = [];
  let attempts = 0;

  const pgPlugin = makePlugin({ name: "flaky-pg" });
  const cacheKey = pluginPanels.getPluginEntryCacheKey(pgPlugin);
  assert.ok(cacheKey);

  const pgPanel = makePanel({ id: "query", title: "Query" });
  const importer = async (): Promise<unknown> => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("503 Service Unavailable");
    }
    return { default: [pgPanel] };
  };

  const first = await pluginPanels.loadPluginEntry({
    plugin: pgPlugin,
    importer,
    cache,
    resolvedCache,
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(first, []);
  assert.equal(warnings.length, 1);
  // Transient failure must evict both caches so retry works without full page reload.
  assert.equal(cache.has(cacheKey), false);
  assert.equal(resolvedCache.has(cacheKey), false);

  const second = await pluginPanels.loadPluginEntry({
    plugin: pgPlugin,
    importer,
    cache,
    resolvedCache,
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(attempts, 2);
  assert.equal(second.length, 1);
  assert.equal(second[0]?.id, "query");
  assert.equal(resolvedCache.get(cacheKey), second);
});

test("resolveDrawerPluginPanels keeps degraded and disabled plugin panels reachable from static metadata", () => {
  const component = makeComponent("primary-db", {
    plugin: "postgres",
    componentType: "postgres",
  });

  // 1. Degraded plugin with static status.panels metadata exposes its tabs without loading JS.
  const degradedPg = makePlugin({
    name: "postgres",
    enabled: true,
    status: {
      phase: "Degraded",
      resolvedDigest: "sha256:dead",
      uiEntry: "entry.js",
      panels: [
        { id: "query", title: "Query", componentTypes: ["postgres"] },
        { id: "backups", title: "Backups", componentTypes: ["postgres"] },
      ],
    },
  });
  const disabledMonitor = makePlugin({
    name: "monitor",
    enabled: false,
    status: {
      phase: "Ready",
      resolvedDigest: "sha256:beef",
      uiEntry: "entry.js",
      panels: [{ id: "metrics", title: "Metrics", componentTypes: ["*"] }],
    },
  });
  const pendingApproval = makePlugin({
    name: "unapproved",
    enabled: true,
    status: {
      phase: "PendingApproval",
      resolvedDigest: "sha256:cafe",
      uiEntry: "entry.js",
      panels: [{ id: "secret", title: "Secret", componentTypes: ["*"] }],
    },
  });

  const resolved = pluginPanels.resolveDrawerPluginPanels({
    plugins: [degradedPg, disabledMonitor, pendingApproval],
    loadedEntries: new Map(),
    component,
    project: "acme",
    environment: "prod",
    settings: {},
    actionCapabilities: {},
    isPanelHidden: () => false,
  });

  assert.deepEqual(
    resolved.visibleComponentPanels.map((p) => p.tabId),
    ["plugin:postgres:query", "plugin:postgres:backups"],
  );
  assert.deepEqual(
    resolved.visibleSharedPanels.map((p) => p.tabId),
    ["plugin:monitor:metrics"],
  );

  // 2. Component's own degraded/disabled plugin with empty static panels still surfaces a status notice tab.
  const degradedNoPanels = makePlugin({
    name: "postgres",
    enabled: false,
    status: {
      phase: "Failed",
      panels: [],
    },
  });
  const fallbackResolved = pluginPanels.resolveDrawerPluginPanels({
    plugins: [degradedNoPanels],
    loadedEntries: new Map(),
    component,
    project: "acme",
    environment: "prod",
    settings: {},
    actionCapabilities: {},
    isPanelHidden: () => false,
  });
  assert.equal(fallbackResolved.visibleComponentPanels.length, 1);
  assert.equal(
    fallbackResolved.visibleComponentPanels[0]?.tabId,
    "plugin:postgres:plugin-status",
  );
  assert.equal(
    fallbackResolved.visibleComponentPanels[0]?.panel.title,
    "Plugin disabled",
  );
});

test("resolvePluginAssetUrl builds encoded URLs for valid paths and rejects traversal segments", () => {
  const plugin = makePlugin();

  // Valid simple, nested, leading-slash, dot-in-filename, and special-char paths
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "entry.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/entry.js",
  );
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "assets/chunks/panel.v1.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/chunks/panel.v1.js",
  );
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "///assets//entry.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/entry.js",
  );
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "  assets/my panel.js  "),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/my%20panel.js",
  );
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "assets/a..b.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/a..b.js",
  );
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "assets/.hidden.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/.hidden.js",
  );
  // Encoded query/fragment/percent characters cannot inject URL syntax or dot segments
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(plugin, "assets/%2e%2e/a?b#c.js"),
    "/api/plugins/postgres/sha256:abcdef1234567890/ui/assets/%252e%252e/a%3Fb%23c.js",
  );

  // Dev tunnel plugin uses "dev" digest segment
  const devPlugin = makePlugin({
    name: "dev-pg",
    dev: true,
    status: {
      phase: "Ready",
      resolvedDigest: "dev",
      uiEntry: "entry.js",
    },
  });
  assert.equal(
    pluginPanels.resolvePluginAssetUrl(devPlugin, "chunks/panel.js"),
    "/api/plugins/dev-pg/dev/ui/chunks/panel.js",
  );

  // Empty, whitespace, slash-only, dot, parent, backslash, and NUL paths are rejected
  const invalidPaths = [
    "",
    "   ",
    "/",
    "///",
    ".",
    "..",
    "./entry.js",
    "../entry.js",
    "/../entry.js",
    "/./entry.js",
    "assets/./entry.js",
    "assets/../entry.js",
    "assets/..",
    "assets/.",
    "../../api/admin",
    "..\\entry.js",
    "assets\\entry.js",
    "assets/..\\secret.js",
    "\\entry.js",
    "entry.js\0.png",
  ];
  for (const invalidPath of invalidPaths) {
    assert.equal(
      pluginPanels.resolvePluginAssetUrl(plugin, invalidPath),
      null,
      `expected ${JSON.stringify(invalidPath)} to be rejected`,
    );
  }

  // Unsafe plugin names and digest segments are also rejected
  for (const badName of ["", "   ", ".", "..", "a/b", "a\\b", "pg\0x"]) {
    assert.equal(
      pluginPanels.resolvePluginAssetUrl(
        makePlugin({ name: badName }),
        "entry.js",
      ),
      null,
      `expected plugin name ${JSON.stringify(badName)} to be rejected`,
    );
  }

  for (const badDigest of [
    "",
    "   ",
    ".",
    "..",
    "sha256:abc/../def",
    "sha256:abc\\def",
    "sha256:abc\0def",
  ]) {
    assert.equal(
      pluginPanels.resolvePluginAssetUrl(
        makePlugin({
          status: {
            phase: "Ready",
            resolvedDigest: badDigest,
            uiEntry: "entry.js",
          },
        }),
        "entry.js",
      ),
      null,
      `expected digest ${JSON.stringify(badDigest)} to be rejected`,
    );
  }
});

test("loadPluginEntry skips dynamic import when uiEntry contains traversal segments", async () => {
  let importCalled = false;
  let beforeImportCalled = false;

  const maliciousPlugin = makePlugin({
    status: {
      phase: "Ready",
      resolvedDigest: "sha256:abcdef1234567890",
      uiEntry: "../../../../api/session",
    },
  });

  assert.equal(pluginPanels.resolvePluginEntryUrl(maliciousPlugin), null);
  assert.equal(pluginPanels.getPluginEntryCacheKey(maliciousPlugin), null);

  const panels = await pluginPanels.loadPluginEntry({
    plugin: maliciousPlugin,
    cache: new Map(),
    resolvedCache: new Map(),
    beforeImport: () => {
      beforeImportCalled = true;
    },
    importer: async () => {
      importCalled = true;
      return { default: [] };
    },
  });

  assert.deepEqual(panels, []);
  assert.equal(beforeImportCalled, false);
  assert.equal(importCalled, false);
});

test("resolveComponentVariables layers scopes in precedence order and supports empty string overrides", () => {
  const vars = pluginPanels.resolveComponentVariables({
    projectVariables: [
      { name: "APP_NAME", value: "demo" },
      { name: "LOG_LEVEL", value: "info" },
      { name: "FEATURE_FLAG", value: "enabled" },
      { name: "", value: "ignored" },
    ],
    envVariables: [
      { name: "LOG_LEVEL", value: "warn" },
      { name: "ENV_ONLY", value: "prod" },
    ],
    componentEnv: [
      { name: "LOG_LEVEL", value: "debug" },
      { name: "FEATURE_FLAG", value: "" },
      { name: "COMP_ONLY", value: "api" },
    ],
    instanceEnv: [
      { name: "LOG_LEVEL", value: "error" },
      { name: "INST_ONLY", value: "blue" },
    ],
  });

  assert.deepEqual(vars, {
    APP_NAME: "demo",
    LOG_LEVEL: "error",
    FEATURE_FLAG: "",
    ENV_ONLY: "prod",
    COMP_ONLY: "api",
    INST_ONLY: "blue",
  });
  assert.equal(Object.hasOwn(vars, ""), false);
});

test("resolveComponentVariables removes shadowed plain values when overridden by valueFrom", () => {
  const vars = pluginPanels.resolveComponentVariables({
    projectVariables: [
      { name: "API_KEY", value: "dev-plain-key" },
      { name: "DB_HOST", value: "localhost" },
      { name: "KEEP_ME", value: "still-here" },
    ],
    envVariables: [{ name: "TOKEN", value: "env-plain-token" }],
    componentEnv: [
      {
        name: "API_KEY",
        valueFrom: { secretRef: { name: "app-secrets", key: "api-key" } },
      },
      {
        name: "DB_HOST",
        valueFrom: { componentRef: { name: "postgres", output: "host" } },
      },
      {
        name: "UNSET_REF",
        valueFrom: { secretRef: { name: "other", key: "k" } },
      },
    ],
    instanceEnv: [
      {
        name: "TOKEN",
        valueFrom: { secretRef: { name: "prod-secrets", key: "token" } },
      },
    ],
  });

  assert.deepEqual(vars, {
    KEEP_ME: "still-here",
  });
  assert.equal(Object.hasOwn(vars, "API_KEY"), false);
  assert.equal(Object.hasOwn(vars, "DB_HOST"), false);
  assert.equal(Object.hasOwn(vars, "TOKEN"), false);
  assert.equal(Object.hasOwn(vars, "UNSET_REF"), false);
});

test("resolveComponentVariables restores plain value when a higher scope overrides valueFrom", () => {
  const vars = pluginPanels.resolveComponentVariables({
    projectVariables: [
      { name: "API_KEY", value: "project-default" },
      { name: "DB_URL", value: "postgres://project" },
    ],
    componentEnv: [
      {
        name: "API_KEY",
        valueFrom: { secretRef: { name: "comp-secret", key: "api-key" } },
      },
      {
        name: "DB_URL",
        valueFrom: { componentRef: { name: "db", output: "internalUrl" } },
      },
      {
        name: "OPTIONAL_FLAG",
        valueFrom: { secretRef: { name: "comp-secret", key: "flag" } },
      },
    ],
    instanceEnv: [
      { name: "API_KEY", value: "instance-plain-override" },
      { name: "OPTIONAL_FLAG", value: "" },
    ],
  });

  assert.deepEqual(vars, {
    API_KEY: "instance-plain-override",
    OPTIONAL_FLAG: "",
  });
  assert.equal(Object.hasOwn(vars, "DB_URL"), false);
});

test("resolveComponentVariables prefers valueFrom deletion even if value is also present", () => {
  const malformedEmpty: EnvVar = {
    name: "SECRET_WITH_EMPTY_VALUE",
    value: "",
    valueFrom: { secretRef: { name: "sec", key: "k" } },
  };
  const malformedNonEmpty: EnvVar = {
    name: "REF_WITH_STALE_VALUE",
    value: "stale",
    valueFrom: { componentRef: { name: "db", output: "host" } },
  };

  const vars = pluginPanels.resolveComponentVariables({
    projectVariables: [
      { name: "SECRET_WITH_EMPTY_VALUE", value: "plain-1" },
      { name: "REF_WITH_STALE_VALUE", value: "plain-2" },
    ],
    instanceEnv: [malformedEmpty, malformedNonEmpty],
  });

  assert.deepEqual(vars, {});
});
