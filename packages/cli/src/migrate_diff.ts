import { confirmPrompt } from "./prompt.ts";
import type { MigrationStepFile } from "./schema_snapshot.ts";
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
  | { op: "coerce"; path: string; toType: CoerceTargetType };

export interface SchemaFieldDescriptor {
  path: string;
  type?: string;
  hasDefault: boolean;
  defaultValue?: unknown;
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
  prompt?: PromptReader;
}

export interface PlannedMigration {
  from: number;
  to: number;
  operations: MigrationOperation[];
  complexChanges: FieldTypeChange[];
  code: string;
  summary: string[];
  warnings: string[];
}

export interface RenderMigrationCodeArgs {
  componentType: string;
  from: number;
  to: number;
  operations: readonly MigrationOperation[];
  complexChanges: readonly FieldTypeChange[];
}

export interface RenderMigrationsIndexArgs {
  stepsByComponentType: ReadonlyMap<string, readonly MigrationStepFile[]>;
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

function collectFields(
  schema: JsonObject,
  prefix: string,
  out: Map<string, SchemaFieldDescriptor>,
): void {
  const props = schema["properties"];
  if (!isRecord(props)) {
    return;
  }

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

function usesNestedPaths(operations: readonly MigrationOperation[]): boolean {
  for (const op of operations) {
    if (op.op === "rename" || op.op === "copy") {
      if (op.from.includes(".") || op.to.includes(".")) {
        return true;
      }
    } else if (op.path.includes(".")) {
      return true;
    }
  }
  return false;
}

function renderCoerceExpression(
  varName: string,
  toType: CoerceTargetType,
): string {
  switch (toType) {
    case "string":
      return `String(${varName})`;
    case "number":
      return `Number(${varName})`;
    case "integer":
      return `Math.trunc(Number(${varName}))`;
    case "boolean":
      return `typeof ${varName} === "string" ? ${varName}.toLowerCase() === "true" : Boolean(${varName})`;
  }
}

export function renderMigrationCode(args: RenderMigrationCodeArgs): string {
  const needsNestedHelpers = usesNestedPaths(args.operations);
  const lines: string[] = [];

  lines.push(
    `// Settings migration for "${args.componentType}" (v${args.from} -> v${args.to}).`,
  );

  if (needsNestedHelpers) {
    lines.push("");
    lines.push(
      "function isPlainObject(value: unknown): value is Record<string, unknown> {",
    );
    lines.push(
      '  return typeof value === "object" && value !== null && !Array.isArray(value);',
    );
    lines.push("}");
    lines.push("");
    lines.push(
      "function getPath(root: Record<string, unknown>, path: string): unknown {",
    );
    lines.push('  const parts = path.split(".");');
    lines.push("  let cursor: unknown = root;");
    lines.push("  for (const part of parts) {");
    lines.push("    if (!isPlainObject(cursor) || !(part in cursor)) {");
    lines.push("      return undefined;");
    lines.push("    }");
    lines.push("    cursor = cursor[part];");
    lines.push("  }");
    lines.push("  return cursor;");
    lines.push("}");
    lines.push("");
    lines.push(
      "function setPath(root: Record<string, unknown>, path: string, value: unknown): void {",
    );
    lines.push('  const parts = path.split(".");');
    lines.push("  let cursor: Record<string, unknown> = root;");
    lines.push("  for (let i = 0; i < parts.length - 1; i++) {");
    lines.push("    const part = parts[i];");
    lines.push("    if (!part) continue;");
    lines.push("    const existing = cursor[part];");
    lines.push("    if (isPlainObject(existing)) {");
    lines.push("      const copy: Record<string, unknown> = { ...existing };");
    lines.push("      cursor[part] = copy;");
    lines.push("      cursor = copy;");
    lines.push("    } else {");
    lines.push("      const created: Record<string, unknown> = {};");
    lines.push("      cursor[part] = created;");
    lines.push("      cursor = created;");
    lines.push("    }");
    lines.push("  }");
    lines.push("  const leaf = parts[parts.length - 1];");
    lines.push("  if (leaf) {");
    lines.push("    cursor[leaf] = value;");
    lines.push("  }");
    lines.push("}");
    lines.push("");
    lines.push(
      "function deletePath(root: Record<string, unknown>, path: string): void {",
    );
    lines.push('  const parts = path.split(".");');
    lines.push("  let cursor: Record<string, unknown> = root;");
    lines.push("  for (let i = 0; i < parts.length - 1; i++) {");
    lines.push("    const part = parts[i];");
    lines.push("    if (!part) return;");
    lines.push("    const existing = cursor[part];");
    lines.push("    if (!isPlainObject(existing)) return;");
    lines.push("    const copy: Record<string, unknown> = { ...existing };");
    lines.push("    cursor[part] = copy;");
    lines.push("    cursor = copy;");
    lines.push("  }");
    lines.push("  const leaf = parts[parts.length - 1];");
    lines.push("  if (leaf) {");
    lines.push("    delete cursor[leaf];");
    lines.push("  }");
    lines.push("}");
  }

  lines.push("");
  lines.push("export const migration = {");
  lines.push(`  from: ${args.from},`);
  lines.push(`  to: ${args.to},`);
  lines.push(
    "  up(settings: Record<string, unknown>): Record<string, unknown> {",
  );
  lines.push("    const next: Record<string, unknown> = { ...settings };");

  let stepIdx = 0;
  for (const op of args.operations) {
    stepIdx += 1;
    if (op.op === "rename") {
      const fromJson = JSON.stringify(op.from);
      const toJson = JSON.stringify(op.to);
      if (op.from.includes(".") || op.to.includes(".")) {
        lines.push(
          `    const renamed_${stepIdx} = getPath(next, ${fromJson});`,
        );
        lines.push(`    if (renamed_${stepIdx} !== undefined) {`);
        lines.push(`      setPath(next, ${toJson}, renamed_${stepIdx});`);
        lines.push(`      deletePath(next, ${fromJson});`);
        lines.push("    }");
      } else {
        lines.push(`    if (${fromJson} in next) {`);
        lines.push(`      next[${toJson}] = next[${fromJson}];`);
        lines.push(`      delete next[${fromJson}];`);
        lines.push("    }");
      }
    } else if (op.op === "copy") {
      const fromJson = JSON.stringify(op.from);
      const toJson = JSON.stringify(op.to);
      if (op.from.includes(".") || op.to.includes(".")) {
        lines.push(`    const copied_${stepIdx} = getPath(next, ${fromJson});`);
        lines.push(`    if (copied_${stepIdx} !== undefined) {`);
        lines.push(`      setPath(next, ${toJson}, copied_${stepIdx});`);
        lines.push("    }");
      } else {
        lines.push(`    if (${fromJson} in next) {`);
        lines.push(`      next[${toJson}] = next[${fromJson}];`);
        lines.push("    }");
      }
    } else if (op.op === "delete") {
      const pathJson = JSON.stringify(op.path);
      if (op.path.includes(".")) {
        lines.push(`    deletePath(next, ${pathJson});`);
      } else {
        lines.push(`    delete next[${pathJson}];`);
      }
    } else if (op.op === "setDefault") {
      const pathJson = JSON.stringify(op.path);
      const valueJson = JSON.stringify(op.value);
      if (op.path.includes(".")) {
        lines.push(
          `    if (getPath(next, ${pathJson}) === undefined || getPath(next, ${pathJson}) === null) {`,
        );
        lines.push(`      setPath(next, ${pathJson}, ${valueJson});`);
        lines.push("    }");
      } else {
        lines.push(
          `    if (next[${pathJson}] === undefined || next[${pathJson}] === null) {`,
        );
        lines.push(`      next[${pathJson}] = ${valueJson};`);
        lines.push("    }");
      }
    } else if (op.op === "coerce") {
      const pathJson = JSON.stringify(op.path);
      const valVar = `coerced_${stepIdx}`;
      if (op.path.includes(".")) {
        lines.push(`    const ${valVar} = getPath(next, ${pathJson});`);
        lines.push(`    if (${valVar} !== undefined && ${valVar} !== null) {`);
        lines.push(
          `      setPath(next, ${pathJson}, ${renderCoerceExpression(valVar, op.toType)});`,
        );
        lines.push("    }");
      } else {
        lines.push(`    const ${valVar} = next[${pathJson}];`);
        lines.push(`    if (${valVar} !== undefined && ${valVar} !== null) {`);
        lines.push(
          `      next[${pathJson}] = ${renderCoerceExpression(valVar, op.toType)};`,
        );
        lines.push("    }");
      }
    } else if (op.op === "mapEnum") {
      const pathJson = JSON.stringify(op.path);
      const mapVar = `enumMap_${stepIdx}`;
      const valVar = `enumVal_${stepIdx}`;
      lines.push(
        `    const ${mapVar}: Record<string, unknown> = ${JSON.stringify(op.mapping)};`,
      );
      if (op.path.includes(".")) {
        lines.push(`    const ${valVar} = getPath(next, ${pathJson});`);
        lines.push(
          `    if (${valVar} !== undefined && ${valVar} !== null && String(${valVar}) in ${mapVar}) {`,
        );
        lines.push(
          `      setPath(next, ${pathJson}, ${mapVar}[String(${valVar})]);`,
        );
        lines.push("    }");
      } else {
        lines.push(`    const ${valVar} = next[${pathJson}];`);
        lines.push(
          `    if (${valVar} !== undefined && ${valVar} !== null && String(${valVar}) in ${mapVar}) {`,
        );
        lines.push(`      next[${pathJson}] = ${mapVar}[String(${valVar})];`);
        lines.push("    }");
      }
    }
  }

  for (const change of args.complexChanges) {
    lines.push(
      `    // TODO: transform "${change.path}" from ${change.previousType} to ${change.currentType}`,
    );
  }

  lines.push("    return next;");
  lines.push("  },");
  lines.push("};");
  lines.push("");

  return lines.join("\n");
}

function toSafeIdentifier(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function renderMigrationsIndex(args: RenderMigrationsIndexArgs): string {
  const componentTypes = [...args.stepsByComponentType.keys()].sort();
  const imports: string[] = [];
  const entries: string[] = [];

  for (const ct of componentTypes) {
    const steps = args.stepsByComponentType.get(ct) ?? [];
    if (steps.length === 0) {
      continue;
    }
    const sorted = [...steps].sort((a, b) =>
      a.from !== b.from ? a.from - b.from : a.to - b.to,
    );
    const vars: string[] = [];
    for (const step of sorted) {
      const varName = `${toSafeIdentifier(ct)}_v${step.from}_to_v${step.to}`;
      vars.push(varName);
      imports.push(
        `import { migration as ${varName} } from "./${ct}/${step.fileName}";`,
      );
    }
    entries.push(`  ${JSON.stringify(ct)}: [${vars.join(", ")}],`);
  }

  const lines: string[] = [];
  if (imports.length > 0) {
    lines.push(...imports);
    lines.push("");
  }

  lines.push("export interface SettingsMigration {");
  lines.push("  readonly from: number;");
  lines.push("  readonly to: number;");
  lines.push("  readonly up: (");
  lines.push("    settings: Record<string, unknown>,");
  lines.push(
    "  ) => Record<string, unknown> | Promise<Record<string, unknown>>;",
  );
  lines.push("}");
  lines.push("");

  if (entries.length === 0) {
    lines.push(
      "export const migrations: Record<string, readonly SettingsMigration[]> = {};",
    );
  } else {
    lines.push(
      "export const migrations: Record<string, readonly SettingsMigration[]> = {",
    );
    lines.push(...entries);
    lines.push("};");
  }
  lines.push("");

  return lines.join("\n");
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

  // Ambiguous case: 1+ removed fields AND 1+ added fields -> prompt to disambiguate rename vs delete+add.
  if (diff.removed.length > 0 && diff.added.length > 0) {
    if (args.nonInteractive) {
      const removedNames = diff.removed.map((f) => f.path).join(", ");
      const addedNames = diff.added.map((f) => f.path).join(", ");
      throw new CliError(
        `Ambiguous schema change for "${args.componentType}": removed [${removedNames}] and added [${addedNames}]. Re-run "moonrake migrate" interactively to confirm whether fields were renamed.`,
      );
    }
    if (!args.prompt) {
      throw new CliError(
        "Interactive prompt is required to resolve ambiguous schema changes.",
      );
    }

    for (const oldField of diff.removed) {
      for (const newField of diff.added) {
        if (matchedAdded.has(newField.path)) {
          continue;
        }
        const isRename = await confirmPrompt({
          question: `Field '${oldField.path}' was removed and '${newField.path}' was added. Was '${oldField.path}' renamed to '${newField.path}'?`,
          prompt: args.prompt,
        });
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

  // Type changes: primitive -> coerce, complex -> TODO comment in generated TS migration.
  const complexChanges: FieldTypeChange[] = [];
  for (const change of diff.typeChanged) {
    if (!change.isComplex && change.coercibleTarget) {
      operations.push({
        op: "coerce",
        path: change.path,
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
        `Field "${change.path}" changed from ${change.previousType} to ${change.currentType}. Edit src/migrations/${args.componentType}/v${args.fromVersion}_to_v${args.toVersion}.ts to implement the custom transform.`,
      );
    }
  }

  // Enum value replacements: interactively map removed enum values if desired.
  for (const enumChange of diff.enumChanged) {
    if (!args.nonInteractive && args.prompt) {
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

  const code = renderMigrationCode({
    componentType: args.componentType,
    from: args.fromVersion,
    to: args.toVersion,
    operations,
    complexChanges,
  });

  return {
    from: args.fromVersion,
    to: args.toVersion,
    operations,
    complexChanges,
    code,
    summary,
    warnings,
  };
}

export const migrateDiff = {
  extractSchemaFields,
  diffSchemas,
  renderMigrationCode,
  renderMigrationsIndex,
  planMigration,
};
