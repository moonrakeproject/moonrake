import type {
  Plugin,
  PluginActionSummary,
  PluginCapability,
  PluginComponentTypeSummary,
  PluginCondition,
  PluginPanelSummary,
} from "../api/types.ts";

export interface CapabilityApprovalEntry {
  capability: PluginCapability;
  approved: boolean;
}

export interface RuntimePermissionEntry {
  permission: string;
  approved: boolean;
}

export interface RuntimePermissionGroup {
  runtime: string;
  permissions: RuntimePermissionEntry[];
}

export interface PermissionSummary {
  capabilities: CapabilityApprovalEntry[];
  pendingCapabilities: PluginCapability[];
  runtimePermissions: RuntimePermissionGroup[];
  pendingRuntimeCount: number;
  approvedRuntimeCount: number;
  totalPendingCount: number;
  totalApprovedCount: number;
}

export interface ExtensionCatalog {
  panelsByType: Map<string, PluginPanelSummary[]>;
  actionsByType: Map<string, PluginActionSummary[]>;
  sharedPanels: PluginPanelSummary[];
  sharedActions: PluginActionSummary[];
  totalProviders: number;
  unavailableProviders: number;
}

export interface FilterComponentTypesArgs {
  types: readonly PluginComponentTypeSummary[];
  panelsByType: ReadonlyMap<string, readonly PluginPanelSummary[]>;
  actionsByType: ReadonlyMap<string, readonly PluginActionSummary[]>;
  query: string;
}

export interface FormatTimestampArgs {
  iso?: string;
  nowMs?: number;
}

function computePermissionSummary(plugin: Plugin): PermissionSummary {
  const approvedCapSet = new Set<PluginCapability>(
    plugin.approvedCapabilities ?? [],
  );
  const declaredCaps = plugin.status.declaredCapabilities ?? [];
  const capabilityMap = new Map<PluginCapability, boolean>();

  for (const cap of plugin.approvedCapabilities ?? []) {
    capabilityMap.set(cap, true);
  }
  const pendingCapabilities: PluginCapability[] = [];
  for (const cap of declaredCaps) {
    if (!approvedCapSet.has(cap)) {
      if (!capabilityMap.has(cap)) {
        capabilityMap.set(cap, false);
        pendingCapabilities.push(cap);
      }
    }
  }

  const capabilities: CapabilityApprovalEntry[] = Array.from(
    capabilityMap.entries(),
  ).map(([capability, approved]) => ({ capability, approved }));

  const approvedRuntime = plugin.approvedRuntimePermissions ?? {};
  const declaredRuntime = plugin.status.declaredRuntimePermissions ?? {};
  const runtimeKeys = Array.from(
    new Set([...Object.keys(approvedRuntime), ...Object.keys(declaredRuntime)]),
  ).sort((a, b) => a.localeCompare(b));

  const runtimePermissions: RuntimePermissionGroup[] = [];
  let pendingRuntimeCount = 0;
  let approvedRuntimeCount = 0;

  for (const runtime of runtimeKeys) {
    const approvedList = approvedRuntime[runtime] ?? [];
    const declaredList = declaredRuntime[runtime] ?? [];
    const approvedSet = new Set(approvedList);
    const permMap = new Map<string, boolean>();

    for (const perm of approvedList) {
      if (!permMap.has(perm)) {
        permMap.set(perm, true);
        approvedRuntimeCount += 1;
      }
    }
    for (const perm of declaredList) {
      if (!approvedSet.has(perm) && !permMap.has(perm)) {
        permMap.set(perm, false);
        pendingRuntimeCount += 1;
      }
    }

    if (permMap.size > 0) {
      runtimePermissions.push({
        runtime,
        permissions: Array.from(permMap.entries()).map(
          ([permission, approved]) => ({ permission, approved }),
        ),
      });
    }
  }

  return {
    capabilities,
    pendingCapabilities,
    runtimePermissions,
    pendingRuntimeCount,
    approvedRuntimeCount,
    totalPendingCount: pendingCapabilities.length + pendingRuntimeCount,
    totalApprovedCount: approvedCapSet.size + approvedRuntimeCount,
  };
}

