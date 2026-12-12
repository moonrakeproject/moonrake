import type { Component, Instance } from "../api/types";

/**
 * Matches `${{ <targetComponent>.<OUTPUT> }}` tokens using the same identifier
 * syntax as the operator's settings resolver.
 */
const VAR_REF_RE =
  /\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export interface ComponentEdgeLink {
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

export interface DeriveComponentEdgesArgs {
  readonly components: readonly Component[];
  readonly instancesByName: ReadonlyMap<string, Instance>;
}

export interface DeriveComponentEdgesResult {
  readonly links: readonly ComponentEdgeLink[];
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
    const componentName = match[1];
    if (componentName) {
      targets.push(componentName);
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

function deriveComponentEdges({
  components,
  instancesByName,
}: DeriveComponentEdgesArgs): DeriveComponentEdgesResult {
  const seen = new Set<string>();
  const links: ComponentEdgeLink[] = [];
  const connectedSources = new Set<string>();
  const connectedTargets = new Set<string>();

  for (const comp of components) {
    const inst = instancesByName.get(comp.name);
    const targets = new Set<string>();

    // 1. Legacy env[].valueFrom.componentRef.name and ${{ component.OUTPUT }} in env values.
    const envList = [...(comp.spec.env ?? []), ...(inst?.spec.env ?? [])];
    for (const item of envList) {
      const refName = item.valueFrom?.componentRef?.name;
      if (refName) {
        targets.add(refName);
      }
      if (item.value) {
        for (const target of extractVarRefsFromString(item.value)) {
          targets.add(target);
        }
      }
    }

    // 2. Recursive ${{ <component>.<OUTPUT> }} references in component & instance settings.
    if (comp.spec.settings !== undefined) {
      extractVarRefsFromValue(comp.spec.settings, targets);
    }
    if (inst?.spec.settings !== undefined) {
      extractVarRefsFromValue(inst.spec.settings, targets);
    }

    for (const target of targets) {
      if (!target || target === comp.name) continue;
      const key = `${comp.name}->${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      connectedSources.add(comp.name);
      connectedTargets.add(target);
      links.push({
        id: key,
        source: comp.name,
        target,
      });
    }
  }

  return { links, connectedSources, connectedTargets };
}

export const canvasEdges = {
  extractVarRefsFromString,
  extractVarRefsFromValue,
  deriveComponentEdges,
};
