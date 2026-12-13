import {
  createCanProxy,
  type DefinedPanel,
  type PanelComponentSummary,
} from "@moonrake/plugin";
import type { ComponentType } from "react";
import type { Component, EnvVar, Instance, Plugin } from "../api/types";

export type PluginModuleImporter = (url: string) => Promise<unknown>;
export type PluginWarnLogger = (message: string, error?: unknown) => void;
export type PanelPlacement = "component" | "shared";

export interface ParsePluginEntryPanelsArgs {
  readonly moduleValue: unknown;
  readonly pluginName: string;
  readonly url: string;
  readonly warn?: PluginWarnLogger;
}

export interface LoadPluginEntryArgs {
  readonly plugin: Plugin;
  readonly importer?: PluginModuleImporter;
  readonly cache?: Map<string, Promise<readonly DefinedPanel[]>>;
  readonly resolvedCache?: Map<string, readonly DefinedPanel[]>;
  readonly warn?: PluginWarnLogger;
  readonly beforeImport?: () => void;
}

export interface LoadLazyPanelComponentArgs {
  readonly cacheKey: string;
  readonly loader: () => Promise<unknown>;
  readonly cache?: Map<string, Promise<ComponentType>>;
  readonly resolvedCache?: Map<string, ComponentType>;
}

export interface ExtractAllowedActionsArgs {
  readonly actions: Readonly<Record<string, boolean>>;
  readonly pluginName: string;
}

export interface ClassifyPanelArgs {
  readonly componentTypes: readonly string[];
  readonly pluginName: string;
  readonly component: Component;
}

export interface EvaluatePanelVisibleArgs {
  readonly panel: DefinedPanel;
  readonly pluginName: string;
  readonly allowedActions: ReadonlySet<string>;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly component: PanelComponentSummary;
  readonly warn?: PluginWarnLogger;
}

export interface ResolveComponentVariablesArgs {
  readonly projectVariables?: readonly EnvVar[];
  readonly envVariables?: readonly EnvVar[];
  readonly componentEnv?: readonly EnvVar[];
  readonly instanceEnv?: readonly EnvVar[];
}

export interface ResolvedDrawerPluginPanel {
  readonly tabId: string;
  readonly prefKey: string;
  readonly entryCacheKey: string;
  readonly plugin: Plugin;
  readonly panel: DefinedPanel;
  readonly placement: PanelPlacement;
  readonly allowedActions: ReadonlySet<string>;
}

export interface ResolveDrawerPluginPanelsArgs {
  readonly plugins: readonly Plugin[];
  readonly loadedEntries: ReadonlyMap<string, readonly DefinedPanel[]>;
  readonly component: Component;
  readonly project: string;
  readonly environment: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly actionCapabilities: Readonly<Record<string, boolean>>;
  readonly isPanelHidden: (pluginName: string, panelId: string) => boolean;
  readonly warn?: PluginWarnLogger;
}

export interface ResolveDrawerPluginPanelsResult {
  readonly matchedComponentPanels: readonly ResolvedDrawerPluginPanel[];
  readonly matchedSharedPanels: readonly ResolvedDrawerPluginPanel[];
  readonly visibleComponentPanels: readonly ResolvedDrawerPluginPanel[];
  readonly visibleSharedPanels: readonly ResolvedDrawerPluginPanel[];
  readonly allMatchedPanels: readonly ResolvedDrawerPluginPanel[];
  readonly hiddenPanelCount: number;
}

export interface BuildDrawerTabOrderArgs<TTab> {
  readonly componentTabs: readonly TTab[];
  readonly coreTabs: readonly TTab[];
  readonly sharedTabs: readonly TTab[];
}

export interface OrderedDrawerTab<TTab> {
  readonly tab: TTab;
  readonly dividerBefore: boolean;
}

const defaultEntryPromiseCache = new Map<
  string,
  Promise<readonly DefinedPanel[]>
>();
const defaultResolvedEntryCache = new Map<string, readonly DefinedPanel[]>();
const defaultPanelChunkPromiseCache = new Map<string, Promise<ComponentType>>();
const defaultResolvedPanelComponentCache = new Map<string, ComponentType>();

function defaultImporter(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url);
}

function defaultWarn(message: string, error?: unknown): void {
  if (error !== undefined) {
    console.warn(message, error);
  } else {
    console.warn(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0)
  );
}

