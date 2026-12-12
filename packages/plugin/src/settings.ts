import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StandardTypedV1,
} from "@standard-schema/spec";

export type { StandardJSONSchemaV1, StandardSchemaV1, StandardTypedV1 };

export const JSON_SCHEMA_2020_12 =
  "https://json-schema.org/draft/2020-12/schema";

export type MoonrakeWidget =
  | "text"
  | "textarea"
  | "password"
  | "number"
  | "select"
  | "switch"
  | "checkbox"
  | "code"
  | "json"
  | "key-value"
  | "tags";

export type MoonrakeScope = "project" | "component" | "environment" | "both";

export type MoonrakeCodeLanguage = "sql" | "json" | "text";

export interface MoonrakeSchemaHints {
  readonly widget?: MoonrakeWidget;
  readonly scope?: MoonrakeScope;
  readonly secret?: boolean;
  readonly varRef?: boolean;
  readonly group?: string;
  readonly immutable?: boolean;
  readonly order?: number;
  readonly placeholder?: string;
  readonly unit?: string;
  readonly language?: MoonrakeCodeLanguage;
}

export interface JsonSchemaProperty {
  type?: string | readonly string[];
  title?: string;
  description?: string;
  default?: unknown;
  examples?: readonly unknown[];
  enum?: readonly (string | number | boolean)[];
  const?: string | number | boolean;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  readOnly?: boolean;
  writeOnly?: boolean;
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  items?: JsonSchemaProperty;
  additionalProperties?: boolean | JsonSchemaProperty;
  "x-moonrake"?: MoonrakeSchemaHints;
  [key: string]: unknown;
}

export interface JsonSchemaObject extends JsonSchemaProperty {
  $schema?: string;
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
}

export type StandardSchemaWithJson<
  TInput = unknown,
  TOutput = TInput,
> = StandardSchemaV1<TInput, TOutput> & StandardJSONSchemaV1<TInput, TOutput>;

export type SettingsSchema = StandardSchemaWithJson | JsonSchemaObject;

export type InferSettingsOutput<TSchema> =
  TSchema extends StandardTypedV1<unknown, infer TOutput>
    ? TOutput
    : Record<string, unknown>;

const MOONRAKE_WIDGETS: ReadonlySet<string> = new Set<MoonrakeWidget>([
  "text",
  "textarea",
  "password",
  "number",
  "select",
  "switch",
  "checkbox",
  "code",
  "json",
  "key-value",
  "tags",
]);

const MOONRAKE_SCOPES: ReadonlySet<string> = new Set<MoonrakeScope>([
  "project",
  "component",
  "environment",
  "both",
]);

const MOONRAKE_LANGUAGES: ReadonlySet<string> = new Set<MoonrakeCodeLanguage>([
  "sql",
  "json",
  "text",
]);

const MOONRAKE_HINT_KEYS: ReadonlySet<string> = new Set([
  "group",
  "widget",
  "secret",
  "varRef",
  "scope",
  "unit",
  "placeholder",
  "immutable",
  "language",
  "order",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitiveEnumValue(
  value: unknown,
): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isMoonrakeWidget(value: unknown): value is MoonrakeWidget {
  return typeof value === "string" && MOONRAKE_WIDGETS.has(value);
}

function isMoonrakeScope(value: unknown): value is MoonrakeScope {
  return typeof value === "string" && MOONRAKE_SCOPES.has(value);
}

function isMoonrakeLanguage(value: unknown): value is MoonrakeCodeLanguage {
  return typeof value === "string" && MOONRAKE_LANGUAGES.has(value);
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      result.push(item);
    }
  }
  return result;
}

function extractHints(source: Record<string, unknown>): MoonrakeSchemaHints {
  const hints: {
    widget?: MoonrakeWidget;
    scope?: MoonrakeScope;
    secret?: boolean;
    varRef?: boolean;
    group?: string;
    immutable?: boolean;
    order?: number;
    placeholder?: string;
    unit?: string;
    language?: MoonrakeCodeLanguage;
  } = {};

  if (isMoonrakeWidget(source.widget)) hints.widget = source.widget;
  if (isMoonrakeScope(source.scope)) hints.scope = source.scope;
  if (typeof source.secret === "boolean") hints.secret = source.secret;
  if (typeof source.varRef === "boolean") hints.varRef = source.varRef;
  if (typeof source.group === "string") hints.group = source.group;
  if (typeof source.immutable === "boolean") hints.immutable = source.immutable;
  if (typeof source.order === "number") hints.order = source.order;
  if (typeof source.placeholder === "string") {
    hints.placeholder = source.placeholder;
  }
  if (typeof source.unit === "string") hints.unit = source.unit;
  if (isMoonrakeLanguage(source.language)) hints.language = source.language;

  return hints;
}

