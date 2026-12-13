import {
  isRecord,
  type JsonObject,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
} from "./types.ts";

export interface SchemaValidationError {
  path: string;
  message: string;
}

export interface ValidateSchemaArgs {
  schema: unknown;
  data: unknown;
  ignoreRequired?: boolean;
}

function getValueType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isValidEmail(value: string): boolean {
  if (/\s/.test(value)) {
    return false;
  }
  const at = value.indexOf("@");
  if (at <= 0 || value.indexOf("@", at + 1) !== -1) {
    return false;
  }
  const domain = value.slice(at + 1);
  return domain.slice(1, -1).includes(".");
}

function checkFormat(value: string, format: string): string | undefined {
  switch (format) {
    case "email":
      return isValidEmail(value) ? undefined : "must be a valid email address";
    case "uri":
    case "url":
      try {
        new URL(value);
        return undefined;
      } catch {
        return "must be a valid URI";
      }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      )
        ? undefined
        : "must be a valid UUID";
    case "date-time":
      return !Number.isNaN(Date.parse(value)) && value.includes("T")
        ? undefined
        : "must be a valid ISO date-time";
    case "hostname":
      return /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/i.test(
        value,
      )
        ? undefined
        : "must be a valid hostname";
    default:
      return undefined;
  }
}

function joinPath(base: string, segment: string): string {
  return base.length === 0 ? segment : `${base}.${segment}`;
}

