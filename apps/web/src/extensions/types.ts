import type * as React from "react";
import type * as api from "@/lib/api";

export type SidebarSection = "manage" | "project";

export interface ExtensionNavItem {
  readonly id: string;
  readonly section: SidebarSection;
  readonly title: string;
  readonly url: string;
  readonly icon: React.ReactNode;
  readonly isActive?: (pathname: string) => boolean;
}

export interface SidebarItemsArgs {
  readonly pathname: string;
  readonly project?: string;
  readonly env?: string;
  readonly canGlobal: (capability: api.GlobalCapability) => boolean;
  readonly features: Readonly<Record<string, boolean>>;
}

export type ExtensionRouteContainer = "default" | "wide" | "none";

export interface ExtensionRoute {
  readonly path: string;
  readonly element: React.ReactNode;
  readonly container?: ExtensionRouteContainer;
}

export interface ChangesetSlotArgs {
  readonly project: string;
  readonly env: string;
  readonly changeset?: api.Changeset;
}

export interface ProjectSettingsSlotArgs {
  readonly project: string;
}

export interface ExtensionSlots {
  readonly changesetBarActions?: React.ComponentType<ChangesetSlotArgs>;
  readonly changesetReviewBanner?: React.ComponentType<ChangesetSlotArgs>;
  readonly projectSettings?: React.ComponentType<ProjectSettingsSlotArgs>;
}

export interface ExtensionProviderProps {
  readonly children: React.ReactNode;
}

export interface MoonrakeExtension {
  readonly id: string;
  readonly routes?: readonly ExtensionRoute[];
  readonly sidebarItems?: (args: SidebarItemsArgs) => readonly ExtensionNavItem[];
  readonly slots?: ExtensionSlots;
  readonly providers?: readonly React.ComponentType<ExtensionProviderProps>[];
}
