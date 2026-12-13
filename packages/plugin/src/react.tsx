import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ActionTree,
  type AnyActionProcedure,
  type AnyPluginDefinition,
  toActionId,
} from "./define.js";
import type {
  ComponentTargetKey,
  PluginComponentOutputs,
  PluginComponentSettings,
  PluginOutputsUnion,
  PluginSettingsUnion,
} from "./panels.js";

export {
  type CanProxy,
  type ComponentTargetKey,
  createCanProxy,
  type DefinedPanel,
  type DefinePanelEntryArgs,
  definePanels,
  type PanelComponentSummary,
  type PanelTarget,
  type PanelVisibleContext,
  type PluginComponentOutputs,
  type PluginComponentSettings,
  type PluginOutputsUnion,
  type PluginSettingsUnion,
} from "./panels.js";

export interface InvokeActionBridgeArgs {
  readonly actionId: string;
  readonly payload?: unknown;
  readonly signal?: AbortSignal;
}

export interface StreamActionBridgeArgs {
  readonly actionId: string;
  readonly payload?: unknown;
  readonly signal?: AbortSignal;
}

export interface PluginStreamEvent<TData = unknown> {
  readonly event: string;
  readonly data?: TData;
  readonly binaryChunk?: Uint8Array;
}

export interface PluginHostBridge {
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly component: string;
  readonly componentType: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly outputs: Readonly<Record<string, string>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly allowedActions: ReadonlySet<string>;
  readonly invokeAction: (args: InvokeActionBridgeArgs) => Promise<unknown>;
  readonly streamAction: (
    args: StreamActionBridgeArgs,
  ) => AsyncIterable<PluginStreamEvent<unknown>>;
  readonly onInvalidate?: (prefix?: string) => void;
}

export interface PluginPanelContextValue {
  readonly bridge: PluginHostBridge;
  readonly invalidate: (prefix?: string) => void;
  readonly subscribeInvalidation: (
    actionId: string,
    listener: () => void,
  ) => () => void;
}

export const PluginPanelContext = createContext<PluginPanelContextValue | null>(
  null,
);

export type PluginPanelHostProviderProps =
  | {
      readonly bridge: PluginHostBridge;
      readonly children?: ReactNode;
    }
  | (PluginHostBridge & {
      readonly bridge?: undefined;
      readonly children?: ReactNode;
    });

function usePluginPanelContext(): PluginPanelContextValue {
  const ctx = useContext(PluginPanelContext);
  if (ctx === null) {
    throw new Error(
      "Plugin client hooks must be used within a <PluginPanelHostProvider>",
    );
  }
  return ctx;
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  return new Error(typeof value === "string" ? value : "Unknown plugin error");
}

function isAbortError(value: unknown): boolean {
  return value instanceof Error && value.name === "AbortError";
}

