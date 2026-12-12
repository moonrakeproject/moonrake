import type { ComponentType } from "react";
import {
  type ActionTree,
  type AnyActionProcedure,
  type AnyPluginDefinition,
  toActionId,
} from "./define.js";

export type ComponentTargetKey<TPlugin extends AnyPluginDefinition> =
  Extract<keyof TPlugin["components"], string> extends never
    ? string
    : Extract<keyof TPlugin["components"], string>;

export type PanelTarget<TPlugin extends AnyPluginDefinition> =
  | ComponentTargetKey<TPlugin>
  | "*"
  | `${string}/${string}`
  | readonly (ComponentTargetKey<TPlugin> | "*" | `${string}/${string}`)[];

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

export type PluginSettingsUnion<TPlugin extends AnyPluginDefinition> = [
  Extract<keyof TPlugin["components"], string>,
] extends [never]
  ? Readonly<Record<string, unknown>>
  : {
      [K in Extract<
        keyof TPlugin["components"],
        string
      >]: ExtractComponentSettings<TPlugin["components"][K]>;
    }[Extract<keyof TPlugin["components"], string>];

export type PluginOutputsUnion<TPlugin extends AnyPluginDefinition> = [
  Extract<keyof TPlugin["components"], string>,
] extends [never]
  ? Readonly<Record<string, string>>
  : {
      [K in Extract<
        keyof TPlugin["components"],
        string
      >]: ExtractComponentOutputs<TPlugin["components"][K]>;
    }[Extract<keyof TPlugin["components"], string>];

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
  TPlugin extends AnyPluginDefinition = AnyPluginDefinition,
> {
  readonly can: CanProxy<TPlugin["actions"]>;
  readonly settings: PluginSettingsUnion<TPlugin>;
  readonly component: PanelComponentSummary;
}

export interface DefinePanelEntryArgs<
  TPlugin extends AnyPluginDefinition = AnyPluginDefinition,
> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly target?: PanelTarget<TPlugin>;
  readonly visible?: (ctx: PanelVisibleContext<TPlugin>) => boolean;
  readonly component: () => Promise<{ readonly default: ComponentType }>;
}

export interface DefinedPanel<
  TPlugin extends AnyPluginDefinition = AnyPluginDefinition,
> {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
  readonly visible?: (ctx: PanelVisibleContext<TPlugin>) => boolean;
  readonly component: () => Promise<{ readonly default: ComponentType }>;
}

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

export function definePanels<TPlugin extends AnyPluginDefinition>(
  panels: readonly DefinePanelEntryArgs<TPlugin>[],
): readonly DefinedPanel<TPlugin>[] {
  return panels.map((entry) => ({
    id: entry.id,
    title: entry.title,
    ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
    componentTypes: normalizePanelTarget(entry.target),
    ...(entry.visible !== undefined ? { visible: entry.visible } : {}),
    component: entry.component,
  }));
}
