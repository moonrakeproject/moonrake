import { createContext, Fragment, useContext } from "react";
import type * as React from "react";
import type {
  ChangesetSlotArgs,
  MoonrakeExtension,
  ProjectSettingsSlotArgs,
} from "./types";

const EMPTY_EXTENSIONS: readonly MoonrakeExtension[] = [];

const ExtensionContext =
  createContext<readonly MoonrakeExtension[]>(EMPTY_EXTENSIONS);

export interface ExtensionProviderArgs {
  readonly extensions?: readonly MoonrakeExtension[];
  readonly children: React.ReactNode;
}

export function ExtensionProvider({
  extensions = EMPTY_EXTENSIONS,
  children,
}: ExtensionProviderArgs) {
  let content: React.ReactNode = children;
  for (let i = extensions.length - 1; i >= 0; i--) {
    const ext = extensions[i];
    const providers = ext?.providers;
    if (!providers) continue;
    for (let j = providers.length - 1; j >= 0; j--) {
      const Provider = providers[j];
      if (Provider) {
        content = <Provider>{content}</Provider>;
      }
    }
  }
  return (
    <ExtensionContext.Provider value={extensions}>
      {content}
    </ExtensionContext.Provider>
  );
}

export function useExtensions(): readonly MoonrakeExtension[] {
  return useContext(ExtensionContext);
}

export function ChangesetBarActionsSlot(args: ChangesetSlotArgs) {
  const list = useExtensions();
  const nodes: React.ReactNode[] = [];
  for (const ext of list) {
    const Component = ext.slots?.changesetBarActions;
    if (Component) {
      nodes.push(
        <Fragment key={ext.id}>
          <Component {...args} />
        </Fragment>,
      );
    }
  }
  return nodes.length > 0 ? <>{nodes}</> : null;
}

export function ChangesetReviewBannerSlot(args: ChangesetSlotArgs) {
  const list = useExtensions();
  const nodes: React.ReactNode[] = [];
  for (const ext of list) {
    const Component = ext.slots?.changesetReviewBanner;
    if (Component) {
      nodes.push(
        <Fragment key={ext.id}>
          <Component {...args} />
        </Fragment>,
      );
    }
  }
  return nodes.length > 0 ? <>{nodes}</> : null;
}

export function ProjectSettingsSlot(args: ProjectSettingsSlotArgs) {
  const list = useExtensions();
  const nodes: React.ReactNode[] = [];
  for (const ext of list) {
    const Component = ext.slots?.projectSettings;
    if (Component) {
      nodes.push(
        <Fragment key={ext.id}>
          <Component {...args} />
        </Fragment>,
      );
    }
  }
  return nodes.length > 0 ? <>{nodes}</> : null;
}
