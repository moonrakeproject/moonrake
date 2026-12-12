import { z } from "zod";
import {
  type AnySettingsDefinition,
  defineSettings,
  type SettingsDefinition,
} from "./settings.js";

export type ActionRole = "viewer" | "deployer" | "editor" | "admin";

export type ActionValidationPhase = "input" | "output";

export class ActionValidationError extends Error {
  readonly phase: ActionValidationPhase;
  readonly issues: readonly z.core.$ZodIssue[];

  constructor(phase: ActionValidationPhase, error: z.ZodError) {
    super(`Invalid action ${phase}: ${z.prettifyError(error)}`);
    this.name = "ActionValidationError";
    this.phase = phase;
    this.issues = error.issues;
  }
}

export type OutputSource =
  | string
  | {
      readonly kind: "secret" | "configMap" | "service" | "status" | "value";
      readonly name?: string;
      readonly key?: string;
      readonly path?: string;
    };

export interface DefineOutputArgs {
  readonly name: string;
  readonly description?: string;
  readonly sensitive?: boolean;
  readonly source: OutputSource;
}

export interface OutputDefinition {
  readonly name: string;
  readonly description?: string;
  readonly sensitive: boolean;
  readonly source: OutputSource;
}

export function defineOutput(args: DefineOutputArgs): OutputDefinition {
  return {
    name: args.name,
    description: args.description,
    sensitive: args.sensitive ?? false,
    source: args.source,
  };
}

export interface DefineComponentTypeArgs<
  TSettingsShape extends z.ZodRawShape = z.ZodRawShape,
> {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly schemaVersion?: number;
  readonly settings?: SettingsDefinition<TSettingsShape>;
  readonly chart: string;
  readonly outputs?: readonly (OutputDefinition | DefineOutputArgs)[];
}

export interface AnyComponentTypeDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly schemaVersion: number;
  readonly settings: AnySettingsDefinition;
  readonly chart: string;
  readonly outputs: readonly OutputDefinition[];
}

export interface ComponentTypeDefinition<
  TSettingsShape extends z.ZodRawShape = z.ZodRawShape,
> extends AnyComponentTypeDefinition {
  readonly settings: SettingsDefinition<TSettingsShape>;
}

const emptySettings = defineSettings(z.object({}));

export function defineComponentType<TSettingsShape extends z.ZodRawShape>(
  args: DefineComponentTypeArgs<TSettingsShape> & {
    readonly settings: SettingsDefinition<TSettingsShape>;
  },
): ComponentTypeDefinition<TSettingsShape>;
export function defineComponentType(
  args: Omit<DefineComponentTypeArgs<z.ZodRawShape>, "settings"> & {
    readonly settings?: undefined;
  },
): ComponentTypeDefinition<Record<string, never>>;
export function defineComponentType(
  args: DefineComponentTypeArgs,
): AnyComponentTypeDefinition {
  return {
    id: args.id,
    displayName: args.displayName,
    description: args.description,
    icon: args.icon,
    schemaVersion: args.schemaVersion ?? 1,
    settings: args.settings ?? emptySettings,
    chart: args.chart,
    outputs: (args.outputs ?? []).map((output) => defineOutput(output)),
  };
}

export interface ActionActorInfo {
  readonly user: string;
  readonly groups: readonly string[];
}

