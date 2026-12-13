import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { AnyDefinedPanel } from "./panels.js";
import type { PluginPlatformClient } from "./platform.js";
import {
  isRuntimeOutputRef,
  isWorkloadProvision,
  type ProvisionSpec,
  type RuntimeOutputRef,
} from "./provision.js";
import {
  compileSettingsSchema,
  formatStandardIssues,
  type InferSettingsOutput,
  isStandardSchema,
  type JsonSchemaObject,
  type SettingsSchema,
  validateWithStandardSchema,
} from "./settings.js";

export const PLUGIN_CAPABILITIES = [
  "component:read",
  "component:write",
  "jobs:run",
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export type WorkloadKind = "stateless" | "stateful";

export interface ConditionalWorkloadArg {
  readonly when?: string;
  readonly value: string | readonly string[];
}

export type WorkloadArg = string | ConditionalWorkloadArg;

export interface ConditionalWorkloadEnvValue {
  readonly when?: string;
  readonly value: string;
}

export type WorkloadEnvValue = string | ConditionalWorkloadEnvValue;

export interface WorkloadPort {
  readonly name: string;
  readonly port: string | number;
  readonly protocol?: "TCP" | "UDP";
}

export type WorkloadSecretFormat = "alphanumeric" | "hex" | "base64";

export interface WorkloadSecretSpec {
  readonly generate: WorkloadSecretFormat;
  readonly length?: number;
}

export interface WorkloadFileSpec {
  readonly path: string;
  readonly content: string;
  readonly secret?: boolean;
  readonly when?: string;
}

export interface WorkloadVolumeSpec {
  readonly name: string;
  readonly mountPath: string;
  readonly size: string;
  readonly when?: string;
}

export interface WorkloadResourcesSpec {
  readonly cpu?: string;
  readonly memory?: string;
  readonly cpuLimit?: string;
  readonly memoryLimit?: string;
}

export interface WorkloadHttpGetProbe {
  readonly path: string;
  readonly port: string | number;
}

export interface WorkloadTcpSocketProbe {
  readonly port: string | number;
}

export interface WorkloadProbe {
  readonly httpGet?: WorkloadHttpGetProbe;
  readonly tcpSocket?: WorkloadTcpSocketProbe;
  readonly exec?: readonly string[];
  readonly initialDelaySeconds?: number;
  readonly periodSeconds?: number;
}

export interface WorkloadProbesSpec {
  readonly readiness?: WorkloadProbe;
  readonly liveness?: WorkloadProbe;
}

export interface WorkloadRouteSpec {
  readonly when?: string;
  readonly host: string;
  readonly port: string | number;
  readonly pathPrefix?: string;
}

export interface WorkloadSpec {
  readonly kind: WorkloadKind;
  readonly image: string;
  readonly replicas?: string | number;
  readonly command?: readonly WorkloadArg[];
  readonly args?: readonly WorkloadArg[];
  readonly env?: Readonly<Record<string, WorkloadEnvValue>>;
  readonly inheritEnvVars?: boolean;
  readonly ports?: readonly WorkloadPort[];
  readonly secrets?: Readonly<Record<string, WorkloadSecretSpec>>;
  readonly files?: readonly WorkloadFileSpec[];
  readonly volumes?: readonly WorkloadVolumeSpec[];
  readonly resources?: WorkloadResourcesSpec;
  readonly probes?: WorkloadProbesSpec;
  readonly route?: WorkloadRouteSpec;
}

export type ActionRole = "viewer" | "deployer" | "editor" | "admin";

export type ActionKind = "query" | "mutation" | "stream";

export type PluginErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PRECONDITION_FAILED"
  | "UNAVAILABLE"
  | "INTERNAL";

export interface PluginErrorArgs {
  readonly code: PluginErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "EAI_AGAIN",
]);

const REDIS_AUTH_ERROR_RE = /\b(?:WRONGPASS|NOAUTH)\b/;
const REDIS_LOADING_ERROR_RE = /\bLOADING\b/;

function isHttpStatusCode(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

function mapHttpStatusToPluginErrorCode(status: number): PluginErrorCode {
  switch (status) {
    case 400:
    case 422:
      return "BAD_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 412:
      return "PRECONDITION_FAILED";
    case 429:
    case 502:
    case 503:
    case 504:
      return "UNAVAILABLE";
    default:
      return "INTERNAL";
  }
}

function getStringCode(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string"
  ) {
    return value.code;
  }
  return undefined;
}

function getErrorName(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string"
  ) {
    return value.name;
  }
  return undefined;
}

function isNetworkError(err: unknown): boolean {
  const directCode = getStringCode(err);
  if (directCode !== undefined && NETWORK_ERROR_CODES.has(directCode)) {
    return true;
  }
  if (typeof err === "object" && err !== null && "cause" in err) {
    const causeCode = getStringCode(err.cause);
    if (causeCode !== undefined && NETWORK_ERROR_CODES.has(causeCode)) {
      return true;
    }
  }
  return false;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  const directName = getErrorName(err);
  if (directName === "AbortError" || directName === "TimeoutError") {
    return true;
  }
  if (typeof err === "object" && err !== null && "cause" in err) {
    const causeName = getErrorName(err.cause);
    if (causeName === "AbortError" || causeName === "TimeoutError") {
      return true;
    }
  }
  return false;
}

function extractNonEmptyMessageProp(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string"
  ) {
    const trimmed = value.message.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return undefined;
}

function extractBodyMessage(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("body" in err)) {
    return undefined;
  }
  const { body } = err;
  if (body instanceof Uint8Array) {
    const decoded = new TextDecoder().decode(body).trim();
    if (decoded.length === 0) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(decoded);
      return extractNonEmptyMessageProp(parsed);
    } catch {
      return undefined;
    }
  }
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return extractNonEmptyMessageProp(parsed);
    } catch {
      return undefined;
    }
  }
  return extractNonEmptyMessageProp(body);
}

function extractResponseError(
  err: unknown,
): { readonly status: number; readonly message?: string } | undefined {
  if (
    typeof err !== "object" ||
    err === null ||
    !("response" in err) ||
    typeof err.response !== "object" ||
    err.response === null ||
    !("status" in err.response) ||
    !isHttpStatusCode(err.response.status)
  ) {
    return undefined;
  }

  let message: string | undefined;
  if (
    "responseData" in err &&
    typeof err.responseData === "object" &&
    err.responseData !== null &&
    "errorMessage" in err.responseData &&
    typeof err.responseData.errorMessage === "string" &&
    err.responseData.errorMessage.trim().length > 0
  ) {
    message = err.responseData.errorMessage.trim();
  } else if ("cause" in err) {
    message = extractNonEmptyMessageProp(err.cause);
  }

  return {
    status: err.response.status,
    ...(message !== undefined ? { message } : {}),
  };
}

function extractHttpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  if (
    "status" in err &&
    typeof err.status === "number" &&
    Number.isFinite(err.status)
  ) {
    return err.status;
  }
  if (
    "statusCode" in err &&
    typeof err.statusCode === "number" &&
    Number.isFinite(err.statusCode)
  ) {
    return err.statusCode;
  }
  if (
    "httpStatus" in err &&
    typeof err.httpStatus === "number" &&
    Number.isFinite(err.httpStatus)
  ) {
    return err.httpStatus;
  }
  if (
    "$metadata" in err &&
    typeof err.$metadata === "object" &&
    err.$metadata !== null &&
    "httpStatusCode" in err.$metadata &&
    typeof err.$metadata.httpStatusCode === "number" &&
    Number.isFinite(err.$metadata.httpStatusCode)
  ) {
    return err.$metadata.httpStatusCode;
  }
  if ("code" in err && isHttpStatusCode(err.code)) {
    return err.code;
  }
  return undefined;
}

function extractErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error && err.message.length > 0) {
    return err.message;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof err.message === "string" &&
    err.message.length > 0
  ) {
    return err.message;
  }
  if (typeof err === "string" && err.length > 0) {
    return err;
  }
  return undefined;
}

export class PluginError extends Error {
  readonly code: PluginErrorCode;

  constructor(args: PluginErrorArgs);
  constructor(
    code: PluginErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  );
  constructor(
    codeOrArgs: PluginErrorCode | PluginErrorArgs,
    message?: string,
    options?: { readonly cause?: unknown },
  ) {
    if (typeof codeOrArgs === "string") {
      super(message ?? codeOrArgs, options);
      this.name = "PluginError";
      this.code = codeOrArgs;
    } else {
      super(
        codeOrArgs.message,
        codeOrArgs.cause !== undefined
          ? { cause: codeOrArgs.cause }
          : undefined,
      );
      this.name = "PluginError";
      this.code = codeOrArgs.code;
    }
  }

  static fromHttpStatus(
    status: number,
    message: string,
    opts?: { readonly cause?: unknown },
  ): PluginError {
    return new PluginError(
      mapHttpStatusToPluginErrorCode(status),
      message,
      opts,
    );
  }

  static fromError(err: unknown, fallbackMessage?: string): PluginError {
    if (err instanceof PluginError) {
      return err;
    }
    const rawMessage = extractErrorMessage(err);
    const defaultMessage =
      rawMessage ?? fallbackMessage ?? "Unexpected plugin error";
    if (isNetworkError(err) || isAbortOrTimeoutError(err)) {
      return new PluginError("UNAVAILABLE", defaultMessage, { cause: err });
    }
    const responseErr = extractResponseError(err);
    if (responseErr !== undefined) {
      return PluginError.fromHttpStatus(
        responseErr.status,
        responseErr.message ?? defaultMessage,
        { cause: err },
      );
    }
    const httpStatus = extractHttpStatus(err);
    if (httpStatus !== undefined) {
      const bodyMessage = extractBodyMessage(err);
      return PluginError.fromHttpStatus(
        httpStatus,
        bodyMessage ?? defaultMessage,
        { cause: err },
      );
    }
    if (rawMessage !== undefined) {
      if (REDIS_AUTH_ERROR_RE.test(rawMessage)) {
        return new PluginError("UNAUTHORIZED", rawMessage, { cause: err });
      }
      if (REDIS_LOADING_ERROR_RE.test(rawMessage)) {
        return new PluginError("UNAVAILABLE", rawMessage, { cause: err });
      }
    }
    return new PluginError("INTERNAL", defaultMessage, { cause: err });
  }
}

export type ActionValidationPhase = "input" | "output" | "settings";

export class ActionValidationError extends Error {
  readonly phase: ActionValidationPhase;
  readonly issues: readonly StandardSchemaV1.Issue[];

  constructor(
    phase: ActionValidationPhase,
    issues: readonly StandardSchemaV1.Issue[],
  ) {
    super(`Invalid action ${phase}: ${formatStandardIssues(issues)}`);
    this.name = "ActionValidationError";
    this.phase = phase;
    this.issues = issues;
  }
}

const DNS_1035_LABEL_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;

export function toActionId(path: readonly string[]): string {
  return path
    .map((segment) =>
      segment
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
        .replace(/[_\s]+/g, "-")
        .toLowerCase(),
    )
    .filter((segment) => segment.length > 0)
    .join("-");
}

function humanizeIdentifier(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function humanizeActionPath(path: readonly string[]): string {
  return path.map(humanizeIdentifier).join(" ");
}

function assertDns1035(value: string, label: string, maxLength = 63): void {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    !DNS_1035_LABEL_RE.test(value)
  ) {
    throw new Error(
      `Invalid ${label} "${value}": must be a DNS-1035 label (lowercase letters, digits, '-', starting with a letter, ending with a letter or digit, max ${maxLength} chars)`,
    );
  }
}

export interface OutputEntrySpec {
  readonly value?: string;
  readonly backends?: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly description?: string;
  readonly sensitive?: boolean;
}

export type OutputSpec = string | OutputEntrySpec | RuntimeOutputRef;

export interface OutputDefinition {
  readonly name: string;
  readonly value?: string;
  readonly backends?: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly description?: string;
  readonly sensitive?: boolean;
}

function isOutputEntrySpec(spec: OutputSpec): spec is OutputEntrySpec {
  return (
    typeof spec === "object" &&
    spec !== null &&
    !isRuntimeOutputRef(spec) &&
    ("value" in spec || "backends" in spec)
  );
}

export function normalizeOutputsRecord(
  outputs: Readonly<Record<string, OutputSpec>> | undefined,
): readonly OutputDefinition[] {
  if (outputs === undefined) {
    return [];
  }
  const result: OutputDefinition[] = [];
  for (const [name, spec] of Object.entries(outputs)) {
    if (isRuntimeOutputRef(spec)) {
      result.push({
        name,
        backends: { [spec.runtime]: spec.ref },
        ...(spec.description !== undefined
          ? { description: spec.description }
          : {}),
        ...(spec.sensitive !== undefined ? { sensitive: spec.sensitive } : {}),
      });
    } else if (isOutputEntrySpec(spec)) {
      result.push({
        name,
        ...(spec.value !== undefined ? { value: spec.value } : {}),
        ...(spec.backends !== undefined ? { backends: spec.backends } : {}),
        ...(spec.description !== undefined
          ? { description: spec.description }
          : {}),
        ...(spec.sensitive !== undefined ? { sensitive: spec.sensitive } : {}),
      });
    } else {
      result.push({
        name,
        value: spec,
      });
    }
  }
  return result;
}

export type InferOutputs<TOutputsDef extends Record<string, OutputSpec>> = [
  Extract<keyof TOutputsDef, string>,
] extends [never]
  ? Readonly<Record<string, string>>
  : Readonly<Record<Extract<keyof TOutputsDef, string>, string>>;

export interface ActionActorInfo {
  readonly user: string;
  readonly groups: readonly string[];
}