function normalizeProperty(
  raw: unknown,
  declarationOrder?: number,
): JsonSchemaProperty {
  if (!isPlainRecord(raw)) {
    return declarationOrder !== undefined
      ? { "x-moonrake": { order: declarationOrder } }
      : {};
  }

  const prop: JsonSchemaProperty = {};
  const topLevelHints = extractHints(raw);
  const existingHints = isPlainRecord(raw["x-moonrake"])
    ? extractHints(raw["x-moonrake"])
    : {};

  for (const [key, value] of Object.entries(raw)) {
    if (key === "x-moonrake" || MOONRAKE_HINT_KEYS.has(key)) {
      continue;
    }

    if (key === "properties" && isPlainRecord(value)) {
      const nested: Record<string, JsonSchemaProperty> = {};
      let childIdx = 0;
      for (const [childKey, childVal] of Object.entries(value)) {
        nested[childKey] = normalizeProperty(childVal, childIdx);
        childIdx += 1;
      }
      prop.properties = nested;
      continue;
    }

    if (key === "items" && isPlainRecord(value)) {
      prop.items = normalizeProperty(value);
      continue;
    }

    if (key === "additionalProperties") {
      if (typeof value === "boolean") {
        prop.additionalProperties = value;
      } else if (isPlainRecord(value)) {
        prop.additionalProperties = normalizeProperty(value);
      }
      continue;
    }

    if (key === "required") {
      const req = toStringArray(value);
      if (req !== undefined) {
        prop.required = req;
      }
      continue;
    }

    if (key === "enum" && Array.isArray(value)) {
      const enumValues: (string | number | boolean)[] = [];
      for (const item of value) {
        if (isPrimitiveEnumValue(item)) {
          enumValues.push(item);
        }
      }
      prop.enum = enumValues;
      continue;
    }

    if (key === "type") {
      if (typeof value === "string") {
        prop.type = value;
      } else {
        const types = toStringArray(value);
        if (types !== undefined) {
          prop.type = types;
        }
      }
      continue;
    }

    prop[key] = value;
  }

  const mergedHints: MoonrakeSchemaHints = {
    ...topLevelHints,
    ...existingHints,
    ...(existingHints.order === undefined &&
    topLevelHints.order === undefined &&
    declarationOrder !== undefined
      ? { order: declarationOrder }
      : {}),
  };

  if (Object.keys(mergedHints).length > 0) {
    prop["x-moonrake"] = mergedHints;
  }

  return prop;
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (!isPlainRecord(value)) return false;
  const std = value["~standard"];
  return (
    isPlainRecord(std) &&
    std.version === 1 &&
    typeof std.validate === "function"
  );
}

export function isStandardJsonSchema(
  value: unknown,
): value is StandardJSONSchemaV1 {
  if (!isPlainRecord(value)) return false;
  const std = value["~standard"];
  if (!isPlainRecord(std) || std.version !== 1) return false;
  const jsonSchema = std.jsonSchema;
  return (
    isPlainRecord(jsonSchema) &&
    typeof jsonSchema.input === "function" &&
    typeof jsonSchema.output === "function"
  );
}

export function compileStandardJsonSchema(
  schema: StandardSchemaV1,
  direction: "input" | "output" = "output",
): Record<string, unknown> | undefined {
  if (!isStandardJsonSchema(schema)) {
    return undefined;
  }
  const compiled =
    direction === "input"
      ? schema["~standard"].jsonSchema.input({ target: "draft-2020-12" })
      : schema["~standard"].jsonSchema.output({ target: "draft-2020-12" });
  return {
    ...compiled,
    $schema:
      typeof compiled.$schema === "string"
        ? compiled.$schema
        : JSON_SCHEMA_2020_12,
  };
}

export function compileSettingsSchema(
  schema: SettingsSchema,
): JsonSchemaObject {
  const raw: Record<string, unknown> = isStandardJsonSchema(schema)
    ? schema["~standard"].jsonSchema.output({ target: "draft-2020-12" })
    : { ...schema };

  const baseProp = normalizeProperty(raw);
  const properties: Record<string, JsonSchemaProperty> = {};

  if (isPlainRecord(raw.properties)) {
    let idx = 0;
    for (const [key, propVal] of Object.entries(raw.properties)) {
      properties[key] = normalizeProperty(propVal, idx);
      idx += 1;
    }
  }

  const jsonSchema: JsonSchemaObject = {
    ...baseProp,
    $schema:
      typeof raw.$schema === "string" ? raw.$schema : JSON_SCHEMA_2020_12,
    type: "object",
    properties,
  };

  if (baseProp.required !== undefined) {
    jsonSchema.required = [...baseProp.required];
  }

  return jsonSchema;
}

export async function validateWithStandardSchema<
  TSchema extends StandardSchemaV1,
>(
  schema: TSchema,
  value: unknown,
): Promise<StandardSchemaV1.Result<StandardSchemaV1.InferOutput<TSchema>>> {
  return await schema["~standard"].validate(value);
}

export function formatStandardIssues(
  issues: readonly StandardSchemaV1.Issue[],
): string {
  if (issues.length === 0) {
    return "Validation failed";
  }
  return issues
    .map((issue) => {
      if (issue.path === undefined || issue.path.length === 0) {
        return issue.message;
      }
      const pathStr = issue.path
        .map((segment) => {
          if (
            typeof segment === "object" &&
            segment !== null &&
            "key" in segment
          ) {
            return String(segment.key);
          }
          return String(segment);
        })
        .join(".");
      return `${pathStr}: ${issue.message}`;
    })
    .join("; ");
}
