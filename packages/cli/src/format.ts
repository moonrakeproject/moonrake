import {
  isRecord,
  type JsonObject,
  type PluginDependentsResponse,
} from "./types.ts";

export interface FormatTableArgs {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
}

function formatTable(args: FormatTableArgs): string {
  const widths = args.headers.map((header) => header.length);
  for (const row of args.rows) {
    for (let i = 0; i < args.headers.length; i++) {
      const cell = row[i] ?? "";
      const current = widths[i] ?? 0;
      if (cell.length > current) {
        widths[i] = cell.length;
      }
    }
  }

  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, idx) => {
        const width = widths[idx] ?? 0;
        return idx === cells.length - 1 ? cell : cell.padEnd(width, " ");
      })
      .join("  ");

  const lines = [formatRow(args.headers)];
  for (const row of args.rows) {
    lines.push(formatRow(row));
  }
  return lines.join("\n");
}

const CAPABILITY_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "component:read": "Read component status and revision history",
  "component:write": "Update component settings and roll back revisions",
  "jobs:run": "Run and inspect one-off jobs in the component environment",
};

function formatCapability(capability: string): string {
  const description = Object.hasOwn(CAPABILITY_DESCRIPTIONS, capability)
    ? CAPABILITY_DESCRIPTIONS[capability]
    : undefined;
  return description !== undefined
    ? `${capability} — ${description}`
    : capability;
}

function formatDependentsTree(dependents: PluginDependentsResponse): string {
  const componentWord =
    dependents.totalComponents === 1 ? "component" : "components";
  const lines: string[] = [
    `${dependents.plugin} (${dependents.totalComponents} ${componentWord})`,
  ];

  for (let pIdx = 0; pIdx < dependents.projects.length; pIdx++) {
    const project = dependents.projects[pIdx];
    if (!project) {
      continue;
    }
    const isLastProject = pIdx === dependents.projects.length - 1;
    const projectBranch = isLastProject ? "`-- " : "|-- ";
    const projectPrefix = isLastProject ? "    " : "|   ";
    lines.push(`${projectBranch}${project.project}`);

    for (let eIdx = 0; eIdx < project.environments.length; eIdx++) {
      const env = project.environments[eIdx];
      if (!env) {
        continue;
      }
      const isLastEnv = eIdx === project.environments.length - 1;
      const envBranch = isLastEnv ? "`-- " : "|-- ";
      const envPrefix = isLastEnv ? "    " : "|   ";
      const envLabel =
        env.environment.length > 0 ? env.environment : "(no environment)";
      lines.push(`${projectPrefix}${envBranch}${envLabel}`);

      for (let cIdx = 0; cIdx < env.components.length; cIdx++) {
        const comp = env.components[cIdx];
        if (!comp) {
          continue;
        }
        const isLastComp = cIdx === env.components.length - 1;
        const compBranch = isLastComp ? "`-- " : "|-- ";
        lines.push(`${projectPrefix}${envPrefix}${compBranch}${comp}`);
      }
    }
  }

  return lines.join("\n");
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "-";
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  return JSON.stringify(value);
}

function isArrayOfObjects(value: unknown): value is JsonObject[] {
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  return value.every((item) => isRecord(item));
}

function unwrapActionResult(data: unknown): unknown {
  if (
    isRecord(data) &&
    Object.keys(data).length === 1 &&
    Object.hasOwn(data, "result")
  ) {
    return data["result"];
  }
  return data;
}

function formatActionResult(data: unknown, asJson: boolean): string {
  if (asJson) {
    return JSON.stringify(data, null, 2);
  }
  const value = unwrapActionResult(data);
  if (isArrayOfObjects(value)) {
    const columnSet = new Set<string>();
    for (const item of value) {
      for (const key of Object.keys(item)) {
        columnSet.add(key);
      }
    }
    const columns = [...columnSet];
    if (columns.length > 0) {
      const headers = columns.map((col) => col.toUpperCase());
      const rows = value.map((item) =>
        columns.map((col) => formatCellValue(item[col])),
      );
      return formatTable({ headers, rows });
    }
  }
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value, null, 2);
}

export const formatter = {
  formatTable,
  formatCapability,
  formatDependentsTree,
  formatActionResult,
};
