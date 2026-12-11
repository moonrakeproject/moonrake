import type { Service, ServiceInstance } from "../api/types";

/**
 * Matches `${{ <targetService>.<OUTPUT> }}` tokens using the same identifier
 * syntax as the operator's settings resolver.
 */
const VAR_REF_RE =
  /\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export interface ServiceEdgeLink {
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

export interface DeriveServiceEdgesArgs {
  readonly services: readonly Service[];
  readonly instancesByName: ReadonlyMap<string, ServiceInstance>;
}

export interface DeriveServiceEdgesResult {
  readonly links: readonly ServiceEdgeLink[];
  readonly connectedSources: ReadonlySet<string>;
  readonly connectedTargets: ReadonlySet<string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractVarRefsFromString(input: string): string[] {
  if (!input.includes("${{")) return [];
  const targets: string[] = [];
  for (const match of input.matchAll(VAR_REF_RE)) {
    const serviceName = match[1];
    if (serviceName) {
      targets.push(serviceName);
    }
  }
  return targets;
}

function extractVarRefsFromValue(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    for (const target of extractVarRefsFromString(value)) {
      out.add(target);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractVarRefsFromValue(item, out);
    }
    return;
  }
  if (isPlainRecord(value)) {
    for (const entry of Object.values(value)) {
      extractVarRefsFromValue(entry, out);
    }
  }
}

function deriveServiceEdges({
  services,
  instancesByName,
}: DeriveServiceEdgesArgs): DeriveServiceEdgesResult {
  const seen = new Set<string>();
  const links: ServiceEdgeLink[] = [];
  const connectedSources = new Set<string>();
  const connectedTargets = new Set<string>();

  for (const svc of services) {
    const si = instancesByName.get(svc.name);
    const targets = new Set<string>();

    // 1. Legacy env[].valueFrom.serviceRef.name and ${{ svc.OUTPUT }} in env values.
    const envList = [...(svc.spec.env ?? []), ...(si?.spec.env ?? [])];
    for (const item of envList) {
      const refName = item.valueFrom?.serviceRef?.name;
      if (refName) {
        targets.add(refName);
      }
      if (item.value) {
        for (const target of extractVarRefsFromString(item.value)) {
          targets.add(target);
        }
      }
    }

    // 2. Recursive ${{ <service>.<OUTPUT> }} references in service & instance settings.
    if (svc.spec.settings !== undefined) {
      extractVarRefsFromValue(svc.spec.settings, targets);
    }
    if (si?.spec.settings !== undefined) {
      extractVarRefsFromValue(si.spec.settings, targets);
    }

    for (const target of targets) {
      if (!target || target === svc.name) continue;
      const key = `${svc.name}->${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      connectedSources.add(svc.name);
      connectedTargets.add(target);
      links.push({
        id: key,
        source: svc.name,
        target,
      });
    }
  }

  return { links, connectedSources, connectedTargets };
}

export const canvasEdges = {
  extractVarRefsFromString,
  extractVarRefsFromValue,
  deriveServiceEdges,
};