export function formatServiceHost(
  component: string,
  namespace: string,
): string {
  const trimmedComponent = component.trim();
  const trimmedNamespace = namespace.trim();
  return trimmedComponent.length > 0 && trimmedNamespace.length > 0
    ? `${trimmedComponent}.${trimmedNamespace}.svc`
    : "";
}

export function createRequireOutput(
  outputs: Readonly<Record<string, string>>,
): (key: string) => string {
  return (key: string): string => {
    const raw = Object.hasOwn(outputs, key) ? outputs[key] : undefined;
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value.length > 0) {
      return value;
    }
    throw new PluginError(
      "PRECONDITION_FAILED",
      `Component output "${key}" is not ready yet`,
    );
  };
}

export interface BaseActionContext<
  TSettings = Readonly<Record<string, unknown>>,
  TOutputs = Readonly<Record<string, string>>,
> {
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly component: string;
  readonly componentType: string;
  readonly serviceHost: string;
  readonly actor: ActionActorInfo;
  readonly settings: TSettings;
  readonly variables: Readonly<Record<string, string>>;
  readonly outputs: TOutputs;
  readonly requireOutput: (key: Extract<keyof TOutputs, string>) => string;
  readonly platform: PluginPlatformClient;
  readonly signal: AbortSignal;
}

export type ActionHandlerContext = BaseActionContext<
  Readonly<Record<string, unknown>>,
  Readonly<Record<string, string>>
>;

export interface StreamActionEvent<TData = unknown> {
  readonly event: string;
  readonly data?: TData;
  readonly binaryChunk?: Uint8Array;
}

const middlewareResultSymbol: unique symbol = Symbol(
  "moonrake.middlewareResult",
);

export interface MiddlewareResult<
  TExtra extends Record<string, unknown> = Record<string, never>,
> {
  readonly [middlewareResultSymbol]: true;
  readonly _extra?: TExtra;
  readonly value: unknown;
}

export interface MiddlewareNextFn {
  (): Promise<MiddlewareResult<Record<string, never>>>;
  <TExtra extends Record<string, unknown>>(
    extra: TExtra,
  ): Promise<MiddlewareResult<TExtra>>;
}

export interface MiddlewareArgs<TCtx> {
  readonly ctx: TCtx;
  readonly next: MiddlewareNextFn;
}

export type ActionMiddleware<
  TCtx,
  TExtra extends Record<string, unknown> = Record<string, never>,
> = (args: MiddlewareArgs<TCtx>) => Promise<MiddlewareResult<TExtra>>;

type ContextRunner<TCtx> = (
  baseCtx: ActionHandlerContext,
  invoke: (ctx: TCtx) => Promise<unknown>,
) => Promise<unknown>;

function narrowContext<TCtx>(ctx: ActionHandlerContext): TCtx;
function narrowContext(ctx: unknown): unknown {
  return ctx;
}

function mergeContext<TCtx, TExtra>(ctx: TCtx, extra: unknown): TCtx & TExtra;
function mergeContext(ctx: unknown, extra: unknown): unknown {
  if (
    typeof ctx === "object" &&
    ctx !== null &&
    typeof extra === "object" &&
    extra !== null
  ) {
    return { ...ctx, ...extra };
  }
  return ctx;
}

function createNextFn(
  onNext: (extra: unknown) => Promise<unknown>,
): MiddlewareNextFn {
  async function next(): Promise<MiddlewareResult<Record<string, never>>>;
  async function next<TExtra extends Record<string, unknown>>(
    extra: TExtra,
  ): Promise<MiddlewareResult<TExtra>>;
  async function next(
    extra?: Record<string, unknown>,
  ): Promise<MiddlewareResult<Record<string, unknown>>> {
    const value = await onNext(extra);
    return {
      [middlewareResultSymbol]: true,
      value,
    };
  }
  return next;
}

function composeRunner<TCtx, TExtra extends Record<string, unknown>>(
  prev: ContextRunner<TCtx>,
  middleware: ActionMiddleware<TCtx, TExtra>,
): ContextRunner<TCtx & TExtra> {
  return (baseCtx, invoke) =>
    prev(baseCtx, async (ctx) => {
      const next = createNextFn(async (extra) => {
        const merged = mergeContext<TCtx, TExtra>(ctx, extra);
        return await invoke(merged);
      });
      const result = await middleware({ ctx, next });
      return result.value;
    });
}

const COMPONENT_REF_BRAND: unique symbol = Symbol("moonrake.componentRef");

interface ComponentIdentity {
  readonly [COMPONENT_REF_BRAND]: true;
  readonly displayName: string;
  readonly settingsSchema: SettingsSchema;
  readonly provisionSettingsSchemas: readonly SettingsSchema[];
}

type ActionTargetRef =
  | { readonly kind: "component"; readonly ref: ComponentIdentity }
  | { readonly kind: "explicit"; readonly targets: readonly string[] };

const ACTION_PROCEDURE_BRAND: unique symbol = Symbol(
  "moonrake.actionProcedure",
);

export interface ActionProcedure<
  TKind extends ActionKind = ActionKind,
  TCallInput = unknown,
  TCallOutput = unknown,
> {
  readonly [ACTION_PROCEDURE_BRAND]: true;
  readonly _types?: {
    readonly kind: TKind;
    readonly input: TCallInput;
    readonly output: TCallOutput;
  };
  readonly kind: TKind;
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly streaming: TKind extends "stream" ? true : false;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly execute?: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => Promise<unknown>;
  readonly executeStream?: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => AsyncIterable<StreamActionEvent<unknown>>;
}

export type AnyActionProcedure =
  | ActionProcedure<"query", unknown, unknown>
  | ActionProcedure<"mutation", unknown, unknown>
  | ActionProcedure<"stream", unknown, unknown>;

export function isActionProcedure(value: unknown): value is AnyActionProcedure {
  return (
    typeof value === "object" &&
    value !== null &&
    ACTION_PROCEDURE_BRAND in value
  );
}

type InferSchemaCallInput<TSchema> =
  TSchema extends StandardSchemaV1<infer TIn, unknown> ? TIn : undefined;

type InferSchemaHandlerInput<TSchema> =
  TSchema extends StandardSchemaV1<unknown, infer TOut> ? TOut : undefined;

type InferSchemaHandlerOutput<TSchema> =
  TSchema extends StandardSchemaV1<infer TIn, unknown> ? TIn : unknown;

type InferSchemaCallOutput<TSchema, TFallback> =
  TSchema extends StandardSchemaV1<unknown, infer TOut> ? TOut : TFallback;

interface AsyncChannel<T> {
  readonly push: (item: T) => Promise<boolean>;
  readonly close: () => void;
  readonly fail: (err: unknown) => void;
  readonly iterable: AsyncIterable<T>;
}

