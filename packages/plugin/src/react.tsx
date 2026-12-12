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

export interface PluginProjectInfo {
  readonly name: string;
  readonly displayName?: string;
}

export interface PluginEnvironmentInfo {
  readonly name: string;
  readonly namespace: string;
}

export interface PluginOutputMeta {
  readonly name: string;
  readonly description?: string;
  readonly sensitive?: boolean;
  readonly value?: string;
}

export interface PluginComponentInfo {
  readonly name: string;
  readonly componentType: string;
  readonly plugin?: string;
  readonly status?: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly outputs: readonly PluginOutputMeta[];
}

export interface PluginCapabilities {
  readonly actions: Readonly<Record<string, boolean>>;
}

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

export interface PluginRuntimeBridge {
  readonly component: PluginComponentInfo;
  readonly environment: PluginEnvironmentInfo;
  readonly project: PluginProjectInfo;
  readonly capabilities: PluginCapabilities | readonly string[];
  readonly invokeAction: (args: InvokeActionBridgeArgs) => Promise<unknown>;
  readonly streamAction: (
    args: StreamActionBridgeArgs,
  ) => AsyncIterable<PluginStreamEvent<unknown>>;
}

export type PluginProviderProps =
  | (PluginRuntimeBridge & {
      readonly children?: ReactNode;
      readonly bridge?: undefined;
    })
  | {
      readonly bridge: PluginRuntimeBridge;
      readonly children?: ReactNode;
    };

export interface UseComponentResult {
  readonly component: PluginComponentInfo;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly outputs: readonly PluginOutputMeta[];
  readonly project: PluginProjectInfo;
  readonly environment: PluginEnvironmentInfo;
}

export interface UseActionOptions<TOutput> {
  readonly parse?: (raw: unknown) => TOutput;
}

export interface UseActionResult<TInput = unknown, TOutput = unknown> {
  readonly run: (payload?: TInput) => Promise<TOutput>;
  readonly data: TOutput | undefined;
  readonly error: Error | null;
  readonly isLoading: boolean;
  readonly reset: () => void;
}

export interface UseStreamActionOptions<TData> {
  readonly parse?: (raw: unknown) => TData;
}

export interface UseStreamActionResult<TInput = unknown, TData = unknown> {
  readonly start: (payload?: TInput) => Promise<void>;
  readonly stop: () => void;
  readonly events: readonly PluginStreamEvent<TData>[];
  readonly isStreaming: boolean;
  readonly error: Error | null;
  readonly clear: () => void;
}

const PluginRuntimeContext = createContext<PluginRuntimeBridge | null>(null);