function serializeInputKey(input: unknown): string {
  if (input === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

export function PluginPanelHostProvider(
  props: PluginPanelHostProviderProps,
): ReactElement {
  const explicitBridge = props.bridge;
  const project = explicitBridge ? explicitBridge.project : props.project;
  const environment = explicitBridge
    ? explicitBridge.environment
    : props.environment;
  const namespace = explicitBridge ? explicitBridge.namespace : props.namespace;
  const component = explicitBridge ? explicitBridge.component : props.component;
  const componentType = explicitBridge
    ? explicitBridge.componentType
    : props.componentType;
  const settings = explicitBridge ? explicitBridge.settings : props.settings;
  const outputs = explicitBridge ? explicitBridge.outputs : props.outputs;
  const variables = explicitBridge ? explicitBridge.variables : props.variables;
  const allowedActions = explicitBridge
    ? explicitBridge.allowedActions
    : props.allowedActions;
  const invokeAction = explicitBridge
    ? explicitBridge.invokeAction
    : props.invokeAction;
  const streamAction = explicitBridge
    ? explicitBridge.streamAction
    : props.streamAction;
  const onInvalidate = explicitBridge
    ? explicitBridge.onInvalidate
    : props.onInvalidate;

  const bridge = useMemo<PluginHostBridge>(
    () => ({
      project,
      environment,
      namespace,
      component,
      componentType,
      settings,
      outputs,
      variables,
      allowedActions,
      invokeAction,
      streamAction,
      onInvalidate,
    }),
    [
      project,
      environment,
      namespace,
      component,
      componentType,
      settings,
      outputs,
      variables,
      allowedActions,
      invokeAction,
      streamAction,
      onInvalidate,
    ],
  );

  const listenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const onInvalidateRef = useRef(onInvalidate);
  onInvalidateRef.current = onInvalidate;

  const subscribeInvalidation = useCallback(
    (actionId: string, listener: () => void): (() => void) => {
      let bucket = listenersRef.current.get(actionId);
      if (bucket === undefined) {
        bucket = new Set();
        listenersRef.current.set(actionId, bucket);
      }
      bucket.add(listener);
      return () => {
        const current = listenersRef.current.get(actionId);
        if (current !== undefined) {
          current.delete(listener);
          if (current.size === 0) {
            listenersRef.current.delete(actionId);
          }
        }
      };
    },
    [],
  );

  const invalidate = useCallback((prefix?: string): void => {
    for (const [actionId, bucket] of listenersRef.current.entries()) {
      if (
        prefix === undefined ||
        actionId === prefix ||
        actionId.startsWith(`${prefix}-`)
      ) {
        for (const listener of bucket) {
          listener();
        }
      }
    }
    onInvalidateRef.current?.(prefix);
  }, []);

  const value = useMemo<PluginPanelContextValue>(
    () => ({
      bridge,
      invalidate,
      subscribeInvalidation,
    }),
    [bridge, invalidate, subscribeInvalidation],
  );

  return (
    <PluginPanelContext.Provider value={value}>
      {props.children}
    </PluginPanelContext.Provider>
  );
}

export interface UseQueryOptions {
  readonly enabled?: boolean;
  readonly refetchInterval?: number;
}

export interface UseQueryResult<TOutput> {
  readonly data: TOutput | undefined;
  readonly error: Error | null;
  readonly isLoading: boolean;
  readonly isFetching: boolean;
  readonly refetch: () => Promise<TOutput | undefined>;
}

export interface UseMutationOptions<TInput, TOutput> {
  readonly onSuccess?: (data: TOutput, input: TInput) => void | Promise<void>;
  readonly onError?: (error: Error, input: TInput) => void | Promise<void>;
}

export interface UseMutationResult<TInput, TOutput> {
  readonly mutate: IsOptionalInput<TInput> extends true
    ? (input?: TInput) => void
    : (input: TInput) => void;
  readonly mutateAsync: IsOptionalInput<TInput> extends true
    ? (input?: TInput) => Promise<TOutput>
    : (input: TInput) => Promise<TOutput>;
  readonly data: TOutput | undefined;
  readonly error: Error | null;
  readonly isPending: boolean;
  readonly reset: () => void;
}

export interface UseStreamOptions<TData> {
  readonly enabled?: boolean;
  readonly maxEvents?: number;
  readonly onEvent?: (event: PluginStreamEvent<TData>) => void;
  readonly onError?: (error: Error) => void;
}

export interface UseStreamResult<TInput, TData> {
  readonly events: readonly PluginStreamEvent<TData>[];
  readonly data: TData | undefined;
  readonly error: Error | null;
  readonly isStreaming: boolean;
  readonly start: (input?: TInput) => Promise<void>;
  readonly stop: () => void;
  readonly clear: () => void;
}

export interface UseComponentContextResult<
  TPlugin extends AnyPluginDefinition = AnyPluginDefinition,
  TKey extends ComponentTargetKey<TPlugin> | undefined = undefined,
> {
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly component: string;
  readonly componentType: TKey extends string ? TKey : string;
  readonly settings: TKey extends ComponentTargetKey<TPlugin>
    ? PluginComponentSettings<TPlugin, TKey>
    : PluginSettingsUnion<TPlugin>;
  readonly outputs: TKey extends ComponentTargetKey<TPlugin>
    ? PluginComponentOutputs<TPlugin, TKey>
    : PluginOutputsUnion<TPlugin>;
  readonly variables: Readonly<Record<string, string>>;
}

type IsOptionalInput<TInput> = [TInput] extends [undefined]
  ? true
  : undefined extends TInput
    ? true
    : Record<string, never> extends TInput
      ? true
      : false;

export interface QueryProcedureClient<TInput, TOutput> {
  readonly useQuery: IsOptionalInput<TInput> extends true
    ? (input?: TInput, options?: UseQueryOptions) => UseQueryResult<TOutput>
    : (input: TInput, options?: UseQueryOptions) => UseQueryResult<TOutput>;
  readonly useCan: () => boolean;
}

export interface MutationProcedureClient<TInput, TOutput> {
  readonly useMutation: (
    options?: UseMutationOptions<TInput, TOutput>,
  ) => UseMutationResult<TInput, TOutput>;
  readonly useCan: () => boolean;
}

export interface StreamProcedureClient<TInput, TData> {
  readonly useStream: (
    input?: TInput,
    options?: UseStreamOptions<TData>,
  ) => UseStreamResult<TInput, TData>;
  readonly useCan: () => boolean;
}

type ProcedureClient<TProc> = TProc extends {
  readonly _types?: {
    readonly kind: infer TKind;
    readonly input: infer TInput;
    readonly output: infer TOutput;
  };
}
  ? TKind extends "query"
    ? QueryProcedureClient<TInput, TOutput>
    : TKind extends "mutation"
      ? MutationProcedureClient<TInput, TOutput>
      : TKind extends "stream"
        ? StreamProcedureClient<TInput, TOutput>
        : never
  : never;

export type ActionClientTree<TActions> = {
  readonly [K in keyof TActions]: TActions[K] extends AnyActionProcedure
    ? ProcedureClient<TActions[K]>
    : TActions[K] extends ActionTree
      ? ActionClientTree<TActions[K]>
      : never;
};

export type ActionUtilsTree<TActions> = {
  readonly invalidate: () => void;
} & {
  readonly [K in keyof TActions]: TActions[K] extends AnyActionProcedure
    ? { readonly invalidate: () => void }
    : TActions[K] extends ActionTree
      ? ActionUtilsTree<TActions[K]>
      : never;
};

export type PluginClient<TPlugin extends AnyPluginDefinition> =
  ActionClientTree<TPlugin["actions"]> & {
    readonly useUtils: () => ActionUtilsTree<TPlugin["actions"]>;
    readonly useComponent: {
      (): UseComponentContextResult<TPlugin>;
      <TKey extends ComponentTargetKey<TPlugin>>(
        componentType: TKey,
      ): UseComponentContextResult<TPlugin, TKey>;
    };
  };

function useInternalCan(actionId: string): boolean {
  const { bridge } = usePluginPanelContext();
  return bridge.allowedActions.has(actionId);
}

function useInternalQuery(
  actionId: string,
  input?: unknown,
  options?: UseQueryOptions,
): UseQueryResult<unknown> {
  const { bridge, subscribeInvalidation } = usePluginPanelContext();
  const enabled = options?.enabled ?? true;
  const refetchInterval = options?.refetchInterval;
  const inputKey = serializeInputKey(input);

  const [data, setData] = useState<unknown>(undefined);
  const [error, setError] = useState<Error | null>(null);
  const [isFetching, setIsFetching] = useState<boolean>(false);
  const [hasLoaded, setHasLoaded] = useState<boolean>(false);

  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const inputRef = useRef(input);
  inputRef.current = input;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const executeFetch = useCallback(async (): Promise<unknown> => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    if (mountedRef.current) {
      setIsFetching(true);
      setError(null);
    }

    try {
      const result = await bridgeRef.current.invokeAction({
        actionId,
        payload: inputRef.current,
        signal: controller.signal,
      });
      if (mountedRef.current && controllerRef.current === controller) {
        setData(result);
        setHasLoaded(true);
        setIsFetching(false);
      }
      return result;
    } catch (err) {
      const normalized = toError(err);
      if (mountedRef.current && controllerRef.current === controller) {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setError(normalized);
        }
        setHasLoaded(true);
        setIsFetching(false);
      }
      return undefined;
    }
  }, [actionId]);

  useEffect(() => {
    void inputKey;
    if (!enabled) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      if (mountedRef.current) {
        setIsFetching(false);
      }
      return;
    }
    void executeFetch();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      if (mountedRef.current) {
        setIsFetching(false);
      }
    };
  }, [enabled, inputKey, executeFetch]);

  useEffect(() => {
    return subscribeInvalidation(actionId, () => {
      if (enabled) {
        void executeFetch();
      }
    });
  }, [actionId, enabled, executeFetch, subscribeInvalidation]);

  useEffect(() => {
    if (!enabled || refetchInterval === undefined || refetchInterval <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void executeFetch();
    }, refetchInterval);
    return () => {
      clearInterval(timer);
    };
  }, [enabled, refetchInterval, executeFetch]);

  return {
    data,
    error,
    isLoading: enabled && !hasLoaded,
    isFetching,
    refetch: executeFetch,
  };
}

