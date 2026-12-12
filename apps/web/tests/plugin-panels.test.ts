import assert from "node:assert/strict";
import test from "node:test";
import type { DefinedPanel } from "@moonrake/plugin";
import type { ComponentType } from "react";
import type { Component, Plugin } from "../src/lib/api/types.ts";
import { pluginPanels } from "../src/lib/plugins/panels.ts";
import { preferences, type StorageLike } from "../src/lib/preferences-store.ts";

function makePlugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    name: "postgres",
    ref: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
    scope: { type: "Cluster" },
    enabled: true,
    approvedPermissions: [],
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