function createAsyncChannel<T>(
  onAbort?: () => void,
  waitForCompletion?: () => Promise<void>,
  onStart?: () => void,
): AsyncChannel<T> {
  let closed = false;
  let aborted = false;
  let failure: { readonly error: unknown } | null = null;
  let pendingValue: {
    readonly value: T;
    readonly resolvePush: (accepted: boolean) => void;
  } | null = null;
  let pendingPull: {
    readonly resolve: (result: IteratorResult<T>) => void;
    readonly reject: (err: unknown) => void;
  } | null = null;

  const push = (item: T): Promise<boolean> => {
    if (closed || aborted || failure !== null) {
      return Promise.resolve(false);
    }
    if (pendingPull !== null) {
      const pull = pendingPull;
      pendingPull = null;
      pull.resolve({ value: item, done: false });
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolvePush) => {
      pendingValue = { value: item, resolvePush };
    });
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (pendingPull !== null) {
      const pull = pendingPull;
      pendingPull = null;
      pull.resolve({ value: undefined, done: true });
    }
  };

  const fail = (err: unknown): void => {
    if (closed || failure !== null) return;
    failure = { error: err };
    closed = true;
    if (pendingValue !== null) {
      const val = pendingValue;
      pendingValue = null;
      val.resolvePush(false);
    }
    if (pendingPull !== null) {
      const pull = pendingPull;
      pendingPull = null;
      pull.reject(err);
    }
  };

  const iterator: AsyncIterator<T> = {
    next(): Promise<IteratorResult<T>> {
      onStart?.();
      if (pendingValue !== null) {
        const val = pendingValue;
        pendingValue = null;
        val.resolvePush(true);
        return Promise.resolve({ value: val.value, done: false });
      }
      if (failure !== null) {
        const err = failure.error;
        failure = null;
        return Promise.reject(err);
      }
      if (closed) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise<IteratorResult<T>>((resolve, reject) => {
        pendingPull = { resolve, reject };
      });
    },
    async return(): Promise<IteratorResult<T>> {
      aborted = true;
      closed = true;
      if (pendingValue !== null) {
        const val = pendingValue;
        pendingValue = null;
        val.resolvePush(false);
      }
      if (pendingPull !== null) {
        const pull = pendingPull;
        pendingPull = null;
        pull.resolve({ value: undefined, done: true });
      }
      onAbort?.();
      if (waitForCompletion !== undefined) {
        await waitForCompletion();
      }
      return { value: undefined, done: true };
    },
  };

  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };

  return { push, close, fail, iterable };
}

interface ActionBuilderState<TCtx> {
  readonly kind: ActionKind;
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly runner: ContextRunner<TCtx>;
}

export interface UnaryActionBuilder<
  TCtx,
  TKind extends "query" | "mutation",
  TInputSchema extends StandardSchemaV1 | undefined = undefined,
  TOutputSchema extends StandardSchemaV1 | undefined = undefined,
> {
  readonly role: (
    role: ActionRole,
  ) => UnaryActionBuilder<TCtx, TKind, TInputSchema, TOutputSchema>;
  readonly displayName: (
    name: string,
  ) => UnaryActionBuilder<TCtx, TKind, TInputSchema, TOutputSchema>;
  readonly description: (
    desc: string,
  ) => UnaryActionBuilder<TCtx, TKind, TInputSchema, TOutputSchema>;
  readonly input: <TNewInput extends StandardSchemaV1>(
    schema: TNewInput,
  ) => UnaryActionBuilder<TCtx, TKind, TNewInput, TOutputSchema>;
  readonly output: <TNewOutput extends StandardSchemaV1>(
    schema: TNewOutput,
  ) => UnaryActionBuilder<TCtx, TKind, TInputSchema, TNewOutput>;
  readonly use: <TExtra extends Record<string, unknown>>(
    middleware: ActionMiddleware<TCtx, TExtra>,
  ) => UnaryActionBuilder<TCtx & TExtra, TKind, TInputSchema, TOutputSchema>;
  readonly handler: TOutputSchema extends StandardSchemaV1
    ? (
        fn: (args: {
          readonly ctx: TCtx;
          readonly input: InferSchemaHandlerInput<TInputSchema>;
        }) =>
          | Promise<InferSchemaHandlerOutput<TOutputSchema>>
          | InferSchemaHandlerOutput<TOutputSchema>,
      ) => ActionProcedure<
        TKind,
        InferSchemaCallInput<TInputSchema>,
        InferSchemaCallOutput<TOutputSchema, unknown>
      >
    : <TReturn>(
        fn: (args: {
          readonly ctx: TCtx;
          readonly input: InferSchemaHandlerInput<TInputSchema>;
        }) => Promise<TReturn> | TReturn,
      ) => ActionProcedure<
        TKind,
        InferSchemaCallInput<TInputSchema>,
        Awaited<TReturn>
      >;
}

export interface StreamActionBuilder<
  TCtx,
  TInputSchema extends StandardSchemaV1 | undefined = undefined,
  TOutputSchema extends StandardSchemaV1 | undefined = undefined,
> {
  readonly role: (
    role: ActionRole,
  ) => StreamActionBuilder<TCtx, TInputSchema, TOutputSchema>;
  readonly displayName: (
    name: string,
  ) => StreamActionBuilder<TCtx, TInputSchema, TOutputSchema>;
  readonly description: (
    desc: string,
  ) => StreamActionBuilder<TCtx, TInputSchema, TOutputSchema>;
  readonly input: <TNewInput extends StandardSchemaV1>(
    schema: TNewInput,
  ) => StreamActionBuilder<TCtx, TNewInput, TOutputSchema>;
  readonly output: <TNewOutput extends StandardSchemaV1>(
    schema: TNewOutput,
  ) => StreamActionBuilder<TCtx, TInputSchema, TNewOutput>;
  readonly use: <TExtra extends Record<string, unknown>>(
    middleware: ActionMiddleware<TCtx, TExtra>,
  ) => StreamActionBuilder<TCtx & TExtra, TInputSchema, TOutputSchema>;
  readonly handler: TOutputSchema extends StandardSchemaV1
    ? (
        fn: (args: {
          readonly ctx: TCtx;
          readonly input: InferSchemaHandlerInput<TInputSchema>;
        }) => AsyncIterable<
          StreamActionEvent<InferSchemaHandlerOutput<TOutputSchema>>
        >,
      ) => ActionProcedure<
        "stream",
        InferSchemaCallInput<TInputSchema>,
        InferSchemaCallOutput<TOutputSchema, unknown>
      >
    : <TEvent extends StreamActionEvent<unknown>>(
        fn: (args: {
          readonly ctx: TCtx;
          readonly input: InferSchemaHandlerInput<TInputSchema>;
        }) => AsyncIterable<TEvent>,
      ) => ActionProcedure<
        "stream",
        InferSchemaCallInput<TInputSchema>,
        TEvent extends { readonly data?: infer TData }
          ? Exclude<TData, undefined>
          : unknown
      >;
}