export interface ActionHandlerContext {
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly component: string;
  readonly componentType: string;
  readonly actor: ActionActorInfo;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly variables: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface StreamActionEvent<TData = unknown> {
  readonly event: string;
  readonly data?: TData;
  readonly binaryChunk?: Uint8Array;
}

export type UnaryActionHandler<TInput, TOutput> = (
  ctx: ActionHandlerContext,
  input: TInput,
) => Promise<TOutput> | TOutput;

export type StreamingActionHandler<TInput, TData = unknown> = (
  ctx: ActionHandlerContext,
  input: TInput,
) => AsyncIterable<StreamActionEvent<TData>>;

interface BaseDefineActionArgs<
  TInputSchema extends z.ZodType,
  TOutputSchema extends z.ZodType | undefined,
> {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly componentTypes: readonly string[];
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly input: TInputSchema;
  readonly output?: TOutputSchema;
}

export interface DefineUnaryActionArgs<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> extends BaseDefineActionArgs<TInputSchema, TOutputSchema> {
  readonly streaming?: false;
  readonly handler: UnaryActionHandler<
    z.output<TInputSchema>,
    TOutputSchema extends z.ZodType ? z.input<TOutputSchema> : unknown
  >;
}

export interface DefineStreamingActionArgs<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> extends BaseDefineActionArgs<TInputSchema, TOutputSchema> {
  readonly streaming: true;
  readonly handler: StreamingActionHandler<
    z.output<TInputSchema>,
    TOutputSchema extends z.ZodType ? z.input<TOutputSchema> : unknown
  >;
}

export type DefineActionArgs<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> =
  | DefineUnaryActionArgs<TInputSchema, TOutputSchema>
  | DefineStreamingActionArgs<TInputSchema, TOutputSchema>;

export interface BaseActionDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly componentTypes: readonly string[];
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly input: z.core.$ZodType;
  readonly output?: z.core.$ZodType;
}

export interface AnyUnaryActionDefinition extends BaseActionDefinition {
  readonly streaming: false;
  readonly execute: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => Promise<unknown>;
}

export interface AnyStreamingActionDefinition extends BaseActionDefinition {
  readonly streaming: true;
  readonly executeStream: (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ) => AsyncIterable<StreamActionEvent<unknown>>;
}

export type AnyActionDefinition =
  | AnyUnaryActionDefinition
  | AnyStreamingActionDefinition;

export interface UnaryActionDefinition<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> extends AnyUnaryActionDefinition {
  readonly input: TInputSchema;
  readonly output?: TOutputSchema;
  readonly handler: UnaryActionHandler<
    z.output<TInputSchema>,
    TOutputSchema extends z.ZodType ? z.input<TOutputSchema> : unknown
  >;
}

export interface StreamingActionDefinition<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> extends AnyStreamingActionDefinition {
  readonly input: TInputSchema;
  readonly output?: TOutputSchema;
  readonly handler: StreamingActionHandler<
    z.output<TInputSchema>,
    TOutputSchema extends z.ZodType ? z.input<TOutputSchema> : unknown
  >;
}

export type ActionDefinition<
  TInputSchema extends z.ZodType = z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
> =
  | UnaryActionDefinition<TInputSchema, TOutputSchema>
  | StreamingActionDefinition<TInputSchema, TOutputSchema>;

export function defineAction<
  TInputSchema extends z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
>(
  args: DefineUnaryActionArgs<TInputSchema, TOutputSchema>,
): UnaryActionDefinition<TInputSchema, TOutputSchema>;
export function defineAction<
  TInputSchema extends z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
>(
  args: DefineStreamingActionArgs<TInputSchema, TOutputSchema>,
): StreamingActionDefinition<TInputSchema, TOutputSchema>;
export function defineAction<
  TInputSchema extends z.ZodType,
  TOutputSchema extends z.ZodType | undefined = undefined,
