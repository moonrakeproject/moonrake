import {
  CliError,
  isRecord,
  type JsonObject,
  type PromptReader,
  readString,
} from "./types.ts";

export type CoerceTargetType = "string" | "number" | "integer" | "boolean";

export type MigrationOperation =
  | { op: "rename"; from: string; to: string }
  | { op: "copy"; from: string; to: string }
  | { op: "delete"; path: string }
  | { op: "setDefault"; path: string; value: unknown }
  | { op: "mapEnum"; path: string; mapping: Record<string, unknown> }
  | {
      op: "coerce";
      path: string;
      fromType?: string;
      toType: CoerceTargetType;
    };

export interface SchemaFieldDescriptor {
  path: string;
  type?: string;
  hasDefault: boolean;
  defaultValue?: unknown;
  required: boolean;
  enumValues?: readonly unknown[];
  isComplex: boolean;
}

export interface FieldTypeChange {
  path: string;
  previousType: string;
  currentType: string;
  isComplex: boolean;
  coercibleTarget?: CoerceTargetType;
}

export interface FieldEnumChange {
  path: string;
  removedValues: readonly string[];
  addedValues: readonly string[];
}

export interface SchemaDiff {
  added: SchemaFieldDescriptor[];
  removed: SchemaFieldDescriptor[];
  typeChanged: FieldTypeChange[];
  enumChanged: FieldEnumChange[];
}

export interface DiffSchemasArgs {
  previousSchema: JsonObject;
  currentSchema: JsonObject;
}

export interface PlanMigrationArgs {
  componentType: string;
  fromVersion: number;
  toVersion: number;
  previousSchema: JsonObject;
  currentSchema: JsonObject;
  nonInteractive?: boolean;
  yes?: boolean;
  noRenames?: boolean;
  prompt?: PromptReader;
  confirm?: (question: string) => Promise<boolean>;
}

export interface PlannedMigration {
  from: number;
  to: number;
  slug: string;
  operations: MigrationOperation[];
  complexChanges: FieldTypeChange[];
  jqCode: string;
  summary: string[];
  warnings: string[];
}

export interface RenderJqMigrationArgs {
  componentType: string;
  from: number;
  to: number;
  operations: readonly MigrationOperation[];
  complexChanges?: readonly FieldTypeChange[];
  summary?: readonly string[];
}

export interface RenderEmptyJqMigrationArgs {
  componentType: string;
  from: number;
  to: number;
  note?: string;
}

const COERCIBLE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
]);

function toCoerceTargetType(value: string): CoerceTargetType | undefined {
  if (
    value === "string" ||
    value === "number" ||
    value === "integer" ||
    value === "boolean"
  ) {
    return value;
  }
  return undefined;
}

function readSchemaType(prop: JsonObject): string | undefined {
  const raw = prop["type"];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    const nonNull = raw.filter(
      (item): item is string => typeof item === "string" && item !== "null",
    );
    return nonNull[0];
  }
  return undefined;
}

function readRequiredSet(schema: JsonObject): Set<string> {
  const raw = schema["required"];
  const result = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        result.add(item);
      }
    }
  }
  return result;
}

function collectFields(
  schema: JsonObject,
  prefix: string,
  out: Map<string, SchemaFieldDescriptor>,
): void {
  const props = schema["properties"];
  if (!isRecord(props)) {
    return;
  }
  const requiredSet = readRequiredSet(schema);

  for (const key of Object.keys(props).sort()) {
    const rawProp = props[key];
    if (!isRecord(rawProp)) {
      continue;
    }
    const fieldPath = prefix.length > 0 ? `${prefix}.${key}` : key;
    const type = readSchemaType(rawProp);
    const hasNestedProperties =
      type === "object" &&
      isRecord(rawProp["properties"]) &&
      Object.keys(rawProp["properties"]).length > 0;

    if (hasNestedProperties) {
      collectFields(rawProp, fieldPath, out);
      continue;
    }

    const hasDefault = Object.hasOwn(rawProp, "default");
    const rawEnum = rawProp["enum"];
    const enumValues = Array.isArray(rawEnum) ? rawEnum : undefined;
    const isComplex = type === "object" || type === "array";

    out.set(fieldPath, {
      path: fieldPath,
      type,
      hasDefault,
      defaultValue: hasDefault ? rawProp["default"] : undefined,
      required: requiredSet.has(key),
      enumValues,
      isComplex,
    });
  }
}