async function resolveSettingsForContext(
  target: ActionTargetRef,
  baseCtx: ActionHandlerContext,
): Promise<ActionHandlerContext> {
  if (target.kind !== "component") {
    return baseCtx;
  }

  const schemas: readonly SettingsSchema[] = [
    target.ref.settingsSchema,
    ...target.ref.provisionSettingsSchemas,
  ];
  let firstIssues: readonly StandardSchemaV1.Issue[] | undefined;

  for (const candidate of schemas) {
    if (!isStandardSchema(candidate)) {
      continue;
    }
    const validated = await validateWithStandardSchema(
      candidate,
      baseCtx.settings,
    );
    if (validated.issues === undefined) {
      if (
        typeof validated.value === "object" &&
        validated.value !== null &&
        !Array.isArray(validated.value)
      ) {
        return {
          ...baseCtx,
          settings: { ...validated.value },
        };
      }
      return baseCtx;
    }
    if (firstIssues === undefined) {
      firstIssues = validated.issues;
    }
  }

  if (firstIssues !== undefined) {
    throw new ActionValidationError("settings", firstIssues);
  }
  return baseCtx;
}

function createUnaryActionBuilder<
  TCtx,
  TKind extends "query" | "mutation",
  TInputSchema extends StandardSchemaV1 | undefined = undefined,
  TOutputSchema extends StandardSchemaV1 | undefined = undefined,
>(
  state: ActionBuilderState<TCtx> & { readonly kind: TKind },
): UnaryActionBuilder<TCtx, TKind, TInputSchema, TOutputSchema> {
  const buildHandler = (
    fn: (args: {
      readonly ctx: TCtx;
      readonly input: InferSchemaHandlerInput<TInputSchema>;
    }) => unknown,
  ): ActionProcedure<
    TKind,
    InferSchemaCallInput<TInputSchema>,
    InferSchemaCallOutput<TOutputSchema, unknown>
  > => {
    const execute = async (
      baseCtx: ActionHandlerContext,
      rawInput: unknown,
    ): Promise<unknown> => {
      let validatedInput: unknown;
      if (state.inputSchema !== undefined) {
        const result = await validateWithStandardSchema(
          state.inputSchema,
          rawInput,
        );
        if (result.issues !== undefined) {
          throw new ActionValidationError("input", result.issues);
        }
        validatedInput = result.value;
      }

      const resolvedCtx = await resolveSettingsForContext(
        state.target,
        baseCtx,
      );

      const rawOutput = await state.runner(resolvedCtx, async (ctx) =>
        invokeUnaryHandler(fn, ctx, validatedInput),
      );

      if (state.outputSchema !== undefined) {
        const outResult = await validateWithStandardSchema(
          state.outputSchema,
          rawOutput,
        );
        if (outResult.issues !== undefined) {
          throw new ActionValidationError("output", outResult.issues);
        }
        return outResult.value;
      }

      return rawOutput;
    };

    return makeUnaryProcedure<
      TKind,
      InferSchemaCallInput<TInputSchema>,
      InferSchemaCallOutput<TOutputSchema, unknown>
    >({
      kind: state.kind,
      role: state.role,
      mutating: state.mutating,
      displayName: state.displayName,
      description: state.description,
      inputSchema: state.inputSchema,
      outputSchema: state.outputSchema,
      target: state.target,
      execute,
    });
  };

  return {
    role(role) {
      return createUnaryActionBuilder({ ...state, role });
    },
    displayName(name) {
      return createUnaryActionBuilder({ ...state, displayName: name });
    },
    description(desc) {
      return createUnaryActionBuilder({ ...state, description: desc });
    },
    input<TNewInput extends StandardSchemaV1>(schema: TNewInput) {
      return createUnaryActionBuilder<TCtx, TKind, TNewInput, TOutputSchema>({
        ...state,
        inputSchema: schema,
      });
    },
    output<TNewOutput extends StandardSchemaV1>(schema: TNewOutput) {
      return createUnaryActionBuilder<TCtx, TKind, TInputSchema, TNewOutput>({
        ...state,
        outputSchema: schema,
      });
    },
    use<TExtra extends Record<string, unknown>>(
      middleware: ActionMiddleware<TCtx, TExtra>,
    ) {
      return createUnaryActionBuilder<
        TCtx & TExtra,
        TKind,
        TInputSchema,
        TOutputSchema
      >({
        ...state,
        runner: composeRunner(state.runner, middleware),
      });
    },
    handler: wrapUnaryHandlerBuilder(buildHandler),
  };
}

function invokeUnaryHandler<TCtx, TIn>(
  fn: (args: { readonly ctx: TCtx; readonly input: TIn }) => unknown,
  ctx: TCtx,
  input: unknown,
): unknown;
function invokeUnaryHandler(
  fn: (args: { readonly ctx: unknown; readonly input: unknown }) => unknown,
  ctx: unknown,
  input: unknown,
): unknown {
  return fn({ ctx, input });
}

function makeUnaryProcedure<
  TKind extends "query" | "mutation",
  TCallInput,
  TCallOutput,
>(spec: {
  readonly kind: TKind;
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly execute: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => Promise<unknown>;
}): ActionProcedure<TKind, TCallInput, TCallOutput>;
function makeUnaryProcedure(spec: {
  readonly kind: "query" | "mutation";
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly execute: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => Promise<unknown>;
}): unknown {
  return {
    [ACTION_PROCEDURE_BRAND]: true,
    kind: spec.kind,
    role: spec.role,
    mutating: spec.mutating,
    streaming: false,
    displayName: spec.displayName,
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    target: spec.target,
    execute: spec.execute,
  };
}

function wrapUnaryHandlerBuilder<T>(fn: (...args: never[]) => unknown): T;
function wrapUnaryHandlerBuilder(fn: unknown): unknown {
  return fn;
}

function createStreamActionBuilder<
  TCtx,
  TInputSchema extends StandardSchemaV1 | undefined = undefined,
  TOutputSchema extends StandardSchemaV1 | undefined = undefined,