>(
  args: DefineActionArgs<TInputSchema, TOutputSchema>,
): ActionDefinition<TInputSchema, TOutputSchema> {
  if (args.streaming === true) {
    const streaming: true = true;
    const executeStream = async function* (
      ctx: ActionHandlerContext,
      rawInput: unknown,
    ): AsyncIterable<StreamActionEvent<unknown>> {
      const parsedInput = args.input.safeParse(rawInput);
      if (!parsedInput.success) {
        throw new ActionValidationError("input", parsedInput.error);
      }

      for await (const chunk of args.handler(ctx, parsedInput.data)) {
        if (args.output !== undefined && chunk.data !== undefined) {
          const parsedOutput = args.output.safeParse(chunk.data);
          if (!parsedOutput.success) {
            throw new ActionValidationError("output", parsedOutput.error);
          }
          yield {
            event: chunk.event,
            data: parsedOutput.data,
            binaryChunk: chunk.binaryChunk,
          };
        } else {
          yield chunk;
        }
      }
    };

    return {
      id: args.id,
      displayName: args.displayName,
      description: args.description,
      componentTypes: [...args.componentTypes],
      role: args.role,
      mutating: args.mutating,
      streaming,
      input: args.input,
      output: args.output,
      handler: args.handler,
      executeStream,
    };
  }

  const streaming: false = false;
  const execute = async (
    ctx: ActionHandlerContext,
    rawInput: unknown,
  ): Promise<unknown> => {
    const parsedInput = args.input.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new ActionValidationError("input", parsedInput.error);
    }

    const rawResult = await args.handler(ctx, parsedInput.data);
    if (args.output !== undefined) {
      const parsedOutput = args.output.safeParse(rawResult);
      if (!parsedOutput.success) {
        throw new ActionValidationError("output", parsedOutput.error);
      }
      return parsedOutput.data;
    }
    return rawResult;
  };

  return {
    id: args.id,
    displayName: args.displayName,
    description: args.description,
    componentTypes: [...args.componentTypes],
    role: args.role,
    mutating: args.mutating,
    streaming,
    input: args.input,
    output: args.output,
    handler: args.handler,
    execute,
  };
}

export interface DefinePanelArgs {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
  readonly entrypoint: string;
  readonly requiredAction?: string;
}

export interface PanelDefinition {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
  readonly entrypoint: string;
  readonly requiredAction?: string;
}

export function definePanel(args: DefinePanelArgs): PanelDefinition {
  return {
    id: args.id,
    title: args.title,
    icon: args.icon,
    componentTypes: [...args.componentTypes],
    entrypoint: args.entrypoint,
    requiredAction: args.requiredAction,
  };
}

export interface PluginPolicyRule {
  readonly apiGroups: readonly string[];
  readonly resources: readonly string[];
  readonly verbs: readonly string[];
  readonly resourceNames?: readonly string[];
}

export interface PluginBackendConfig {
  readonly chart: string;
  readonly port: number;
}

export interface SettingsMigration {
  readonly from: number;
  readonly to: number;
  readonly up: (
    settings: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export type SettingsMigrationsByComponentType = Readonly<
  Record<string, readonly SettingsMigration[]>
>;

export function defineMigration(args: SettingsMigration): SettingsMigration {
  return {
    from: args.from,
    to: args.to,
    up: args.up,
  };
}

export interface DefinePluginArgs {
  readonly name: string;
  readonly displayName: string;
  readonly description?: string;
  readonly version: string;
  readonly icon?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly componentTypes?: readonly AnyComponentTypeDefinition[];
  readonly panels?: readonly PanelDefinition[];
  readonly actions?: readonly AnyActionDefinition[];
  readonly migrations?: SettingsMigrationsByComponentType;
  readonly permissions?: readonly PluginPolicyRule[];
  readonly backend?: PluginBackendConfig;
}

export interface PluginDefinition {
  readonly name: string;
  readonly displayName: string;
  readonly description?: string;
  readonly version: string;
  readonly icon?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly componentTypes: readonly AnyComponentTypeDefinition[];
  readonly panels: readonly PanelDefinition[];
  readonly actions: readonly AnyActionDefinition[];
  readonly migrations: SettingsMigrationsByComponentType;
  readonly permissions: readonly PluginPolicyRule[];
  readonly backend?: PluginBackendConfig;
}

export function definePlugin(args: DefinePluginArgs): PluginDefinition {
  const migrations: Record<string, readonly SettingsMigration[]> = {};
  if (args.migrations !== undefined) {
    for (const [componentType, steps] of Object.entries(args.migrations)) {
      migrations[componentType] = [...steps];
    }
  }
  return {
    name: args.name,
    displayName: args.displayName,
    description: args.description,
    version: args.version,
    icon: args.icon,
    homepage: args.homepage,
    repository: args.repository,
    componentTypes: [...(args.componentTypes ?? [])],
    panels: [...(args.panels ?? [])],
    actions: [...(args.actions ?? [])],
    migrations,
    permissions: [...(args.permissions ?? [])],
    backend: args.backend,
  };
}