export function extractSchemaFields(
  schema: JsonObject,
): Map<string, SchemaFieldDescriptor> {
  const out = new Map<string, SchemaFieldDescriptor>();
  collectFields(schema, "", out);
  return out;
}

export function diffSchemas(args: DiffSchemasArgs): SchemaDiff {
  const prevFields = extractSchemaFields(args.previousSchema);
  const currFields = extractSchemaFields(args.currentSchema);

  const added: SchemaFieldDescriptor[] = [];
  const removed: SchemaFieldDescriptor[] = [];
  const typeChanged: FieldTypeChange[] = [];
  const enumChanged: FieldEnumChange[] = [];

  for (const [path, field] of currFields.entries()) {
    const prev = prevFields.get(path);
    if (!prev) {
      added.push(field);
      continue;
    }
    if (prev.type && field.type && prev.type !== field.type) {
      const isComplex =
        prev.isComplex ||
        field.isComplex ||
        !COERCIBLE_TYPES.has(prev.type) ||
        !COERCIBLE_TYPES.has(field.type);
      typeChanged.push({
        path,
        previousType: prev.type,
        currentType: field.type,
        isComplex,
        coercibleTarget: isComplex ? undefined : toCoerceTargetType(field.type),
      });
    }
    if (prev.enumValues && field.enumValues) {
      const prevSet = new Set(prev.enumValues.map((v) => String(v)));
      const currSet = new Set(field.enumValues.map((v) => String(v)));
      const removedValues = [...prevSet].filter((v) => !currSet.has(v));
      const addedValues = [...currSet].filter((v) => !prevSet.has(v));
      if (removedValues.length > 0 && addedValues.length > 0) {
        enumChanged.push({ path, removedValues, addedValues });
      }
    }
  }

  for (const [path, field] of prevFields.entries()) {
    if (!currFields.has(path)) {
      removed.push(field);
    }
  }

  return { added, removed, typeChanged, enumChanged };
}

export function sanitizeSlug(raw: string): string {
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const clipped = snake.slice(0, 40).replace(/_+$/g, "");
  return clipped.length > 0 ? clipped : "migration";
}

export function deriveMigrationSlug(
  operations: readonly MigrationOperation[],
  fallback = "update_schema",
): string {
  const first = operations[0];
  if (!first) {
    return sanitizeSlug(fallback);
  }
  switch (first.op) {
    case "rename":
      return sanitizeSlug(`rename_${first.from}_to_${first.to}`);
    case "copy":
      return sanitizeSlug(`copy_${first.from}_to_${first.to}`);
    case "delete":
      return sanitizeSlug(`remove_${first.path}`);
    case "setDefault":
      return sanitizeSlug(`add_${first.path}`);
    case "coerce":
      return sanitizeSlug(`coerce_${first.path}`);
    case "mapEnum":
      return sanitizeSlug(`map_${first.path}`);
  }
}

function splitPath(fieldPath: string): string[] {
  return fieldPath.split(".").filter((seg) => seg.length > 0);
}

function jqPathExpr(segments: readonly string[]): string {
  return `.${segments.map((seg) => `[${JSON.stringify(seg)}]`).join("")}`;
}

function jqParentObjectGuard(segments: readonly string[]): string | undefined {
  if (segments.length <= 1) {
    return undefined;
  }
  const checks: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const parentExpr = jqPathExpr(segments.slice(0, i));
    checks.push(`(${parentExpr} | type == "object")`);
  }
  return checks.join(" and ");
}