>(
  state: ActionBuilderState<TCtx> & { readonly kind: "stream" },
): StreamActionBuilder<TCtx, TInputSchema, TOutputSchema> {
  const buildHandler = (
    fn: (args: {
      readonly ctx: TCtx;
      readonly input: InferSchemaHandlerInput<TInputSchema>;
    }) => AsyncIterable<StreamActionEvent<unknown>>,
  ): ActionProcedure<
    "stream",
    InferSchemaCallInput<TInputSchema>,
    InferSchemaCallOutput<TOutputSchema, unknown>
  > => {
    const executeStream = (
      baseCtx: ActionHandlerContext,
      rawInput: unknown,
    ): AsyncIterable<StreamActionEvent<unknown>> => {
      let streamAborted = false;
      let started = false;
      let runPromise: Promise<void> | undefined;
      const childController = new AbortController();
      const onParentAbort = (): void => {
        childController.abort(baseCtx.signal.reason);
      };

      const start = (): void => {
        if (started || streamAborted) {
          return;
        }
        started = true;
        if (baseCtx.signal.aborted) {
          childController.abort(baseCtx.signal.reason);
        } else {
          baseCtx.signal.addEventListener("abort", onParentAbort, {
            once: true,
          });
        }

        const childCtx: ActionHandlerContext = {
          ...baseCtx,
          signal: childController.signal,
        };

        runPromise = (async () => {
          try {
            let validatedInput: unknown;
            if (state.inputSchema !== undefined) {
              const result = await validateWithStandardSchema(
                state.inputSchema,
                rawInput,
              );
              if (result.issues !== undefined) {
                throw new ActionValidationError("input", result.issues);
              }
              validatedInput = result.value;
            }

            const resolvedCtx = await resolveSettingsForContext(
              state.target,
              childCtx,
            );

            await state.runner(resolvedCtx, async (ctx) => {
              const iterable = invokeStreamHandler(fn, ctx, validatedInput);
              for await (const chunk of iterable) {
                if (streamAborted || childController.signal.aborted) {
                  break;
                }
                let outChunk: StreamActionEvent<unknown> = chunk;
                if (
                  state.outputSchema !== undefined &&
                  chunk.data !== undefined
                ) {
                  const outResult = await validateWithStandardSchema(
                    state.outputSchema,
                    chunk.data,
                  );
                  if (outResult.issues !== undefined) {
                    throw new ActionValidationError("output", outResult.issues);
                  }
                  outChunk = {
                    event: chunk.event,
                    data: outResult.value,
                    binaryChunk: chunk.binaryChunk,
                  };
                }
                const accepted = await channel.push(outChunk);
                if (!accepted) {
                  break;
                }
              }
            });

            channel.close();
          } catch (err) {
            channel.fail(err);
          } finally {
            baseCtx.signal.removeEventListener("abort", onParentAbort);
          }
        })();
      };

      const channel = createAsyncChannel<StreamActionEvent<unknown>>(
        () => {
          streamAborted = true;
          childController.abort();
        },
        async () => {
          if (runPromise !== undefined) {
            await runPromise.catch(() => {});
          }
        },
        start,
      );

      return channel.iterable;
    };

    return makeStreamProcedure<
      InferSchemaCallInput<TInputSchema>,
      InferSchemaCallOutput<TOutputSchema, unknown>
    >({
      role: state.role,
      mutating: state.mutating,
      displayName: state.displayName,
      description: state.description,
      inputSchema: state.inputSchema,
      outputSchema: state.outputSchema,
      target: state.target,
      executeStream,
    });
  };

  return {
    role(role) {
      return createStreamActionBuilder({ ...state, role });
    },
    displayName(name) {
      return createStreamActionBuilder({ ...state, displayName: name });
    },
    description(desc) {
      return createStreamActionBuilder({ ...state, description: desc });
    },
    input<TNewInput extends StandardSchemaV1>(schema: TNewInput) {
      return createStreamActionBuilder<TCtx, TNewInput, TOutputSchema>({
        ...state,
        inputSchema: schema,
      });
    },
    output<TNewOutput extends StandardSchemaV1>(schema: TNewOutput) {
      return createStreamActionBuilder<TCtx, TInputSchema, TNewOutput>({
        ...state,
        outputSchema: schema,
      });
    },
    use<TExtra extends Record<string, unknown>>(
      middleware: ActionMiddleware<TCtx, TExtra>,
    ) {
      return createStreamActionBuilder<
        TCtx & TExtra,
        TInputSchema,
        TOutputSchema
      >({
        ...state,
        runner: composeRunner(state.runner, middleware),
      });
    },
    handler: wrapUnaryHandlerBuilder(buildHandler),
  };
}

function invokeStreamHandler<TCtx, TIn>(
  fn: (args: {
    readonly ctx: TCtx;
    readonly input: TIn;
  }) => AsyncIterable<StreamActionEvent<unknown>>,
  ctx: TCtx,
  input: unknown,
): AsyncIterable<StreamActionEvent<unknown>>;
function invokeStreamHandler(
  fn: (args: {
    readonly ctx: unknown;
    readonly input: unknown;
  }) => AsyncIterable<StreamActionEvent<unknown>>,
  ctx: unknown,
  input: unknown,
): AsyncIterable<StreamActionEvent<unknown>> {
  return fn({ ctx, input });
}

function makeStreamProcedure<TCallInput, TCallOutput>(spec: {
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly executeStream: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => AsyncIterable<StreamActionEvent<unknown>>;
}): ActionProcedure<"stream", TCallInput, TCallOutput>;
function makeStreamProcedure(spec: {
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly displayName?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly target: ActionTargetRef;
  readonly executeStream: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => AsyncIterable<StreamActionEvent<unknown>>;
}): unknown {
  return {
    [ACTION_PROCEDURE_BRAND]: true,
    kind: "stream",
    role: spec.role,
    mutating: spec.mutating,
    streaming: true,
    displayName: spec.displayName,
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    target: spec.target,
    executeStream: spec.executeStream,
  };
}

const EMPTY_SETTINGS_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
};

export interface DefineComponentArgs<
  TSettingsSchema extends SettingsSchema = JsonSchemaObject,
  TOutputsDef extends Record<string, OutputSpec> = Record<string, never>,
  TExtra extends Record<string, unknown> = Record<string, never>,
> {
  readonly displayName: string;
  readonly icon?: string;
  readonly description?: string;
  readonly workload?: WorkloadSpec;
  readonly provision?: readonly ProvisionSpec[];
  readonly settings?: TSettingsSchema;
  readonly outputs?: TOutputsDef;
  readonly use?: ActionMiddleware<
    BaseActionContext<
      InferSettingsOutput<TSettingsSchema>,
      InferOutputs<TOutputsDef>
    >,
    TExtra
  >;
}

const COMPONENT_HANDLE_BRAND: unique symbol = Symbol("moonrake.component");

export interface ComponentHandle<
  TSettings = Record<string, unknown>,
  TOutputs = Readonly<Record<string, string>>,
  TExtra extends Record<string, unknown> = Record<string, never>,
> {
  readonly [COMPONENT_HANDLE_BRAND]: true;
  readonly _componentRef: ComponentIdentity;
  readonly displayName: string;
  readonly icon?: string;
  readonly description?: string;
  readonly workload?: WorkloadSpec;
  readonly provisions: readonly ProvisionSpec[];
  readonly settings: SettingsSchema;
  readonly settingsJsonSchema: JsonSchemaObject;
  readonly outputs: readonly OutputDefinition[];
  readonly _types?: {
    readonly settings: TSettings;
    readonly outputs: TOutputs;
    readonly extra: TExtra;
  };
  readonly query: UnaryActionBuilder<
    BaseActionContext<TSettings, TOutputs> & TExtra,
    "query"
  >;
  readonly mutation: UnaryActionBuilder<
    BaseActionContext<TSettings, TOutputs> & TExtra,
    "mutation"
  >;
  readonly stream: StreamActionBuilder<
    BaseActionContext<TSettings, TOutputs> & TExtra
  >;
  readonly use: <TAdded extends Record<string, unknown>>(
    middleware: ActionMiddleware<
      BaseActionContext<TSettings, TOutputs> & TExtra,
      TAdded
    >,
  ) => ComponentHandle<TSettings, TOutputs, TExtra & TAdded>;
}