function validateNode(
  schema: JsonObject,
  value: unknown,
  path: string,
  errors: SchemaValidationError[],
  ignoreRequired: boolean,
): void {
  const fieldLabel = path.length > 0 ? path : "(root)";

  const rawType = schema["type"];
  if (typeof rawType === "string") {
    if (!matchesType(value, rawType)) {
      errors.push({
        path: fieldLabel,
        message: `expected ${rawType}, got ${getValueType(value)}`,
      });
      return;
    }
  } else {
    const typeList = readStringArray(schema, "type");
    if (typeList && typeList.length > 0) {
      const ok = typeList.some((expected) => matchesType(value, expected));
      if (!ok) {
        errors.push({
          path: fieldLabel,
          message: `expected one of [${typeList.join(", ")}], got ${getValueType(value)}`,
        });
        return;
      }
    }
  }

  if (Object.hasOwn(schema, "const")) {
    const constVal = schema["const"];
    if (!deepEqual(value, constVal)) {
      errors.push({
        path: fieldLabel,
        message: `must equal ${JSON.stringify(constVal)}`,
      });
    }
  }

  const rawEnum = schema["enum"];
  if (Array.isArray(rawEnum)) {
    const matched = rawEnum.some((allowed) => deepEqual(value, allowed));
    if (!matched) {
      errors.push({
        path: fieldLabel,
        message: `must be one of ${rawEnum.map((v) => JSON.stringify(v)).join(", ")}`,
      });
    }
  }

  if (typeof value === "string") {
    const minLength = readNumber(schema, "minLength");
    if (minLength !== undefined && value.length < minLength) {
      errors.push({
        path: fieldLabel,
        message: `must be at least ${minLength} character(s) long`,
      });
    }
    const maxLength = readNumber(schema, "maxLength");
    if (maxLength !== undefined && value.length > maxLength) {
      errors.push({
        path: fieldLabel,
        message: `must be at most ${maxLength} character(s) long`,
      });
    }
    const pattern = readString(schema, "pattern");
    if (pattern !== undefined) {
      try {
        const re = new RegExp(pattern);
        if (!re.test(value)) {
          errors.push({
            path: fieldLabel,
            message: `must match pattern /${pattern}/`,
          });
        }
      } catch {
        // Ignore invalid regex patterns from remote schemas.
      }
    }
    const format = readString(schema, "format");
    if (format !== undefined) {
      const formatError = checkFormat(value, format);
      if (formatError) {
        errors.push({ path: fieldLabel, message: formatError });
      }
    }
  }

  if (typeof value === "number") {
    const minimum = readNumber(schema, "minimum");
    if (minimum !== undefined && value < minimum) {
      errors.push({ path: fieldLabel, message: `must be >= ${minimum}` });
    }
    const maximum = readNumber(schema, "maximum");
    if (maximum !== undefined && value > maximum) {
      errors.push({ path: fieldLabel, message: `must be <= ${maximum}` });
    }
    const exclusiveMinimum = readNumber(schema, "exclusiveMinimum");
    if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
      errors.push({
        path: fieldLabel,
        message: `must be > ${exclusiveMinimum}`,
      });
    }
    const exclusiveMaximum = readNumber(schema, "exclusiveMaximum");
    if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
      errors.push({
        path: fieldLabel,
        message: `must be < ${exclusiveMaximum}`,
      });
    }
    const multipleOf = readNumber(schema, "multipleOf");
    if (multipleOf !== undefined && multipleOf > 0) {
      const remainder = Math.abs(value % multipleOf);
      if (remainder > 1e-9 && Math.abs(remainder - multipleOf) > 1e-9) {
        errors.push({
          path: fieldLabel,
          message: `must be a multiple of ${multipleOf}`,
        });
      }
    }
  }

  if (Array.isArray(value)) {
    const minItems = readNumber(schema, "minItems");
    if (minItems !== undefined && value.length < minItems) {
      errors.push({
        path: fieldLabel,
        message: `must contain at least ${minItems} item(s)`,
      });
    }
    const maxItems = readNumber(schema, "maxItems");
    if (maxItems !== undefined && value.length > maxItems) {
      errors.push({
        path: fieldLabel,
        message: `must contain at most ${maxItems} item(s)`,
      });
    }
    if (readBoolean(schema, "uniqueItems") === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({
              path: fieldLabel,
              message: "must not contain duplicate items",
            });
            i = value.length;
            break;
          }
        }
      }
    }
    const itemsSchema = schema["items"];
    if (isRecord(itemsSchema)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(
          itemsSchema,
          value[i],
          `${fieldLabel}[${i}]`,
          errors,
          false,
        );
      }
    }
  }

  if (isRecord(value)) {
    const required = readStringArray(schema, "required");
    if (required && !ignoreRequired) {
      for (const reqKey of required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push({
            path: joinPath(path, reqKey),
            message: "required field is missing",
          });
        }
      }
    }

    const rawProperties = schema["properties"];
    const properties = isRecord(rawProperties) ? rawProperties : undefined;
    const additionalProperties = schema["additionalProperties"];

    for (const [propKey, propVal] of Object.entries(value)) {
      if (propVal === undefined) {
        continue;
      }
      const propPath = joinPath(path, propKey);
      const propSchema = properties ? properties[propKey] : undefined;
      if (isRecord(propSchema)) {
        validateNode(propSchema, propVal, propPath, errors, false);
      } else if (additionalProperties === false) {
        errors.push({
          path: propPath,
          message: "unknown property is not allowed",
        });
      } else if (isRecord(additionalProperties)) {
        validateNode(additionalProperties, propVal, propPath, errors, false);
      }
    }
  }

  const allOf = schema["allOf"];
  if (Array.isArray(allOf)) {
    for (const sub of allOf) {
      if (isRecord(sub)) {
        validateNode(sub, value, path, errors, ignoreRequired);
      }
    }
  }

  const anyOf = schema["anyOf"];
  if (Array.isArray(anyOf) && anyOf.length > 0) {
    const anyMatches = anyOf.some((sub) => {
      if (!isRecord(sub)) {
        return true;
      }
      const subErrors: SchemaValidationError[] = [];
      validateNode(sub, value, path, subErrors, ignoreRequired);
      return subErrors.length === 0;
    });
    if (!anyMatches) {
      errors.push({
        path: fieldLabel,
        message: "does not match any allowed schema variant",
      });
    }
  }

  const oneOf = schema["oneOf"];
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    let matchCount = 0;
    for (const sub of oneOf) {
      if (!isRecord(sub)) {
        matchCount += 1;
        continue;
      }
      const subErrors: SchemaValidationError[] = [];
      validateNode(sub, value, path, subErrors, ignoreRequired);
      if (subErrors.length === 0) {
        matchCount += 1;
      }
    }
    if (matchCount !== 1) {
      errors.push({
        path: fieldLabel,
        message: `must match exactly one schema variant (matched ${matchCount})`,
      });
    }
  }

  const notSchema = schema["not"];
  if (isRecord(notSchema)) {
    const subErrors: SchemaValidationError[] = [];
    validateNode(notSchema, value, path, subErrors, ignoreRequired);
    if (subErrors.length === 0) {
      errors.push({
        path: fieldLabel,
        message: "must not match disallowed schema",
      });
    }
  }
}

export function validateAgainstSchema(
  args: ValidateSchemaArgs,
): SchemaValidationError[] {
  if (!isRecord(args.schema)) {
    return [];
  }
  const errors: SchemaValidationError[] = [];
  validateNode(
    args.schema,
    args.data,
    "",
    errors,
    args.ignoreRequired === true,
  );
  return errors;
}

export function formatValidationErrors(
  errors: readonly SchemaValidationError[],
): string {
  return errors.map((err) => `  - ${err.path}: ${err.message}`).join("\n");
}

export const schemaValidator = {
  validate: validateAgainstSchema,
  formatErrors: formatValidationErrors,
};
