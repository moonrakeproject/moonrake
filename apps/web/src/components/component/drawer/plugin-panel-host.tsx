import {
  type DefinedPanel,
  type InvokeActionBridgeArgs,
  type PluginHostBridge,
  PluginPanelHostProvider,
  type PluginStreamEvent,
  type StreamActionBridgeArgs,
} from "@moonrake/plugin/react";
import { ErrorState, Skeleton } from "@moonrake/ui";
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
import { pluginPanels } from "@/lib/plugins/panels";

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

// ─── Plugin Entry Loader Hook ───────────────────────────────────────

interface ReadyPluginEntry {
  readonly plugin: api.Plugin;
  readonly cacheKey: string;
}

export function useLoadedPluginEntries(
  plugins: readonly api.Plugin[],
): ReadonlyMap<string, readonly DefinedPanel[]> {
  const readyEntries = useMemo<readonly ReadyPluginEntry[]>(() => {
    const entries: ReadyPluginEntry[] = [];
    for (const plugin of plugins) {
      if (!pluginPanels.isPluginEntryReady(plugin)) continue;
      const cacheKey = pluginPanels.getPluginEntryCacheKey(plugin);
      if (!cacheKey) continue;
      entries.push({ plugin, cacheKey });
    }
    return entries;
  }, [plugins]);

  const [asyncEntries, setAsyncEntries] = useState<
    ReadonlyMap<string, readonly DefinedPanel[]>
  >(() => new Map());

  useEffect(() => {
    if (readyEntries.length === 0) return;

    let cancelled = false;
    for (const { plugin, cacheKey } of readyEntries) {
      if (pluginPanels.getResolvedPluginEntry(cacheKey) !== undefined) {
        continue;
      }
      void pluginPanels
        .loadPluginEntry({
          plugin,
          beforeImport: () => {
            hostRuntime.register();
          },
        })
        .then((panels) => {
          if (cancelled) return;
          if (pluginPanels.getResolvedPluginEntry(cacheKey) === undefined) {
            return;
          }
          setAsyncEntries((prev) => {
            if (prev.get(cacheKey) === panels) return prev;
            const next = new Map(prev);
            next.set(cacheKey, panels);
            return next;
          });
        });
    }

    return () => {
      cancelled = true;
    };
  }, [readyEntries]);

  return useMemo(() => {
    const merged = new Map<string, readonly DefinedPanel[]>();
    for (const { cacheKey } of readyEntries) {
      const resolved =
        pluginPanels.getResolvedPluginEntry(cacheKey) ??
        asyncEntries.get(cacheKey);
      if (resolved !== undefined) {
        merged.set(cacheKey, resolved);
      }
    }
    return merged;
  }, [readyEntries, asyncEntries]);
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

function PluginPanelSkeleton({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-label={`Loading ${title}`}
      className="flex h-full flex-col gap-4 p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-1.5">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-3 w-56" />
        </div>
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
      <div className="rounded-[10px] border border-border bg-card p-4 space-y-3">
        <Skeleton className="h-3.5 w-28" />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Skeleton className="h-16 rounded-md" />
          <Skeleton className="h-16 rounded-md" />
          <Skeleton className="h-16 rounded-md" />
        </div>
      </div>
      <div className="rounded-[10px] border border-border bg-card p-4 space-y-2.5">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    </div>
  );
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

  static getDerivedStateFromError(
    error: unknown,
  ): Partial<PluginPanelBoundaryState> {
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
          <div className="mx-auto w-full max-w-md">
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
        </div>
      );
    }
    return this.props.children;
  }
}

// ─── Plugin Panel Host ──────────────────────────────────────────────

export interface PluginPanelHostProps {
  readonly plugin: api.Plugin;
  readonly panel: DefinedPanel;
  readonly entryCacheKey: string;
  readonly active: boolean;
  readonly project: string;
  readonly env: string;
  readonly component: api.Component;
  readonly instance?: api.Instance;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly allowedActions: ReadonlySet<string>;
}