export interface AnyComponentHandle {
  readonly [COMPONENT_HANDLE_BRAND]: true;
  readonly _componentRef: ComponentIdentity;
  readonly displayName: string;
  readonly icon?: string;
  readonly description?: string;
  readonly workload?: WorkloadSpec;
  readonly provisions: readonly ProvisionSpec[];
  readonly settings: SettingsSchema;
  readonly settingsJsonSchema: JsonSchemaObject;
  readonly outputs: readonly OutputDefinition[];
}

function buildComponentHandle<
  TSettings,
  TOutputs,
  TExtra extends Record<string, unknown>,
>(spec: {
  readonly componentRef: ComponentIdentity;
  readonly displayName: string;
  readonly icon?: string;
  readonly description?: string;
  readonly workload?: WorkloadSpec;
  readonly provisions: readonly ProvisionSpec[];
  readonly settings: SettingsSchema;
  readonly settingsJsonSchema: JsonSchemaObject;
  readonly outputs: readonly OutputDefinition[];
  readonly runner: ContextRunner<
    BaseActionContext<TSettings, TOutputs> & TExtra
  >;
}): ComponentHandle<TSettings, TOutputs, TExtra> {
  const target: ActionTargetRef = {
    kind: "component",
    ref: spec.componentRef,
  };

  return {
    [COMPONENT_HANDLE_BRAND]: true,
    _componentRef: spec.componentRef,
    displayName: spec.displayName,
    icon: spec.icon,
    description: spec.description,
    ...(spec.workload !== undefined ? { workload: spec.workload } : {}),
    provisions: spec.provisions,
    settings: spec.settings,
    settingsJsonSchema: spec.settingsJsonSchema,
    outputs: spec.outputs,
    query: createUnaryActionBuilder({
      kind: "query",
      role: "viewer",
      mutating: false,
      target,
      runner: spec.runner,
    }),
    mutation: createUnaryActionBuilder({
      kind: "mutation",
      role: "editor",
      mutating: true,
      target,
      runner: spec.runner,
    }),
    stream: createStreamActionBuilder({
      kind: "stream",
      role: "viewer",
      mutating: false,
      target,
      runner: spec.runner,
    }),
    use<TAdded extends Record<string, unknown>>(
      middleware: ActionMiddleware<
        BaseActionContext<TSettings, TOutputs> & TExtra,
        TAdded
      >,
    ): ComponentHandle<TSettings, TOutputs, TExtra & TAdded> {
      return buildComponentHandle<TSettings, TOutputs, TExtra & TAdded>({
        ...spec,
        runner: composeRunner(spec.runner, middleware),
      });
    },
  };
}

export function defineComponent<
  TSettingsSchema extends SettingsSchema = JsonSchemaObject,
  TOutputsDef extends Record<string, OutputSpec> = Record<string, never>,
  TExtra extends Record<string, unknown> = Record<string, never>,
>(
  args: DefineComponentArgs<TSettingsSchema, TOutputsDef, TExtra>,
): ComponentHandle<
  InferSettingsOutput<TSettingsSchema>,
  InferOutputs<TOutputsDef>,
  TExtra
> {
  if (args.workload !== undefined && args.provision !== undefined) {
    throw new Error(
      `Component "${args.displayName}" cannot specify both "workload" and "provision"`,
    );
  }
  if (
    args.workload === undefined &&
    (args.provision === undefined || args.provision.length === 0)
  ) {
    throw new Error(
      `Component "${args.displayName}" requires either "workload" or a non-empty "provision" array`,
    );
  }

  const provisions: readonly ProvisionSpec[] =
    args.provision !== undefined ? [...args.provision] : [];
  const firstWorkload =
    args.workload ?? provisions.find((p) => isWorkloadProvision(p))?.workload;

  const settingsSchema: SettingsSchema = args.settings ?? EMPTY_SETTINGS_SCHEMA;
  const seenSchemas = new Set<SettingsSchema>([settingsSchema]);
  const provisionSettingsSchemas: SettingsSchema[] = [];
  for (const provision of provisions) {
    if (
      provision.settings !== undefined &&
      !seenSchemas.has(provision.settings)
    ) {
      seenSchemas.add(provision.settings);
      provisionSettingsSchemas.push(provision.settings);
    }
  }
  const compiledSettings = compileSettingsSchema(settingsSchema);
  const normalizedOutputs = normalizeOutputsRecord(args.outputs);

  const componentRef: ComponentIdentity = {
    [COMPONENT_REF_BRAND]: true,
    displayName: args.displayName,
    settingsSchema,
    provisionSettingsSchemas,
  };

  const baseRunner: ContextRunner<
    BaseActionContext<
      InferSettingsOutput<TSettingsSchema>,
      InferOutputs<TOutputsDef>
    >
  > = (baseCtx, invoke) =>
    invoke(
      narrowContext<
        BaseActionContext<
          InferSettingsOutput<TSettingsSchema>,
          InferOutputs<TOutputsDef>
        >
      >(baseCtx),
    );

  const runner: ContextRunner<
    BaseActionContext<
      InferSettingsOutput<TSettingsSchema>,
      InferOutputs<TOutputsDef>
    > &
      TExtra
  > =
    args.use !== undefined
      ? composeRunner(baseRunner, args.use)
      : narrowRunner<
          BaseActionContext<
            InferSettingsOutput<TSettingsSchema>,
            InferOutputs<TOutputsDef>
          > &
            TExtra
        >(baseRunner);

  return buildComponentHandle({
    componentRef,
    displayName: args.displayName,
    icon: args.icon,
    description: args.description,
    ...(firstWorkload !== undefined ? { workload: firstWorkload } : {}),
    provisions,
    settings: settingsSchema,
    settingsJsonSchema: compiledSettings,
    outputs: normalizedOutputs,
    runner,
  });
}

function narrowRunner<TTo, TFrom = unknown>(
  runner: ContextRunner<TFrom>,
): ContextRunner<TTo>;
function narrowRunner(runner: unknown): unknown {
  return runner;
}

export interface TargetHandle<
  TExtra extends Record<string, unknown> = Record<string, never>,
> {
  readonly targets: readonly string[];
  readonly query: UnaryActionBuilder<ActionHandlerContext & TExtra, "query">;
  readonly mutation: UnaryActionBuilder<
    ActionHandlerContext & TExtra,
    "mutation"
  >;
  readonly stream: StreamActionBuilder<ActionHandlerContext & TExtra>;
  readonly use: <TAdded extends Record<string, unknown>>(
    middleware: ActionMiddleware<ActionHandlerContext & TExtra, TAdded>,
  ) => TargetHandle<TExtra & TAdded>;
}