function useInternalMutation(
  actionId: string,
  options?: UseMutationOptions<unknown, unknown>,
): UseMutationResult<unknown, unknown> {
  const { bridge } = usePluginPanelContext();
  const [data, setData] = useState<unknown>(undefined);
  const [error, setError] = useState<Error | null>(null);
  const [isPending, setIsPending] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const reset = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (mountedRef.current) {
      setData(undefined);
      setError(null);
      setIsPending(false);
    }
  }, []);

  const mutateAsync = useCallback(
    async (input?: unknown): Promise<unknown> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      if (mountedRef.current) {
        setIsPending(true);
        setError(null);
      }

      let result: unknown;
      try {
        result = await bridgeRef.current.invokeAction({
          actionId,
          payload: input,
          signal: controller.signal,
        });
      } catch (err) {
        const normalized = toError(err);
        const isCurrent =
          mountedRef.current && controllerRef.current === controller;
        const wasAborted = controller.signal.aborted || isAbortError(err);
        if (isCurrent) {
          if (!wasAborted) {
            setError(normalized);
          }
          setIsPending(false);
        }
        if (isCurrent && !wasAborted) {
          await optionsRef.current?.onError?.(normalized, input);
        }
        throw normalized;
      }

      if (mountedRef.current && controllerRef.current === controller) {
        setData(result);
        setIsPending(false);
        await optionsRef.current?.onSuccess?.(result, input);
      }
      return result;
    },
    [actionId],
  );

  const mutate = useCallback(
    (input?: unknown): void => {
      void mutateAsync(input).catch(() => {});
    },
    [mutateAsync],
  );

  return {
    mutate,
    mutateAsync,
    data,
    error,
    isPending,
    reset,
  };
}