function jqHasPathExpr(segments: readonly string[]): string {
  const leaf = segments[segments.length - 1] ?? "";
  if (segments.length === 1) {
    return `has(${JSON.stringify(leaf)})`;
  }
  const parentExpr = jqPathExpr(segments.slice(0, -1));
  const prefixChecks: string[] = [];
  for (let i = 1; i < segments.length - 1; i++) {
    prefixChecks.push(
      `(${jqPathExpr(segments.slice(0, i))} | type == "object")`,
    );
  }
  prefixChecks.push(
    `(${parentExpr} | type == "object" and has(${JSON.stringify(leaf)}))`,
  );
  return prefixChecks.join(" and ");
}

function jqCoerceExpr(toType: CoerceTargetType, fromType?: string): string {
  switch (toType) {
    case "string":
      return "tostring";
    case "number":
      if (fromType === "boolean") {
        return "(if . == true then 1 elif . == false then 0 else . end)";
      }
      return "tonumber";
    case "integer":
      if (fromType === "boolean") {
        return "(if . == true then 1 elif . == false then 0 else . end)";
      }
      return "(tonumber | floor)";
    case "boolean":
      return '(if type == "string" then (ascii_downcase == "true") else (. != false and . != 0 and . != "") end)';
  }
}

function renderJqOperation(op: MigrationOperation): string {
  switch (op.op) {
    case "rename": {
      const fromSegs = splitPath(op.from);
      const toSegs = splitPath(op.to);
      const hasFrom = jqHasPathExpr(fromSegs);
      const fromExpr = jqPathExpr(fromSegs);
      const toExpr = jqPathExpr(toSegs);
      return `if ${hasFrom} then ${toExpr} = ${fromExpr} | del(${fromExpr}) else . end`;
    }
    case "copy": {
      const fromSegs = splitPath(op.from);
      const toSegs = splitPath(op.to);
      const hasFrom = jqHasPathExpr(fromSegs);
      const fromExpr = jqPathExpr(fromSegs);
      const toExpr = jqPathExpr(toSegs);
      return `if ${hasFrom} then ${toExpr} = ${fromExpr} else . end`;
    }
    case "delete": {
      const segs = splitPath(op.path);
      const expr = jqPathExpr(segs);
      const parentGuard = jqParentObjectGuard(segs);
      if (parentGuard) {
        return `if ${parentGuard} then del(${expr}) else . end`;
      }
      return `del(${expr})`;
    }
    case "setDefault": {
      const segs = splitPath(op.path);
      const expr = jqPathExpr(segs);
      const valJson = JSON.stringify(op.value);
      if (segs.length === 1) {
        const keyJson = JSON.stringify(segs[0] ?? "");
        return `if (has(${keyJson}) | not) or ${expr} == null then ${expr} = ${valJson} else . end`;
      }
      const parentGuard = jqParentObjectGuard(segs);
      const parentExpr = jqPathExpr(segs.slice(0, -1));
      const leafJson = JSON.stringify(segs[segs.length - 1] ?? "");
      return `if ${parentGuard} and ((${parentExpr} | has(${leafJson}) | not) or ${expr} == null) then ${expr} = ${valJson} else . end`;
    }
    case "coerce": {
      const segs = splitPath(op.path);
      const hasExpr = jqHasPathExpr(segs);
      const expr = jqPathExpr(segs);
      return `if ${hasExpr} and ${expr} != null then ${expr} |= ${jqCoerceExpr(op.toType, op.fromType)} else . end`;
    }
    case "mapEnum": {
      const segs = splitPath(op.path);
      const hasExpr = jqHasPathExpr(segs);
      const expr = jqPathExpr(segs);
      const mapJson = JSON.stringify(op.mapping);
      return `if ${hasExpr} and ${expr} != null then ${expr} |= (${mapJson}[tostring] // .) else . end`;
    }
  }
}