function isPanelComponent(value: unknown): value is ComponentType {
  if (typeof value === "function") return true;
  return typeof value === "object" && value !== null && "$$typeof" in value;
}

function isDefinedPanel(value: unknown): value is DefinedPanel {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return false;
  if (typeof value.title !== "string" || value.title.trim().length === 0) {
    return false;
  }
  if (!isStringArray(value.componentTypes)) return false;
  if (value.icon !== undefined && typeof value.icon !== "string") return false;
  if (value.visible !== undefined && typeof value.visible !== "function") {
    return false;
  }
  if (typeof value.component !== "function") return false;
  return true;
}

function isDevTunnelPlugin(plugin: Plugin): boolean {
  return (
    plugin.dev === true ||
    plugin.status.resolvedDigest === "dev" ||
    plugin.ref === "dev" ||
    plugin.ref.startsWith("dev://")
  );
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function resolvePluginAssetUrl(
  plugin: Plugin,
  assetPath: string,
): string | null {
  const pluginName = plugin.name.trim();
  if (!isSafePathSegment(pluginName)) return null;

  const cleanEntry = assetPath.trim().replace(/^\/+/, "");
  if (!cleanEntry) return null;

  const isDev = isDevTunnelPlugin(plugin);
  const segment = isDev ? "dev" : plugin.status.resolvedDigest?.trim();
  if (!segment || !isSafePathSegment(segment)) return null;

  const parts = cleanEntry.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((part) => !isSafePathSegment(part))) {
    return null;
  }

  const encodedDigest = encodeURIComponent(segment).replace(/%3A/gi, ":");
  const encodedEntry = parts.map((part) => encodeURIComponent(part)).join("/");

  return `/api/plugins/${encodeURIComponent(pluginName)}/${encodedDigest}/ui/${encodedEntry}`;
}

function resolvePluginEntryUrl(plugin: Plugin): string | null {
  const uiEntry = plugin.status.uiEntry?.trim();
  if (!uiEntry) return null;
  return resolvePluginAssetUrl(plugin, uiEntry);
}

const DEGRADED_PLUGIN_PHASES: ReadonlySet<string> = new Set([
  "Degraded",
  "Failed",
  "Incompatible",
  "Removing",
]);

function isPluginDegraded(plugin: Plugin): boolean {
  return DEGRADED_PLUGIN_PHASES.has(plugin.status.phase);
}

function isPluginDegradedOrDisabled(plugin: Plugin): boolean {
  return !plugin.enabled || isPluginDegraded(plugin);
}

function isPluginEntryReady(plugin: Plugin): boolean {
  if (!plugin.enabled) return false;
  if (!plugin.status.uiEntry?.trim()) return false;
  if (isDevTunnelPlugin(plugin)) return true;
  return (
    plugin.status.phase === "Ready" &&
    Boolean(plugin.status.resolvedDigest?.trim())
  );
}

function getPluginEntryCacheKey(plugin: Plugin): string | null {
  const url = resolvePluginEntryUrl(plugin);
  if (!url) return null;
  if (isDevTunnelPlugin(plugin)) {
    return url;
  }
  const digest = plugin.status.resolvedDigest?.trim();
  if (!digest) return null;
  return `${plugin.name}@${digest}`;
}

function parsePluginEntryPanels({
  moduleValue,
  pluginName,
  url,
  warn = defaultWarn,
}: ParsePluginEntryPanelsArgs): readonly DefinedPanel[] {
  if (!isRecord(moduleValue) || !Array.isArray(moduleValue.default)) {
    warn(
      `[moonrake] Plugin "${pluginName}" UI entry "${url}" did not export a default array of panels; skipping.`,
    );
    return [];
  }

  const valid: DefinedPanel[] = [];
  for (let i = 0; i < moduleValue.default.length; i++) {
    const candidate: unknown = moduleValue.default[i];
    if (!isDefinedPanel(candidate)) {
      warn(
        `[moonrake] Plugin "${pluginName}" UI entry "${url}" panel[${i}] is invalid; skipping.`,
      );
      continue;
    }
    valid.push(candidate);
  }
  return valid;
}

