import type { ComponentType } from "react";
import {
  type ActionTree,
  type AnyActionProcedure,
  type AnyPluginDefinition,
  type ComponentsRecord,
  toActionId,
} from "./define.js";

export interface PanelsPluginShape<
  TComponents extends ComponentsRecord = ComponentsRecord,
  TActions extends ActionTree = ActionTree,
> {
  readonly components: TComponents;
  readonly actions: TActions;
}

type ResolvePanelsShape<TFirst, TSecond> = TFirst extends PanelsPluginShape
  ? TFirst
  : TFirst extends ComponentsRecord
    ? PanelsPluginShape<
        TFirst,
        TSecond extends ActionTree ? TSecond : ActionTree
      >
    : PanelsPluginShape;

export type ComponentTargetKey<TShape extends PanelsPluginShape> =
  Extract<keyof TShape["components"], string> extends never
    ? string
    : Extract<keyof TShape["components"], string>;

export type PanelTarget<TShape extends PanelsPluginShape> =
  | ComponentTargetKey<TShape>
  | "*"
  | `${string}/${string}`
  | readonly (ComponentTargetKey<TShape> | "*" | `${string}/${string}`)[];

type ExtractComponentSettings<T> = T extends {
  readonly _types?: { readonly settings: infer TSettings };
}
  ? Readonly<TSettings>
  : Readonly<Record<string, unknown>>;

type ExtractComponentOutputs<T> = T extends {
  readonly _types?: { readonly outputs: infer TOutputs };
}
  ? Readonly<TOutputs>
  : Readonly<Record<string, string>>;

export type PluginComponentSettings<
  TShape extends PanelsPluginShape,
  TKey extends ComponentTargetKey<TShape>,
> = TKey extends keyof TShape["components"]
  ? ExtractComponentSettings<TShape["components"][TKey]>
  : Readonly<Record<string, unknown>>;

export type PluginComponentOutputs<
  TShape extends PanelsPluginShape,
  TKey extends ComponentTargetKey<TShape>,
> = TKey extends keyof TShape["components"]
  ? ExtractComponentOutputs<TShape["components"][TKey]>
  : Readonly<Record<string, string>>;

export type PluginSettingsUnion<TShape extends PanelsPluginShape> = [
  Extract<keyof TShape["components"], string>,
] extends [never]
  ? Readonly<Record<string, unknown>>
  : {
      [K in Extract<
        keyof TShape["components"],
        string
      >]: ExtractComponentSettings<TShape["components"][K]>;
    }[Extract<keyof TShape["components"], string>];

export type PluginOutputsUnion<TShape extends PanelsPluginShape> = [
  Extract<keyof TShape["components"], string>,
] extends [never]
  ? Readonly<Record<string, string>>
  : {
      [K in Extract<
        keyof TShape["components"],
        string
      >]: ExtractComponentOutputs<TShape["components"][K]>;
    }[Extract<keyof TShape["components"], string>];

export type CanProxy<TActions> = {
  readonly [K in keyof TActions]: TActions[K] extends AnyActionProcedure
    ? () => boolean
    : TActions[K] extends ActionTree
      ? CanProxy<TActions[K]>
      : never;
};

export interface PanelComponentSummary {
  readonly name: string;
  readonly type: string;
  readonly project: string;
  readonly environment: string;
}

export interface PanelVisibleContext<
  TShape extends PanelsPluginShape = AnyPluginDefinition,
> {
  readonly can: CanProxy<TShape["actions"]>;
  readonly settings: PluginSettingsUnion<TShape>;
  readonly component: PanelComponentSummary;
}

export interface DefinePanelEntryArgs<
  TShape extends PanelsPluginShape = AnyPluginDefinition,
> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly target?: PanelTarget<TShape>;
  visible?(ctx: PanelVisibleContext<TShape>): boolean;
  readonly component: () => Promise<{ readonly default: ComponentType }>;
}

export interface DefinedPanel<
  TShape extends PanelsPluginShape = AnyPluginDefinition,
> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
  visible?(ctx: PanelVisibleContext<TShape>): boolean;
  readonly component: () => Promise<{ readonly default: ComponentType }>;
}

export type AnyDefinedPanel = DefinedPanel<PanelsPluginShape>;

const IGNORED_CAN_PROPS: ReadonlySet<string> = new Set([
  "then",
  "catch",
  "finally",
  "toJSON",
]);

function buildCanNode(
  allowedActions: ReadonlySet<string>,
  path: readonly string[],
): unknown {
  const fn = (): boolean => {
    if (path.length === 0) {
      return false;
    }
    return allowedActions.has(toActionId(path));
  };

  return new Proxy(fn, {
    get(_target, prop) {
      if (typeof prop === "symbol" || IGNORED_CAN_PROPS.has(prop)) {
        return undefined;
      }
      return buildCanNode(allowedActions, [...path, prop]);
    },
    apply() {
      return fn();
    },
  });
}

export function createCanProxy<TActions extends ActionTree = ActionTree>(
  allowedActions: ReadonlySet<string>,
): CanProxy<TActions>;
export function createCanProxy(allowedActions: ReadonlySet<string>): unknown {
  return buildCanNode(allowedActions, []);
}

function normalizePanelTarget(
  target: string | readonly string[] | undefined,
): readonly string[] {
  if (target === undefined) {
    return ["*"];
  }
  if (typeof target === "string") {
    return [target];
  }
  return [...target];
}

export function definePanels<
  TFirst extends PanelsPluginShape | ComponentsRecord = AnyPluginDefinition,
  TSecond extends ActionTree = ActionTree,
>(
  panels: readonly DefinePanelEntryArgs<ResolvePanelsShape<TFirst, TSecond>>[],
): readonly DefinedPanel<ResolvePanelsShape<TFirst, TSecond>>[] {
  return panels.map((entry) => ({
    id: entry.id,
    title: entry.title,
    ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
    componentTypes: normalizePanelTarget(entry.target),
    ...(entry.visible !== undefined ? { visible: entry.visible } : {}),
    component: entry.component,
  }));
}