function buildTargetHandle<TExtra extends Record<string, unknown>>(
  targets: readonly string[],
  runner: ContextRunner<ActionHandlerContext & TExtra>,
): TargetHandle<TExtra> {
  const target: ActionTargetRef = { kind: "explicit", targets };
  return {
    targets,
    query: createUnaryActionBuilder({
      kind: "query",
      role: "viewer",
      mutating: false,
      target,
      runner,
    }),
    mutation: createUnaryActionBuilder({
      kind: "mutation",
      role: "editor",
      mutating: true,
      target,
      runner,
    }),
    stream: createStreamActionBuilder({
      kind: "stream",
      role: "viewer",
      mutating: false,
      target,
      runner,
    }),
    use<TAdded extends Record<string, unknown>>(
      middleware: ActionMiddleware<ActionHandlerContext & TExtra, TAdded>,
    ): TargetHandle<TExtra & TAdded> {
      return buildTargetHandle<TExtra & TAdded>(
        targets,
        composeRunner(runner, middleware),
      );
    },
  };
}

export function defineTarget(
  target: string | readonly string[],
): TargetHandle<Record<string, never>> {
  const targets = typeof target === "string" ? [target] : [...target];
  if (targets.length === 0) {
    throw new Error("defineTarget requires at least one component target");
  }
  const baseRunner: ContextRunner<ActionHandlerContext> = (baseCtx, invoke) =>
    invoke(baseCtx);
  return buildTargetHandle<Record<string, never>>(
    targets,
    narrowRunner<ActionHandlerContext & Record<string, never>>(baseRunner),
  );
}

export type ActionTree = {
  readonly [key: string]: AnyActionProcedure | ActionTree;
};

export type ComponentsRecord = Readonly<Record<string, AnyComponentHandle>>;

export interface PluginBackendConfig {
  readonly image?: string;
  readonly port?: number;
  readonly healthPath?: string;
}

export interface ResolvedComponent {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly workload?: WorkloadSpec;
  readonly provisions: readonly ProvisionSpec[];
  readonly settings: SettingsSchema;
  readonly settingsJsonSchema: JsonSchemaObject;
  readonly outputs: readonly OutputDefinition[];
}

export interface ResolvedAction {
  readonly id: string;
  readonly path: readonly string[];
  readonly kind: ActionKind;
  readonly displayName: string;
  readonly description?: string;
  readonly componentTypes: readonly string[];
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly streaming: boolean;
  readonly inputSchema?: StandardSchemaV1;
  readonly outputSchema?: StandardSchemaV1;
  readonly execute?: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => Promise<unknown>;
  readonly executeStream?: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => AsyncIterable<StreamActionEvent<unknown>>;
}

export interface DefinePluginArgs<
  TComponents extends ComponentsRecord = Record<string, never>,
  TActions extends ActionTree = Record<string, never>,
> {
  readonly name: string;
  readonly displayName?: string;
  readonly version: string;
  readonly description?: string;
  readonly icon?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly components?: TComponents;
  readonly actions?: TActions;
  readonly panels?: readonly AnyDefinedPanel[];
  readonly capabilities?: readonly PluginCapability[];
  readonly backend?: PluginBackendConfig;
}

export interface PluginDefinition<
  TComponents extends ComponentsRecord = ComponentsRecord,
  TActions extends ActionTree = ActionTree,
> {
  readonly name: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly icon?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly components: TComponents;
  readonly actions: TActions;
  readonly panels: readonly AnyDefinedPanel[];
  readonly resolvedComponents: readonly ResolvedComponent[];
  readonly resolvedActions: readonly ResolvedAction[];
  readonly capabilities: readonly PluginCapability[];
  readonly backend?: PluginBackendConfig;
}

export type AnyPluginDefinition = PluginDefinition<
  ComponentsRecord,
  ActionTree
>;

function flattenActions(
  tree: ActionTree,
  componentIdByRef: ReadonlyMap<ComponentIdentity, string>,
  prefix: readonly string[],
  seenIds: Set<string>,
  out: ResolvedAction[],
): void {
  for (const [key, entry] of Object.entries(tree)) {
    const nextPath = [...prefix, key];
    if (isActionProcedure(entry)) {
      const id = toActionId(nextPath);
      assertDns1035(id, `action id (from "${nextPath.join(".")}")`);
      if (seenIds.has(id)) {
        throw new Error(
          `Duplicate flattened action id "${id}" (from "${nextPath.join(".")}")`,
        );
      }
      seenIds.add(id);

      let componentTypes: readonly string[];
      if (entry.target.kind === "component") {
        const componentId = componentIdByRef.get(entry.target.ref);
        if (componentId === undefined) {
          throw new Error(
            `Action "${nextPath.join(".")}" belongs to component "${entry.target.ref.displayName}", which is not registered in plugin.components`,
          );
        }
        componentTypes = [componentId];
      } else {
        componentTypes = [...entry.target.targets];
      }

      out.push({
        id,
        path: nextPath,
        kind: entry.kind,
        displayName: entry.displayName ?? humanizeActionPath(nextPath),
        description: entry.description,
        componentTypes,
        role: entry.role,
        mutating: entry.mutating,
        streaming: entry.streaming,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
        execute: entry.execute,
        executeStream: entry.executeStream,
      });
    } else if (typeof entry === "object" && entry !== null) {
      flattenActions(entry, componentIdByRef, nextPath, seenIds, out);
    }
  }
}

export function definePlugin<
  TComponents extends ComponentsRecord = Record<string, never>,
  TActions extends ActionTree = Record<string, never>,
>(
  args: DefinePluginArgs<TComponents, TActions>,
): PluginDefinition<TComponents, TActions> {
  const emptyComponents = createEmptyRecord<TComponents>();
  const emptyActions = createEmptyRecord<TActions>();

  const components = args.components ?? emptyComponents;
  const actions = args.actions ?? emptyActions;

  const componentIdByRef = new Map<ComponentIdentity, string>();
  const resolvedComponents: ResolvedComponent[] = [];

  for (const [id, handle] of Object.entries(components)) {
    assertDns1035(id, "componentType id");
    if (componentIdByRef.has(handle._componentRef)) {
      throw new Error(
        `Component "${handle.displayName}" is registered under multiple keys in plugin.components`,
      );
    }
    componentIdByRef.set(handle._componentRef, id);
    resolvedComponents.push({
      id,
      displayName: handle.displayName,
      description: handle.description,
      icon: handle.icon,
      ...(handle.workload !== undefined ? { workload: handle.workload } : {}),
      provisions: handle.provisions,
      settings: handle.settings,
      settingsJsonSchema: handle.settingsJsonSchema,
      outputs: handle.outputs,
    });
  }

  const seenActionIds = new Set<string>();
  const resolvedActions: ResolvedAction[] = [];
  flattenActions(actions, componentIdByRef, [], seenActionIds, resolvedActions);

  return {
    name: args.name,
    displayName: args.displayName ?? humanizeIdentifier(args.name),
    version: args.version,
    description: args.description,
    icon: args.icon,
    homepage: args.homepage,
    repository: args.repository,
    components,
    actions,
    panels: [...(args.panels ?? [])],
    resolvedComponents,
    resolvedActions,
    capabilities: [...(args.capabilities ?? [])],
    backend: args.backend,
  };
}

function createEmptyRecord<T>(): T;
function createEmptyRecord(): Record<string, never> {
  return {};
}
