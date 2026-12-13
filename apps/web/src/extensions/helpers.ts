import type {
  ExtensionNavItem,
  ExtensionRoute,
  MoonrakeExtension,
  SidebarItemsArgs,
  SidebarSection,
} from "./types.ts";

function collectRoutes(
  list: readonly MoonrakeExtension[],
): readonly ExtensionRoute[] {
  const routes: ExtensionRoute[] = [];
  for (const ext of list) {
    if (ext.routes) {
      routes.push(...ext.routes);
    }
  }
  return routes;
}

function collectSidebarItems(
  list: readonly MoonrakeExtension[],
  section: SidebarSection,
  args: SidebarItemsArgs,
): readonly ExtensionNavItem[] {
  const items: ExtensionNavItem[] = [];
  for (const ext of list) {
    if (!ext.sidebarItems) continue;
    for (const item of ext.sidebarItems(args)) {
      if (item.section === section) {
        items.push(item);
      }
    }
  }
  return items;
}

export const extensionHelpers = {
  collectRoutes,
  collectSidebarItems,
};