export function renderJqMigration(args: RenderJqMigrationArgs): string {
  const lines: string[] = [];
  lines.push(
    `# Settings migration for "${args.componentType}" (v${args.from} -> v${args.to})`,
  );

  if (args.summary && args.summary.length > 0) {
    for (const item of args.summary) {
      lines.push(`# - ${item}`);
    }
  }

  for (const change of args.complexChanges ?? []) {
    lines.push(
      `# TODO: transform "${change.path}" from ${change.previousType} to ${change.currentType}`,
    );
  }

  if (args.operations.length === 0) {
    lines.push(".");
    return `${lines.join("\n")}\n`;
  }

  const steps = args.operations.map((op) => renderJqOperation(op));
  lines.push(`if type == "object" then (`);
  lines.push(`  ${steps.join("\n  | ")}`);
  lines.push(") else . end");
  return `${lines.join("\n")}\n`;
}

export function renderEmptyJqMigration(
  args: RenderEmptyJqMigrationArgs,
): string {
  const lines = [
    `# Custom settings migration for "${args.componentType}" (v${args.from} -> v${args.to})`,
    args.note
      ? `# ${args.note}`
      : "# Edit this gojq filter to transform settings objects safely (including partial Instance overrides).",
    ".",
  ];
  return `${lines.join("\n")}\n`;
}

async function confirmDefaultYes(
  question: string,
  prompt: PromptReader,
): Promise<boolean> {
  const answer = await prompt(`${question} [Y/n] `);
  const normalized = answer.trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  return normalized === "y" || normalized === "yes";
}