const DEFAULT_MAX_STREAM_EVENTS = 1000;

function useInternalStream(
  actionId: string,
  defaultInput?: unknown,
  options?: UseStreamOptions<unknown>,
): UseStreamResult<unknown, unknown> {
  const { bridge } = usePluginPanelContext();
  const enabled = options?.enabled ?? false;
  const inputKey = serializeInputKey(defaultInput);

  const [events, setEvents] = useState<readonly PluginStreamEvent<unknown>[]>(
    [],
  );
  const [data, setData] = useState<unknown>(undefined);
  const [error, setError] = useState<Error | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const defaultInputRef = useRef(defaultInput);
  defaultInputRef.current = defaultInput;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const stop = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (mountedRef.current) {
      setIsStreaming(false);
    }
  }, []);

  const clear = useCallback(() => {
    if (mountedRef.current) {
      setEvents([]);
      setData(undefined);
      setError(null);
    }
  }, []);

  const start = useCallback(
    async (overrideInput?: unknown): Promise<void> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      if (mountedRef.current) {
        setEvents([]);
        setData(undefined);
        setIsStreaming(true);
        setError(null);
      }

      try {
        const iterable = bridgeRef.current.streamAction({
          actionId,
          payload:
            overrideInput !== undefined
              ? overrideInput
              : defaultInputRef.current,
          signal: controller.signal,
        });

        for await (const rawEvent of iterable) {
          if (
            controller.signal.aborted ||
            !mountedRef.current ||
            controllerRef.current !== controller
          ) {
            break;
          }
          const maxEvents =
            optionsRef.current?.maxEvents ?? DEFAULT_MAX_STREAM_EVENTS;
          setEvents((prev) => {
            const next = [...prev, rawEvent];
            return maxEvents > 0 && next.length > maxEvents
              ? next.slice(next.length - maxEvents)
              : next;
          });
          if (rawEvent.data !== undefined) {
            setData(rawEvent.data);
          }
          optionsRef.current?.onEvent?.(rawEvent);
        }
      } catch (err) {
        if (
          mountedRef.current &&
          controllerRef.current === controller &&
          !controller.signal.aborted &&
          !isAbortError(err)
        ) {
          const normalized = toError(err);
          setError(normalized);
          optionsRef.current?.onError?.(normalized);
        }
      } finally {
        if (mountedRef.current && controllerRef.current === controller) {
          controllerRef.current = null;
          setIsStreaming(false);
        }
      }
    },
    [actionId],
  );

  useEffect(() => {
    void inputKey;
    if (!enabled) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      if (mountedRef.current) {
        setIsStreaming(false);
      }
      return;
    }
    void start();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      if (mountedRef.current) {
        setIsStreaming(false);
      }
    };
  }, [enabled, inputKey, start]);

  return {
    events,
    data,
    error,
    isStreaming,
    start,
    stop,
    clear,
  };
}