function buildExtensionCatalog(plugin: Plugin): ExtensionCatalog {
  const types = plugin.status.componentTypes ?? [];
  const panels = plugin.status.panels ?? [];
  const actions = plugin.status.actions ?? [];
  const typeIds = new Set(types.map((t) => t.id));

  const panelsByType = new Map<string, PluginPanelSummary[]>();
  const actionsByType = new Map<string, PluginActionSummary[]>();
  for (const ct of types) {
    panelsByType.set(ct.id, []);
    actionsByType.set(ct.id, []);
  }

  const sharedPanels: PluginPanelSummary[] = [];
  for (const panel of panels) {
    const matchingTypes = panel.componentTypes.filter((id) => typeIds.has(id));
    if (panel.componentTypes.includes("*") || matchingTypes.length === 0) {
      sharedPanels.push(panel);
    }
    for (const id of matchingTypes) {
      panelsByType.get(id)?.push(panel);
    }
  }

  const sharedActions: PluginActionSummary[] = [];
  for (const action of actions) {
    const matchingTypes = action.componentTypes.filter((id) => typeIds.has(id));
    if (action.componentTypes.includes("*") || matchingTypes.length === 0) {
      sharedActions.push(action);
    }
    for (const id of matchingTypes) {
      actionsByType.get(id)?.push(action);
    }
  }

  let totalProviders = 0;
  let unavailableProviders = 0;
  for (const ct of types) {
    for (const provider of ct.providers ?? []) {
      totalProviders += 1;
      if (!provider.available) {
        unavailableProviders += 1;
      }
    }
  }

  return {
    panelsByType,
    actionsByType,
    sharedPanels,
    sharedActions,
    totalProviders,
    unavailableProviders,
  };
}

function filterComponentTypes({
  types,
  panelsByType,
  actionsByType,
  query,
}: FilterComponentTypesArgs): PluginComponentTypeSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...types];

  return types.filter((ct) => {
    if (
      ct.id.toLowerCase().includes(normalized) ||
      ct.displayName.toLowerCase().includes(normalized) ||
      (ct.description ?? "").toLowerCase().includes(normalized) ||
      (ct.coreResource ?? "").toLowerCase().includes(normalized)
    ) {
      return true;
    }

    if (
      (ct.supportedRuntimes ?? []).some((rt) =>
        rt.toLowerCase().includes(normalized),
      )
    ) {
      return true;
    }

    if (
      (ct.providers ?? []).some(
        (p) =>
          p.id.toLowerCase().includes(normalized) ||
          (p.displayName ?? "").toLowerCase().includes(normalized) ||
          (p.description ?? "").toLowerCase().includes(normalized) ||
          (p.runtime ?? "").toLowerCase().includes(normalized),
      )
    ) {
      return true;
    }

    if (
      (ct.outputs ?? []).some(
        (o) =>
          o.name.toLowerCase().includes(normalized) ||
          (o.description ?? "").toLowerCase().includes(normalized),
      )
    ) {
      return true;
    }

    if (
      (panelsByType.get(ct.id) ?? []).some(
        (p) =>
          p.id.toLowerCase().includes(normalized) ||
          p.title.toLowerCase().includes(normalized),
      )
    ) {
      return true;
    }

    if (
      (actionsByType.get(ct.id) ?? []).some(
        (a) =>
          a.id.toLowerCase().includes(normalized) ||
          a.displayName.toLowerCase().includes(normalized) ||
          (a.description ?? "").toLowerCase().includes(normalized) ||
          a.role.toLowerCase().includes(normalized),
      )
    ) {
      return true;
    }

    return false;
  });
}

function formatRelativeTime({
  iso,
  nowMs = Date.now(),
}: FormatTimestampArgs): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "just now";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(parsed));
}

function getConditionTone(
  condition: PluginCondition,
): "success" | "warning" | "critical" | "neutral" {
  if (condition.status === "True") return "success";
  if (condition.status === "False") {
    if (
      condition.type === "PermissionsApproved" ||
      condition.reason === "PermissionsNotApproved"
    ) {
      return "warning";
    }
    return "critical";
  }
  return "neutral";
}

export const pluginDetail = {
  computePermissionSummary,
  buildExtensionCatalog,
  filterComponentTypes,
  formatRelativeTime,
  getConditionTone,
};