export async function planMigration(
  args: PlanMigrationArgs,
): Promise<PlannedMigration> {
  const diff = diffSchemas({
    previousSchema: args.previousSchema,
    currentSchema: args.currentSchema,
  });

  const operations: MigrationOperation[] = [];
  const summary: string[] = [];
  const warnings: string[] = [];
  const matchedRemoved = new Set<string>();
  const matchedAdded = new Set<string>();

  // Ambiguous case: 1+ removed fields AND 1+ added fields -> prompt unless --yes / --no-renames / --non-interactive.
  if (diff.removed.length > 0 && diff.added.length > 0) {
    if (args.noRenames) {
      // Skip rename detection; removed fields will be deleted and added fields will get defaults.
    } else if (args.yes) {
      if (diff.removed.length === 1 && diff.added.length === 1) {
        const oldField = diff.removed[0];
        const newField = diff.added[0];
        if (oldField && newField) {
          matchedRemoved.add(oldField.path);
          matchedAdded.add(newField.path);
          operations.push({
            op: "rename",
            from: oldField.path,
            to: newField.path,
          });
          summary.push(`rename ${oldField.path} -> ${newField.path}`);

          if (
            oldField.type &&
            newField.type &&
            oldField.type !== newField.type
          ) {
            const target = toCoerceTargetType(newField.type);
            if (target && !oldField.isComplex && !newField.isComplex) {
              operations.push({
                op: "coerce",
                path: newField.path,
                fromType: oldField.type,
                toType: target,
              });
              summary.push(`coerce ${newField.path} -> ${target}`);
            }
          }
        }
      }
    } else if (args.nonInteractive) {
      const removedNames = diff.removed.map((f) => f.path).join(", ");
      const addedNames = diff.added.map((f) => f.path).join(", ");
      throw new CliError(
        `Ambiguous schema change for "${args.componentType}": removed [${removedNames}] and added [${addedNames}]. Re-run "moonrake plugin migrate" interactively, or pass "--no-renames" or "--yes".`,
      );
    } else if (!args.confirm && !args.prompt) {
      throw new CliError(
        "Interactive prompt is required to resolve ambiguous schema changes.",
      );
    } else {
      const promptFn = args.prompt;
      const confirmRename =
        args.confirm ??
        (promptFn ? (q: string) => confirmDefaultYes(q, promptFn) : undefined);
      if (!confirmRename) {
        throw new CliError(
          "Interactive prompt is required to resolve ambiguous schema changes.",
        );
      }
      for (const oldField of diff.removed) {
        for (const newField of diff.added) {
          if (matchedAdded.has(newField.path)) {
            continue;
          }
          const isRename = await confirmRename(
            `Renamed "${oldField.path}" to "${newField.path}"?`,
          );
          if (isRename) {
            matchedRemoved.add(oldField.path);
            matchedAdded.add(newField.path);
            operations.push({
              op: "rename",
              from: oldField.path,
              to: newField.path,
            });
            summary.push(`rename ${oldField.path} -> ${newField.path}`);

            if (
              oldField.type &&
              newField.type &&
              oldField.type !== newField.type
            ) {
              const target = toCoerceTargetType(newField.type);
              if (target && !oldField.isComplex && !newField.isComplex) {
                operations.push({
                  op: "coerce",
                  path: newField.path,
                  fromType: oldField.type,
                  toType: target,
                });
                summary.push(`coerce ${newField.path} -> ${target}`);
              }
            }
            break;
          }
        }
      }
    }
  }

  // Remaining removed fields -> delete op.
  for (const oldField of diff.removed) {
    if (matchedRemoved.has(oldField.path)) {
      continue;
    }
    operations.push({ op: "delete", path: oldField.path });
    summary.push(`delete ${oldField.path}`);
  }

  // Remaining added fields with defaults -> setDefault op.
  for (const newField of diff.added) {
    if (matchedAdded.has(newField.path)) {
      continue;
    }
    if (newField.hasDefault) {
      operations.push({
        op: "setDefault",
        path: newField.path,
        value: newField.defaultValue,
      });
      summary.push(
        `setDefault ${newField.path} = ${JSON.stringify(newField.defaultValue)}`,
      );
    }
  }

  // Type changes: primitive -> coerce, complex -> TODO comment in generated .jq migration.
  const complexChanges: FieldTypeChange[] = [];
  for (const change of diff.typeChanged) {
    if (!change.isComplex && change.coercibleTarget) {
      operations.push({
        op: "coerce",
        path: change.path,
        fromType: change.previousType,
        toType: change.coercibleTarget,
      });
      summary.push(
        `coerce ${change.path} (${change.previousType} -> ${change.coercibleTarget})`,
      );
    } else {
      complexChanges.push(change);
      summary.push(
        `TODO: complex type change on ${change.path} (${change.previousType} -> ${change.currentType})`,
      );
      warnings.push(
        `Field "${change.path}" changed from ${change.previousType} to ${change.currentType}. Edit the generated .jq migration to implement the custom transform.`,
      );
    }
  }

  // Enum value replacements: interactively map removed enum values if desired.
  for (const enumChange of diff.enumChanged) {
    if (!args.nonInteractive && !args.yes && !args.noRenames && args.prompt) {
      const mapping: Record<string, string> = {};
      for (const oldVal of enumChange.removedValues) {
        const answer = await args.prompt(
          `Enum value '${oldVal}' on '${enumChange.path}' was removed (new values: ${enumChange.addedValues.join(", ")}). Map '${oldVal}' to (leave blank to skip): `,
        );
        const trimmed = answer.trim();
        if (trimmed.length > 0) {
          mapping[oldVal] = trimmed;
        }
      }
      if (Object.keys(mapping).length > 0) {
        operations.push({
          op: "mapEnum",
          path: enumChange.path,
          mapping,
        });
        summary.push(
          `mapEnum ${enumChange.path} (${Object.entries(mapping)
            .map(([k, v]) => `${k}->${v}`)
            .join(", ")})`,
        );
      }
    }
  }

  if (summary.length === 0) {
    const prevStr = readString(args.previousSchema, "$schema") ?? "";
    const currStr = readString(args.currentSchema, "$schema") ?? "";
    if (prevStr !== currStr) {
      summary.push("schema metadata updated");
    } else {
      summary.push("schema constraints/metadata updated (no data ops needed)");
    }
  }

  const slug = deriveMigrationSlug(operations);
  const jqCode = renderJqMigration({
    componentType: args.componentType,
    from: args.fromVersion,
    to: args.toVersion,
    operations,
    complexChanges,
    summary,
  });

  return {
    from: args.fromVersion,
    to: args.toVersion,
    slug,
    operations,
    complexChanges,
    jqCode,
    summary,
    warnings,
  };
}

export const migrateDiff = {
  extractSchemaFields,
  diffSchemas,
  sanitizeSlug,
  deriveMigrationSlug,
  renderJqMigration,
  renderEmptyJqMigration,
  planMigration,
};