function buildUtilsProxy(
  invalidate: (prefix?: string) => void,
  path: readonly string[],
): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === "symbol") {
          return undefined;
        }
        if (prop === "invalidate") {
          return () => {
            invalidate(path.length === 0 ? undefined : toActionId(path));
          };
        }
        return buildUtilsProxy(invalidate, [...path, prop]);
      },
    },
  );
}

function useInternalUtils(): unknown {
  const { invalidate } = usePluginPanelContext();
  return useMemo(() => buildUtilsProxy(invalidate, []), [invalidate]);
}

function useInternalComponent(
  _componentType?: string,
): UseComponentContextResult {
  const { bridge } = usePluginPanelContext();
  return useMemo(
    () => ({
      project: bridge.project,
      environment: bridge.environment,
      namespace: bridge.namespace,
      component: bridge.component,
      componentType: bridge.componentType,
      settings: bridge.settings,
      outputs: bridge.outputs,
      variables: bridge.variables ?? {},
    }),
    [bridge],
  );
}

function buildClientProxy(path: readonly string[]): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === "symbol") {
          return undefined;
        }
        if (path.length === 0) {
          if (prop === "useUtils") {
            return useInternalUtils;
          }
          if (prop === "useComponent") {
            return useInternalComponent;
          }
          return buildClientProxy([prop]);
        }

        const actionId = toActionId(path);
        if (prop === "useQuery") {
          return (input?: unknown, options?: UseQueryOptions) =>
            useInternalQuery(actionId, input, options);
        }
        if (prop === "useMutation") {
          return (options?: UseMutationOptions<unknown, unknown>) =>
            useInternalMutation(actionId, options);
        }
        if (prop === "useStream") {
          return (input?: unknown, options?: UseStreamOptions<unknown>) =>
            useInternalStream(actionId, input, options);
        }
        if (prop === "useCan") {
          return () => useInternalCan(actionId);
        }
        return buildClientProxy([...path, prop]);
      },
    },
  );
}

export function createClient<
  TPlugin extends AnyPluginDefinition,
>(): PluginClient<TPlugin>;
export function createClient(): unknown {
  return buildClientProxy([]);
}
