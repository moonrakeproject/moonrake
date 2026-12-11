import * as MoonrakePlugin from "@moonrake/plugin";
import * as MoonrakePluginReact from "@moonrake/plugin/react";
import * as MoonrakeUI from "@moonrake/ui";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactJsxRuntime from "react/jsx-runtime";

export type HostModuleSpecifier =
  | "react"
  | "react-dom"
  | "react/jsx-runtime"
  | "@moonrake/ui"
  | "@moonrake/plugin"
  | "@moonrake/plugin/react";

export interface HostModuleRegistry {
  readonly react: typeof React;
  readonly "react-dom": typeof ReactDOM;
  readonly "react/jsx-runtime": typeof ReactJsxRuntime;
  readonly "@moonrake/ui": typeof MoonrakeUI;
  readonly "@moonrake/plugin": typeof MoonrakePlugin;
  readonly "@moonrake/plugin/react": typeof MoonrakePluginReact;
}

declare global {
  var __MOONRAKE_HOST_MODULES__: HostModuleRegistry | undefined;
}

/**
 * Same-origin static ES shim URLs emitted by Vite (`apps/web/vite.config.ts`)
 * and served under `'self'` to stay 100% compliant with strict
 * `default-src 'self'` Content-Security-Policy (no inline importmap, no blob:).
 */
export const HOST_SHIM_PATHS: Readonly<Record<HostModuleSpecifier, string>> = {
  react: "/plugin-shims/react.js",
  "react-dom": "/plugin-shims/react-dom.js",
  "react/jsx-runtime": "/plugin-shims/react-jsx-runtime.js",
  "@moonrake/ui": "/plugin-shims/moonrake-ui.js",
  "@moonrake/plugin": "/plugin-shims/moonrake-plugin.js",
  "@moonrake/plugin/react": "/plugin-shims/moonrake-plugin-react.js",
};

export const HOST_IMPORT_MAP: Readonly<{
  imports: Readonly<Record<HostModuleSpecifier, string>>;
}> = {
  imports: HOST_SHIM_PATHS,
};

function createRegistry(): HostModuleRegistry {
  return Object.freeze({
    react: React,
    "react-dom": ReactDOM,
    "react/jsx-runtime": ReactJsxRuntime,
    "@moonrake/ui": MoonrakeUI,
    "@moonrake/plugin": MoonrakePlugin,
    "@moonrake/plugin/react": MoonrakePluginReact,
  });
}

function register(): HostModuleRegistry {
  if (!globalThis.__MOONRAKE_HOST_MODULES__) {
    globalThis.__MOONRAKE_HOST_MODULES__ = createRegistry();
  }
  return globalThis.__MOONRAKE_HOST_MODULES__;
}

function get<K extends HostModuleSpecifier>(
  specifier: K,
): HostModuleRegistry[K] {
  const registry = register();
  return registry[specifier];
}

function isRegistered(): boolean {
  return globalThis.__MOONRAKE_HOST_MODULES__ !== undefined;
}

export const hostRuntime = {
  register,
  get,
  isRegistered,
  importMap: HOST_IMPORT_MAP,
  shimPaths: HOST_SHIM_PATHS,
};