function loadPluginEntry({
  plugin,
  importer = defaultImporter,
  cache = defaultEntryPromiseCache,
  resolvedCache = defaultResolvedEntryCache,
  warn = defaultWarn,
  beforeImport,
}: LoadPluginEntryArgs): Promise<readonly DefinedPanel[]> {
  if (!isPluginEntryReady(plugin)) {
    return Promise.resolve([]);
  }
  const url = resolvePluginEntryUrl(plugin);
  const cacheKey = getPluginEntryCacheKey(plugin);
  if (!url || !cacheKey) {
    return Promise.resolve([]);
  }

  const existing = cache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<readonly DefinedPanel[]> => {
    beforeImport?.();
    const moduleValue = await importer(url);
    const panels = parsePluginEntryPanels({
      moduleValue,
      pluginName: plugin.name,
      url,
      warn,
    });
    resolvedCache.set(cacheKey, panels);
    return panels;
  })().catch((err: unknown): readonly DefinedPanel[] => {
    warn(
      `[moonrake] Failed to load plugin UI entry for "${plugin.name}" (${url}); skipping its panels.`,
      err,
    );
    cache.delete(cacheKey);
    resolvedCache.delete(cacheKey);
    return [];
  });

  cache.set(cacheKey, promise);
  return promise;
}

function getResolvedPluginEntry(
  cacheKey: string,
  resolvedCache: ReadonlyMap<
    string,
    readonly DefinedPanel[]
  > = defaultResolvedEntryCache,
): readonly DefinedPanel[] | undefined {
  return resolvedCache.get(cacheKey);
}

function clearPluginEntryCache(cacheKey?: string): void {
  if (cacheKey === undefined) {
    defaultEntryPromiseCache.clear();
    defaultResolvedEntryCache.clear();
    return;
  }
  defaultEntryPromiseCache.delete(cacheKey);
  defaultResolvedEntryCache.delete(cacheKey);
}

function loadLazyPanelComponent({
  cacheKey,
  loader,
  cache = defaultPanelChunkPromiseCache,
  resolvedCache = defaultResolvedPanelComponentCache,
}: LoadLazyPanelComponentArgs): Promise<ComponentType> {
  const existing = cache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<ComponentType> => {
    const mod = await loader();
    if (isRecord(mod) && isPanelComponent(mod.default)) {
      resolvedCache.set(cacheKey, mod.default);
      return mod.default;
    }
    throw new Error(
      `Plugin panel chunk "${cacheKey}" did not export a default React component.`,
    );
  })().catch((err: unknown) => {
    cache.delete(cacheKey);
    resolvedCache.delete(cacheKey);
    throw err;
  });

  cache.set(cacheKey, promise);
  return promise;
}

function getCachedPanelComponent(
  cacheKey: string,
  resolvedCache: ReadonlyMap<
    string,
    ComponentType
  > = defaultResolvedPanelComponentCache,
): ComponentType | undefined {
  return resolvedCache.get(cacheKey);
}

function deleteCachedPanelComponent(cacheKey: string): void {
  defaultPanelChunkPromiseCache.delete(cacheKey);
  defaultResolvedPanelComponentCache.delete(cacheKey);
}

function extractAllowedActionsForPlugin({
  actions,
  pluginName,
}: ExtractAllowedActionsArgs): ReadonlySet<string> {
  const prefix = `${pluginName}.`;
  const allowed = new Set<string>();
  for (const [key, isAllowed] of Object.entries(actions)) {
    if (!isAllowed) continue;
    if (key.startsWith(prefix)) {
      const actionId = key.slice(prefix.length);
      if (actionId) {
        allowed.add(actionId);
      }
    }
  }
  return allowed;
}

function deepMergeSettings(
  base: Readonly<Record<string, unknown>> | undefined,
  override: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = base ? { ...base } : {};
  if (!override) return result;
  for (const [key, val] of Object.entries(override)) {
    const existing = result[key];
    if (isRecord(existing) && isRecord(val)) {
      result[key] = deepMergeSettings(existing, val);
    } else {
      result[key] = val;
    }
  }
  return result;
}

function resolveComponentOutputs(
  instance?: Instance,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  const legacy = instance?.status.outputs;
  if (legacy) {
    if (legacy.host !== undefined) out.host = legacy.host;
    if (legacy.port !== undefined) out.port = String(legacy.port);
    if (legacy.internalUrl !== undefined) out.internalUrl = legacy.internalUrl;
    if (legacy.url !== undefined) out.url = legacy.url;
  }
  const observed = instance?.status.componentOutputs ?? {};
  for (const [name, obs] of Object.entries(observed)) {
    if (!obs.sensitive && typeof obs.value === "string") {
      out[name] = obs.value;
    }
  }
  return out;
}

