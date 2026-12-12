import {
  type InvokeActionBridgeArgs,
  type PluginOutputMeta,
  PluginProvider,
  type PluginStreamEvent,
  type StreamActionBridgeArgs,
} from "@moonrake/plugin/react";
import { ErrorState, Spinner } from "@moonrake/ui";
import {
  Component,
  type ComponentType,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import * as api from "@/lib/api";
import { decodeBase64 } from "@/lib/api/actions";
import { hostRuntime } from "@/lib/plugins/host-runtime";

const DEGRADED_PHASES = new Set([
  "Degraded",
  "Failed",
  "Incompatible",
  "Removing",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPanelComponent(value: unknown): value is ComponentType {
  if (typeof value === "function") return true;
  return typeof value === "object" && value !== null && "$$typeof" in value;
}

function deepMergeSettings(
  base: Record<string, unknown> | undefined,
  override: Record<string, unknown> | undefined,
): Record<string, unknown> {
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

export function isDevTunnelPlugin(plugin: api.Plugin): boolean {
  return (
    plugin.status.resolvedDigest === "dev" ||
    plugin.ref === "dev" ||
    plugin.ref.startsWith("dev://")
  );
}

export function resolvePluginAssetUrl(
  plugin: api.Plugin,
  entrypoint: string,
): string | null {
  const cleanEntry = entrypoint.replace(/^\/+/, "");
  if (!cleanEntry) return null;
  const isDev = isDevTunnelPlugin(plugin);
  const segment = isDev ? "dev" : plugin.status.resolvedDigest;
  if (!segment) return null;

  const encodedDigest = encodeURIComponent(segment).replace(/%3A/gi, ":");
  const encodedEntry = cleanEntry
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
  if (!encodedEntry) return null;

  return `/api/plugins/${encodeURIComponent(plugin.name)}/${encodedDigest}/ui/${encodedEntry}`;
}

export function matchesPanelComponentTypes(
  panel: api.PluginPanelSummary,
  pluginName: string,
  component: api.Component,
): boolean {
  if (!panel.componentTypes || panel.componentTypes.length === 0) return false;
  const componentPlugin = component.spec.plugin;
  const componentType = component.spec.componentType ?? "app";
  const qualified = componentPlugin
    ? `${componentPlugin}/${componentType}`
    : null;

  for (const target of panel.componentTypes) {
    if (target === "*") return true;
    if (qualified && target === qualified) return true;
    if (!target.includes("/")) {
      if (componentPlugin) {
        if (componentPlugin === pluginName && target === componentType)
          return true;
      } else if (target === componentType) {
        return true;
      }
    }
  }
  return false;
}

function degradedPluginMessage(plugin: api.Plugin): string {
  const cond = plugin.status.conditions?.find(
    (c) =>
      c.status === "False" &&
      typeof c.message === "string" &&
      c.message.trim().length > 0,
  );
  if (cond?.message) return cond.message;
  return `Plugin "${plugin.name}" is currently in phase ${plugin.status.phase}.`;
}

// ─── Dynamic ESM Module Cache ───────────────────────────────────────

const panelModuleCache = new Map<string, Promise<ComponentType>>();

async function fetchPanelComponent(url: string): Promise<ComponentType> {
  hostRuntime.register();
  const mod: unknown = await import(/* @vite-ignore */ url);
  if (isRecord(mod)) {
    if (isPanelComponent(mod.default)) return mod.default;
    if (isPanelComponent(mod.Panel)) return mod.Panel;
  }
  throw new Error(
    `Plugin panel module "${url}" did not export a default React component.`,
  );
}

function loadPanelComponent(
  url: string,
  useCache: boolean,
): Promise<ComponentType> {
  if (!useCache) {
    return fetchPanelComponent(url);
  }
  const existing = panelModuleCache.get(url);
  if (existing) return existing;

  const promise = fetchPanelComponent(url).catch((err) => {
    panelModuleCache.delete(url);
    throw err;
  });
  panelModuleCache.set(url, promise);
  return promise;
}

// ─── Stream Action AsyncIterable Adapter ────────────────────────────

interface StreamQueueItem {
  done: boolean;
  value?: PluginStreamEvent<unknown>;
  error?: unknown;
}

function createStreamIterable(
  project: string,
  env: string,
  component: string,
  plugin: string,
  args: StreamActionBridgeArgs,
  onUnavailable: (err: api.PluginUnavailableError) => void,
): AsyncIterable<PluginStreamEvent<unknown>> {
  return {
    [Symbol.asyncIterator]() {
      const queue: StreamQueueItem[] = [];
      let waiting: ((item: StreamQueueItem) => void) | null = null;
      let finished = false;

      const push = (item: StreamQueueItem) => {
        if (finished && item.done) return;
        if (item.done || item.error !== undefined) {
          finished = true;
        }
        if (waiting) {
          const resolve = waiting;
          waiting = null;
          resolve(item);
        } else {
          queue.push(item);
        }
      };

      void api.actions
        .streamAction(
          project,
          env,
          component,
          plugin,
          args.actionId,
          args.payload,
          args.signal,
          (ev) => {
            push({
              done: false,
              value: {
                event: ev.event,
                data: ev.data,
                binaryChunk: ev.binaryBase64
                  ? decodeBase64(ev.binaryBase64)
                  : undefined,
              },
            });
          },
        )
        .then(() => {
          push({ done: true });
        })
        .catch((err: unknown) => {
          if (err instanceof api.PluginUnavailableError) {
            onUnavailable(err);
          }
          push({ done: true, error: err });
        });

      const next = async (): Promise<
        IteratorResult<PluginStreamEvent<unknown>>
      > => {
        const item =
          queue.length > 0
            ? queue.shift()
            : await new Promise<StreamQueueItem>((resolve) => {
                waiting = resolve;
              });
        if (!item) return { done: true, value: undefined };
        if (item.error !== undefined) {
          throw item.error;
        }
        if (item.done || !item.value) {
          return { done: true, value: undefined };
        }
        return { done: false, value: item.value };
      };

      return {
        next,
        return: async () => {
          finished = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
}

// ─── Plugin Panel Error Boundary ────────────────────────────────────

export interface PluginPanelBoundaryProps {
  readonly pluginName: string;
  readonly panelTitle: string;
  readonly resetKey: string;
  readonly onReset?: () => void;
  readonly children: ReactNode;
}

interface PluginPanelBoundaryState {
  error: Error | null;
  lastResetKey: string;
}

export class PluginPanelBoundary extends Component<
  PluginPanelBoundaryProps,
  PluginPanelBoundaryState
> {
  constructor(props: PluginPanelBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      lastResetKey: props.resetKey,
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<PluginPanelBoundaryState> {
    if (error instanceof Error) {
      return { error };
    }
    return {
      error: new Error(
        typeof error === "string" ? error : "Unexpected plugin panel error",
      ),
    };
  }

  static getDerivedStateFromProps(
    props: PluginPanelBoundaryProps,
    state: PluginPanelBoundaryState,
  ): Partial<PluginPanelBoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { error: null, lastResetKey: props.resetKey };
    }
    return null;
  }

  private handleRetry = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error) {
      const isUnavailable = error instanceof api.PluginUnavailableError;
      return (
        <div className="flex h-full items-center justify-center p-6">
          <ErrorState
            title={
              isUnavailable
                ? `Plugin "${this.props.pluginName}" is unavailable`
                : `Failed to render "${this.props.panelTitle}"`
            }
            message={error.message}
            onRetry={this.handleRetry}
            retryLabel="Reload panel"
          />
        </div>
      );
    }
    return this.props.children;
  }
}

// ─── Plugin Panel Host ──────────────────────────────────────────────

export interface PluginPanelHostProps {
  readonly plugin: api.Plugin;
  readonly panel: api.PluginPanelSummary;
  readonly project: string;
  readonly projectDisplayName?: string;
  readonly env: string;
  readonly component: api.Component;
  readonly instance?: api.Instance;
  readonly actionCapabilities: Readonly<Record<string, boolean>>;
}

interface BundleLoadState {
  readonly requestKey: string;
  readonly component: ComponentType | null;
  readonly error: Error | null;
}

interface ScopedUnavailableState {
  readonly scopeKey: string;
  readonly error: api.PluginUnavailableError;
}

export function PluginPanelHost({
  plugin,
  panel,
  project,
  projectDisplayName,
  env,
  component,
  instance,
  actionCapabilities,
}: PluginPanelHostProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [bundleState, setBundleState] = useState<BundleLoadState | null>(null);
  const [unavailableState, setUnavailableState] =
    useState<ScopedUnavailableState | null>(null);

  const isDev = isDevTunnelPlugin(plugin);
  const assetUrl = useMemo(
    () => resolvePluginAssetUrl(plugin, panel.entrypoint),
    [plugin, panel.entrypoint],
  );
  const pluginDisabled = !plugin.enabled;
  const pluginDegraded = DEGRADED_PHASES.has(plugin.status.phase);
  const canLoadBundle = !pluginDisabled && !pluginDegraded && assetUrl !== null;

  const panelScopeKey = `${plugin.name}:${panel.id}:${component.name}:${env}:${reloadNonce}`;
  const requestUrl = useMemo(() => {
    if (!canLoadBundle || !assetUrl) return null;
    if (isDev || reloadNonce > 0) {
      return `${assetUrl}${assetUrl.includes("?") ? "&" : "?"}t=${reloadNonce}`;
    }
    return assetUrl;
  }, [assetUrl, canLoadBundle, isDev, reloadNonce]);

  const requestKey = requestUrl ? `${panelScopeKey}:${requestUrl}` : null;

  useEffect(() => {
    if (!requestUrl || !requestKey) return;

    let cancelled = false;
    loadPanelComponent(requestUrl, !isDev && reloadNonce === 0)
      .then((PanelComp) => {
        if (!cancelled) {
          setBundleState({
            requestKey,
            component: PanelComp,
            error: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setBundleState({
            requestKey,
            component: null,
            error:
              err instanceof Error
                ? err
                : new Error("Failed to load plugin panel bundle."),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isDev, reloadNonce, requestKey, requestUrl]);

  const loadedPanel =
    requestKey && bundleState?.requestKey === requestKey
      ? bundleState.component
      : null;
  const loadError =
    requestKey && bundleState?.requestKey === requestKey
      ? bundleState.error
      : null;
  const unavailableError =
    unavailableState?.scopeKey === panelScopeKey
      ? unavailableState.error
      : null;

  const reportUnavailable = useCallback(
    (err: api.PluginUnavailableError) => {
      setUnavailableState({ scopeKey: panelScopeKey, error: err });
    },
    [panelScopeKey],
  );

  const mergedSettings = useMemo(
    () => deepMergeSettings(component.spec.settings, instance?.spec.settings),
    [component.spec.settings, instance?.spec.settings],
  );

  const outputs = useMemo<readonly PluginOutputMeta[]>(() => {
    const declared =
      plugin.status.componentTypes?.find(
        (ct) => ct.id === component.spec.componentType,
      )?.outputs ?? [];
    const observed = instance?.status.componentOutputs ?? {};
    const byName = new Map<string, PluginOutputMeta>();

    for (const item of declared) {
      const obs = observed[item.name];
      const sensitive = item.sensitive || Boolean(obs?.sensitive);
      byName.set(item.name, {
        name: item.name,
        description: item.description,
        sensitive,
        value: sensitive ? undefined : obs?.value,
      });
    }

    for (const [name, obs] of Object.entries(observed)) {
      if (byName.has(name)) continue;
      const sensitive = Boolean(obs.sensitive);
      byName.set(name, {
        name,
        sensitive,
        value: sensitive ? undefined : obs.value,
      });
    }

    return Array.from(byName.values());
  }, [
    plugin.status.componentTypes,
    component.spec.componentType,
    instance?.status.componentOutputs,
  ]);

  const scopedActions = useMemo<Readonly<Record<string, boolean>>>(() => {
    const prefix = `${plugin.name}.`;
    const merged: Record<string, boolean> = { ...actionCapabilities };
    for (const [key, allowed] of Object.entries(actionCapabilities)) {
      if (key.startsWith(prefix)) {
        merged[key.slice(prefix.length)] = allowed;
      }
    }
    return merged;
  }, [actionCapabilities, plugin.name]);

  const invokeAction = useCallback(
    async (args: InvokeActionBridgeArgs): Promise<unknown> => {
      try {
        return await api.actions.invokeAction(
          project,
          env,
          component.name,
          plugin.name,
          args.actionId,
          args.payload,
          args.signal,
        );
      } catch (err) {
        if (err instanceof api.PluginUnavailableError) {
          reportUnavailable(err);
        }
        throw err;
      }
    },
    [project, env, component.name, plugin.name, reportUnavailable],
  );

  const streamAction = useCallback(
    (args: StreamActionBridgeArgs): AsyncIterable<PluginStreamEvent<unknown>> =>
      createStreamIterable(
        project,
        env,
        component.name,
        plugin.name,
        args,
        reportUnavailable,
      ),
    [project, env, component.name, plugin.name, reportUnavailable],
  );

  const handleRetry = useCallback(() => {
    if (assetUrl) {
      panelModuleCache.delete(assetUrl);
    }
    setUnavailableState(null);
    setReloadNonce((n) => n + 1);
  }, [assetUrl]);

  if (pluginDisabled) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          title={`Plugin "${plugin.name}" is disabled`}
          message="Enable this plugin in cluster settings to use its panels."
        />
      </div>
    );
  }

  if (pluginDegraded) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          title={`Plugin "${plugin.name}" is unavailable`}
          message={degradedPluginMessage(plugin)}
        />
      </div>
    );
  }

  if (!assetUrl) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          title={`Panel "${panel.title}" is not ready`}
          message={`Plugin "${plugin.name}" has not resolved a UI bundle digest yet.`}
        />
      </div>
    );
  }

  if (unavailableError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          title={`Plugin "${plugin.name}" is unavailable`}
          message={unavailableError.message}
          onRetry={handleRetry}
          retryLabel="Retry"
        />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          title={`Failed to load "${panel.title}"`}
          message={loadError.message}
          onRetry={handleRetry}
          retryLabel="Retry"
        />
      </div>
    );
  }

  if (!loadedPanel) {
    return (
      <div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Spinner className="size-3.5" />
        <span>Loading {panel.title}...</span>
      </div>
    );
  }

  const PanelComponent = loadedPanel;
  const resetKey = `${plugin.name}:${panel.id}:${component.name}:${env}:${reloadNonce}`;

  return (
    <PluginPanelBoundary
      pluginName={plugin.name}
      panelTitle={panel.title}
      resetKey={resetKey}
      onReset={handleRetry}
    >
      <PluginProvider
        project={{ name: project, displayName: projectDisplayName }}
        environment={{
          name: env,
          namespace: instance?.namespace ?? `${project}-${env}`,
        }}
        component={{
          name: component.name,
          componentType: component.spec.componentType ?? "app",
          plugin: component.spec.plugin,
          status: instance?.status.phase,
          settings: mergedSettings,
          outputs,
        }}
        capabilities={{ actions: scopedActions }}
        invokeAction={invokeAction}
        streamAction={streamAction}
      >
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>Loading {panel.title}...</span>
            </div>
          }
        >
          <div
            className="h-full min-h-0 overflow-auto p-5"
            data-testid={`plugin.panel.${plugin.name}.${panel.id}`}
          >
            <PanelComponent />
          </div>
        </Suspense>
      </PluginProvider>
    </PluginPanelBoundary>
  );
}
