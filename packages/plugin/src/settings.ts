import { z } from "zod";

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
  readonly language?: "sql" | "json" | "text";
}

export interface JsonSchemaProperty {
  type?: string | readonly string[];
  title?: string;
  description?: string;
  default?: unknown;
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
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  items?: JsonSchemaProperty;
  additionalProperties?: boolean | JsonSchemaProperty;
  "x-moonrake"?: MoonrakeSchemaHints;
  [key: string]: unknown;
}

export interface JsonSchemaObject extends JsonSchemaProperty {
  $schema: string;
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
}

export type SettingsUiMeta<TShape extends z.ZodRawShape> = Partial<
  Record<Extract<keyof TShape, string>, MoonrakeSchemaHints>
>;

export interface AnySettingsDefinition {
  readonly schema: z.core.$ZodType;
  readonly uiMeta: Readonly<Record<string, MoonrakeSchemaHints | undefined>>;
  readonly jsonSchema: JsonSchemaObject;
}

export interface SettingsDefinition<
  TShape extends z.ZodRawShape = z.ZodRawShape,
> extends AnySettingsDefinition {
  readonly schema: z.ZodObject<TShape>;
  readonly uiMeta: Readonly<SettingsUiMeta<TShape>>;
}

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

function toJsonSchemaProperty(raw: unknown): JsonSchemaProperty {
  if (!isPlainRecord(raw)) {
    return {};
  }

  const prop: JsonSchemaProperty = {};

  for (const [key, value] of Object.entries(raw)) {
    if (key === "properties" && isPlainRecord(value)) {
      const nested: Record<string, JsonSchemaProperty> = {};
      for (const [childKey, childVal] of Object.entries(value)) {
        nested[childKey] = toJsonSchemaProperty(childVal);
      }
      prop.properties = nested;
      continue;
    }

    if (key === "items" && isPlainRecord(value)) {
      prop.items = toJsonSchemaProperty(value);
      continue;
    }

    if (key === "additionalProperties") {
      if (typeof value === "boolean") {
        prop.additionalProperties = value;
      } else if (isPlainRecord(value)) {
        prop.additionalProperties = toJsonSchemaProperty(value);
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

  return prop;
}

function mergeMoonrakeHints(
  existing: unknown,
  added: MoonrakeSchemaHints,
): MoonrakeSchemaHints {
  if (!isPlainRecord(existing)) {
    return { ...added };
  }
  return {
    ...existing,
    ...added,
  };
}

export function compileZodSchema(
  schema: z.core.$ZodType,
): Record<string, unknown> {
  const compiled = z.toJSONSchema(schema, {
    target: "draft-2020-12",
  });
  return {
    ...compiled,
    $schema:
      typeof compiled.$schema === "string"
        ? compiled.$schema
        : JSON_SCHEMA_2020_12,
  };
}

export function defineSettings<TShape extends z.ZodRawShape>(
  schema: z.ZodObject<TShape>,
  uiMeta?: SettingsUiMeta<TShape>,
): SettingsDefinition<TShape> {
  const raw = compileZodSchema(schema);
  const baseProp = toJsonSchemaProperty(raw);
  const properties: Record<string, JsonSchemaProperty> = {
    ...(baseProp.properties ?? {}),
  };

  const normalizedMeta: SettingsUiMeta<TShape> = {};

  if (uiMeta !== undefined) {
    for (const [fieldName, hints] of Object.entries(uiMeta)) {
      if (hints === undefined) continue;
      const existingProp = properties[fieldName];
      if (existingProp === undefined) {
        throw new Error(
          `Unknown settings field "${fieldName}" in uiMeta: field does not exist on schema`,
        );
      }
      const mergedHints = mergeMoonrakeHints(existingProp["x-moonrake"], hints);
      properties[fieldName] = {
        ...existingProp,
        "x-moonrake": mergedHints,
      };
    }
    Object.assign(normalizedMeta, uiMeta);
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

  return {
    schema,
    uiMeta: normalizedMeta,
    jsonSchema,
  };
}