interface ChunkLoadState {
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
  entryCacheKey,
  active,
  project,
  env,
  component,
  instance,
  settings,
  variables,
  allowedActions,
}: PluginPanelHostProps) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [chunkState, setChunkState] = useState<ChunkLoadState | null>(null);
  const [unavailableState, setUnavailableState] =
    useState<ScopedUnavailableState | null>(null);

  const pluginDisabled = !plugin.enabled;
  const pluginDegraded = pluginPanels.isPluginDegraded(plugin);
  const canLoadChunk = active && !pluginDisabled && !pluginDegraded;

  const panelCacheKey = `${entryCacheKey}:${panel.id}`;
  const panelScopeKey = `${plugin.name}:${panel.id}:${component.name}:${env}:${reloadNonce}`;
  const requestKey = `${panelCacheKey}:${reloadNonce}`;

  useEffect(() => {
    if (!canLoadChunk) return;

    let cancelled = false;
    hostRuntime.register();
    pluginPanels
      .loadLazyPanelComponent({
        cacheKey: panelCacheKey,
        loader: panel.component,
      })
      .then((PanelComp) => {
        if (!cancelled) {
          setChunkState({
            requestKey,
            component: PanelComp,
            error: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setChunkState({
            requestKey,
            component: null,
            error:
              err instanceof Error
                ? err
                : new Error("Failed to load plugin panel chunk."),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [canLoadChunk, panelCacheKey, panel.component, requestKey]);

  const loadedPanel =
    chunkState?.requestKey === requestKey ? chunkState.component : null;
  const loadError =
    chunkState?.requestKey === requestKey ? chunkState.error : null;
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

  const outputs = useMemo(
    () => pluginPanels.resolveComponentOutputs(instance),
    [instance],
  );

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

  const allowedActionsKey = Array.from(allowedActions).sort().join("\0");
  const stableAllowedActions = useMemo<ReadonlySet<string>>(
    () => new Set(allowedActionsKey ? allowedActionsKey.split("\0") : []),
    [allowedActionsKey],
  );

  const bridge = useMemo<PluginHostBridge>(
    () => ({
      project,
      environment: env,
      namespace: instance?.namespace ?? `${project}-${env}`,
      component: component.name,
      componentType: component.spec.componentType ?? "app",
      settings,
      outputs,
      variables,
      allowedActions: stableAllowedActions,
      invokeAction,
      streamAction,
    }),
    [
      project,
      env,
      instance?.namespace,
      component.name,
      component.spec.componentType,
      settings,
      outputs,
      variables,
      stableAllowedActions,
      invokeAction,
      streamAction,
    ],
  );

  const handleRetry = useCallback(() => {
    pluginPanels.deleteCachedPanelComponent(panelCacheKey);
    setUnavailableState(null);
    setReloadNonce((n) => n + 1);
  }, [panelCacheKey]);

  if (!active) {
    return null;
  }

  if (pluginDisabled) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="mx-auto w-full max-w-md">
          <ErrorState
            tone="neutral"
            title={`Plugin "${plugin.name}" is disabled`}
            message="Enable this plugin in cluster settings to use its panels."
          />
        </div>
      </div>
    );
  }

  if (pluginDegraded) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="mx-auto w-full max-w-md">
          <ErrorState
            title={`Plugin "${plugin.name}" is unavailable`}
            message={degradedPluginMessage(plugin)}
          />
        </div>
      </div>
    );
  }

  if (unavailableError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="mx-auto w-full max-w-md">
          <ErrorState
            title={`Plugin "${plugin.name}" is unavailable`}
            message={unavailableError.message}
            onRetry={handleRetry}
            retryLabel="Retry"
          />
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="mx-auto w-full max-w-md">
          <ErrorState
            title={`Failed to load "${panel.title}"`}
            message={loadError.message}
            onRetry={handleRetry}
            retryLabel="Retry"
          />
        </div>
      </div>
    );
  }

  if (!loadedPanel) {
    return <PluginPanelSkeleton title={panel.title} />;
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
      <Suspense fallback={<PluginPanelSkeleton title={panel.title} />}>
        <PluginPanelHostProvider bridge={bridge}>
          <div
            className="h-full min-h-0 overflow-auto p-5"
            data-testid={`plugin.panel.${plugin.name}.${panel.id}`}
          >
            <PanelComponent />
          </div>
        </PluginPanelHostProvider>
      </Suspense>
    </PluginPanelBoundary>
  );
}