function usePluginBridge(): PluginRuntimeBridge {
  const bridge = useContext(PluginRuntimeContext);
  if (bridge === null) {
    throw new Error("Plugin hooks must be used within a <PluginProvider>");
  }
  return bridge;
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

export function PluginProvider(props: PluginProviderProps): ReactElement {
  const explicitBridge = props.bridge;
  const component = explicitBridge ? explicitBridge.component : props.component;
  const environment = explicitBridge
    ? explicitBridge.environment
    : props.environment;
  const project = explicitBridge ? explicitBridge.project : props.project;
  const capabilities = explicitBridge
    ? explicitBridge.capabilities
    : props.capabilities;
  const invokeAction = explicitBridge
    ? explicitBridge.invokeAction
    : props.invokeAction;
  const streamAction = explicitBridge
    ? explicitBridge.streamAction
    : props.streamAction;

  const value = useMemo<PluginRuntimeBridge>(
    () => ({
      component,
      environment,
      project,
      capabilities,
      invokeAction,
      streamAction,
    }),
    [component, environment, project, capabilities, invokeAction, streamAction],
  );

  return (
    <PluginRuntimeContext.Provider value={value}>
      {props.children}
    </PluginRuntimeContext.Provider>
  );
}

export function useComponent(): UseComponentResult {
  const bridge = usePluginBridge();
  return useMemo(
    () => ({
      component: bridge.component,
      settings: bridge.component.settings,
      outputs: bridge.component.outputs,
      project: bridge.project,
      environment: bridge.environment,
    }),
    [bridge.component, bridge.project, bridge.environment],
  );
}

export function useCanAction(actionId: string): boolean {
  const bridge = usePluginBridge();
  return useMemo(() => {
    const { capabilities } = bridge;
    if ("actions" in capabilities) {
      return Boolean(capabilities.actions[actionId]);
    }
    return capabilities.includes(actionId);
  }, [bridge, actionId]);
}

export function useAction<TInput = unknown>(
  actionId: string,
): UseActionResult<TInput, unknown>;
export function useAction<TInput, TOutput>(
  actionId: string,
  options: UseActionOptions<TOutput> & {
    readonly parse: (raw: unknown) => TOutput;
  },
): UseActionResult<TInput, TOutput>;
export function useAction<TInput = unknown, TOutput = unknown>(
  actionId: string,
  options?: UseActionOptions<TOutput>,
): UseActionResult<TInput, TOutput | unknown> {
  const bridge = usePluginBridge();
  const [data, setData] = useState<TOutput | unknown>(undefined);
  const [error, setError] = useState<Error | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const parseRef = useRef(options?.parse);
  parseRef.current = options?.parse;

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
    setData(undefined);
    setError(null);
    setIsLoading(false);
  }, []);

  const run = useCallback(
    async (payload?: TInput): Promise<TOutput | unknown> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      setIsLoading(true);
      setError(null);

      try {
        const raw = await bridge.invokeAction({
          actionId,
          payload,
          signal: controller.signal,
        });
        const parsed = parseRef.current ? parseRef.current(raw) : raw;
        if (mountedRef.current && controllerRef.current === controller) {
          setData(parsed);
          setIsLoading(false);
        }
        return parsed;
      } catch (err) {
        const normalized = toError(err);
        if (mountedRef.current && controllerRef.current === controller) {
          if (!controller.signal.aborted && !isAbortError(err)) {
            setError(normalized);
          }
          setIsLoading(false);
        }
        throw normalized;
      }
    },
    [bridge, actionId],
  );

  return {
    run,
    data,
    error,
    isLoading,
    reset,
  };
}

export function useStreamAction<TInput = unknown>(
  actionId: string,
): UseStreamActionResult<TInput, unknown>;
export function useStreamAction<TInput, TData>(
  actionId: string,
  options: UseStreamActionOptions<TData> & {
    readonly parse: (raw: unknown) => TData;
  },
): UseStreamActionResult<TInput, TData>;
export function useStreamAction<TInput = unknown, TData = unknown>(
  actionId: string,
  options?: UseStreamActionOptions<TData>,
): UseStreamActionResult<TInput, TData | unknown> {
  const bridge = usePluginBridge();
  const [events, setEvents] = useState<
    readonly PluginStreamEvent<TData | unknown>[]
  >([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const parseRef = useRef(options?.parse);
  parseRef.current = options?.parse;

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
    setEvents([]);
    setError(null);
  }, []);

  const start = useCallback(
    async (payload?: TInput): Promise<void> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      setIsStreaming(true);
      setError(null);

      try {
        const iterable = bridge.streamAction({
          actionId,
          payload,
          signal: controller.signal,
        });

        for await (const rawEvent of iterable) {
          if (controller.signal.aborted || !mountedRef.current) {
            break;
          }
          const nextEvent: PluginStreamEvent<TData | unknown> = {
            event: rawEvent.event,
            data:
              parseRef.current && rawEvent.data !== undefined
                ? parseRef.current(rawEvent.data)
                : rawEvent.data,
            binaryChunk: rawEvent.binaryChunk,
          };
          setEvents((prev) => [...prev, nextEvent]);
        }
      } catch (err) {
        if (
          mountedRef.current &&
          controllerRef.current === controller &&
          !controller.signal.aborted &&
          !isAbortError(err)
        ) {
          setError(toError(err));
        }
      } finally {
        if (mountedRef.current && controllerRef.current === controller) {
          controllerRef.current = null;
          setIsStreaming(false);
        }
      }
    },
    [bridge, actionId],
  );

  return {
    start,
    stop,
    events,
    isStreaming,
    error,
    clear,
  };
}