function resolveComponentVariables({
  projectVariables,
  envVariables,
  componentEnv,
  instanceEnv,
}: ResolveComponentVariablesArgs): Readonly<Record<string, string>> {
  const vars: Record<string, string> = {};
  const apply = (list?: readonly EnvVar[]) => {
    if (!list) return;
    for (const item of list) {
      if (!item.name) continue;
      if (item.valueFrom) {
        delete vars[item.name];
      } else if (typeof item.value === "string") {
        vars[item.name] = item.value;
      }
    }
  };
  apply(projectVariables);
  apply(envVariables);
  apply(componentEnv);
  apply(instanceEnv);
  return vars;
}

function classifyPanelForComponent({
  componentTypes,
  pluginName,
  component,
}: ClassifyPanelArgs): PanelPlacement | null {
  if (componentTypes.length === 0) return null;

  const componentPlugin = component.spec.plugin;
  const componentType = component.spec.componentType ?? "app";
  const qualified = componentPlugin
    ? `${componentPlugin}/${componentType}`
    : null;

  let isShared = false;
  for (const target of componentTypes) {
    if (target === "*") {
      isShared = true;
      continue;
    }
    if (qualified && target === qualified) {
      return "component";
    }
    if (!target.includes("/")) {
      if (componentPlugin) {
        if (componentPlugin === pluginName && target === componentType) {
          return "component";
        }
      } else if (target === componentType) {
        return "component";
      }
    }
  }

  return isShared ? "shared" : null;
}

function evaluatePanelVisible({
  panel,
  pluginName,
  allowedActions,
  settings,
  component,
  warn = defaultWarn,
}: EvaluatePanelVisibleArgs): boolean {
  if (panel.visible === undefined) {
    return true;
  }
  try {
    const can = createCanProxy(allowedActions);
    return Boolean(
      panel.visible({
        can,
        settings,
        component,
      }),
    );
  } catch (err: unknown) {
    warn(
      `[moonrake] Panel "${pluginName}/${panel.id}" visible() threw an error; hiding panel.`,
      err,
    );
    return false;
  }
}

function resolveDrawerPluginPanels({
  plugins,
  loadedEntries,
  component,
  project,
  environment,
  settings,
  actionCapabilities,
  isPanelHidden,
  warn = defaultWarn,
}: ResolveDrawerPluginPanelsArgs): ResolveDrawerPluginPanelsResult {
  const componentSummary: PanelComponentSummary = {
    name: component.name,
    type: component.spec.componentType ?? "app",
    project,
    environment,
  };

  const matchedComponentPanels: ResolvedDrawerPluginPanel[] = [];
  const matchedSharedPanels: ResolvedDrawerPluginPanel[] = [];

  const pushDegradedPanel = (
    plugin: Plugin,
    panel: DefinedPanel,
    placement: PanelPlacement,
    allowedActions: ReadonlySet<string>,
  ) => {
    const entryCacheKey =
      getPluginEntryCacheKey(plugin) ?? `${plugin.name}@${plugin.status.phase}`;
    const entry: ResolvedDrawerPluginPanel = {
      tabId: `plugin:${plugin.name}:${panel.id}`,
      prefKey: `${plugin.name}/${panel.id}`,
      entryCacheKey,
      plugin,
      panel,
      placement,
      allowedActions,
    };
    if (placement === "component") {
      matchedComponentPanels.push(entry);
    } else {
      matchedSharedPanels.push(entry);
    }
  };

  for (const plugin of plugins) {
    if (isPluginDegradedOrDisabled(plugin)) {
      const allowedActions = extractAllowedActionsForPlugin({
        actions: actionCapabilities,
        pluginName: plugin.name,
      });
      const staticPanels = plugin.status.panels ?? [];
      let matchedAny = false;
      for (const sp of staticPanels) {
        const placement = classifyPanelForComponent({
          componentTypes: sp.componentTypes,
          pluginName: plugin.name,
          component,
        });
        if (placement === null) continue;
        matchedAny = true;
        pushDegradedPanel(
          plugin,
          {
            id: sp.id,
            title: sp.title,
            icon: sp.icon,
            componentTypes: sp.componentTypes,
            component: () =>
              Promise.reject(
                new Error(`Plugin "${plugin.name}" is unavailable.`),
              ),
          },
          placement,
          allowedActions,
        );
      }
      if (!matchedAny && component.spec.plugin === plugin.name) {
        pushDegradedPanel(
          plugin,
          {
            id: "plugin-status",
            title: plugin.enabled ? "Plugin unavailable" : "Plugin disabled",
            componentTypes: [component.spec.componentType ?? "app"],
            component: () =>
              Promise.reject(
                new Error(`Plugin "${plugin.name}" is unavailable.`),
              ),
          },
          "component",
          allowedActions,
        );
      }
      continue;
    }

    if (!isPluginEntryReady(plugin)) continue;
    const entryCacheKey = getPluginEntryCacheKey(plugin);
    if (!entryCacheKey) continue;

    const definedPanels = loadedEntries.get(entryCacheKey);
    if (!definedPanels || definedPanels.length === 0) continue;

    const allowedActions = extractAllowedActionsForPlugin({
      actions: actionCapabilities,
      pluginName: plugin.name,
    });

    for (const panel of definedPanels) {
      const placement = classifyPanelForComponent({
        componentTypes: panel.componentTypes,
        pluginName: plugin.name,
        component,
      });
      if (placement === null) continue;

      const visible = evaluatePanelVisible({
        panel,
        pluginName: plugin.name,
        allowedActions,
        settings,
        component: componentSummary,
        warn,
      });
      if (!visible) continue;

      const entry: ResolvedDrawerPluginPanel = {
        tabId: `plugin:${plugin.name}:${panel.id}`,
        prefKey: `${plugin.name}/${panel.id}`,
        entryCacheKey,
        plugin,
        panel,
        placement,
        allowedActions,
      };
      if (placement === "component") {
        matchedComponentPanels.push(entry);
      } else {
        matchedSharedPanels.push(entry);
      }
    }
  }

  const visibleComponentPanels = matchedComponentPanels.filter(
    (entry) => !isPanelHidden(entry.plugin.name, entry.panel.id),
  );
  const visibleSharedPanels = matchedSharedPanels.filter(
    (entry) => !isPanelHidden(entry.plugin.name, entry.panel.id),
  );
  const allMatchedPanels = [...matchedComponentPanels, ...matchedSharedPanels];
  const hiddenPanelCount =
    allMatchedPanels.length -
    (visibleComponentPanels.length + visibleSharedPanels.length);

  return {
    matchedComponentPanels,
    matchedSharedPanels,
    visibleComponentPanels,
    visibleSharedPanels,
    allMatchedPanels,
    hiddenPanelCount,
  };
}

function buildDrawerTabOrder<TTab>({
  componentTabs,
  coreTabs,
  sharedTabs,
}: BuildDrawerTabOrderArgs<TTab>): readonly OrderedDrawerTab<TTab>[] {
  const ordered: OrderedDrawerTab<TTab>[] = [];
  for (const tab of componentTabs) {
    ordered.push({ tab, dividerBefore: false });
  }
  for (const tab of coreTabs) {
    ordered.push({ tab, dividerBefore: false });
  }
  for (let i = 0; i < sharedTabs.length; i++) {
    const tab = sharedTabs[i];
    if (tab !== undefined) {
      ordered.push({
        tab,
        dividerBefore: i === 0 && ordered.length > 0,
      });
    }
  }
  return ordered;
}

export const pluginPanels = {
  isPanelComponent,
  isDefinedPanel,
  isDevTunnelPlugin,
  isPluginDegraded,
  isPluginDegradedOrDisabled,
  isPluginEntryReady,
  resolvePluginAssetUrl,
  resolvePluginEntryUrl,
  getPluginEntryCacheKey,
  parsePluginEntryPanels,
  loadPluginEntry,
  getResolvedPluginEntry,
  clearPluginEntryCache,
  loadLazyPanelComponent,
  getCachedPanelComponent,
  deleteCachedPanelComponent,
  extractAllowedActionsForPlugin,
  deepMergeSettings,
  resolveComponentOutputs,
  resolveComponentVariables,
  classifyPanelForComponent,
  evaluatePanelVisible,
  resolveDrawerPluginPanels,
  buildDrawerTabOrder,
};
