import {
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  VariableIcon,
} from "lucide-react";
import type * as React from "react";
import { useCallback, useId, useMemo, useState } from "react";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { CodeEditor } from "./code-editor";
import { Checkbox, MonoChip, Select, Switch } from "./controls";
import { Field, FieldDescription, FieldError, FieldLabel } from "./field";
import { Input } from "./input";
import { Separator } from "./separator";
import { Spinner } from "./spinner";
import { StatusBadge } from "./status-badge";
import { Textarea } from "./textarea";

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
  widget?: MoonrakeWidget;
  scope?: MoonrakeScope;
  secret?: boolean;
  varRef?: boolean;
  group?: string;
  immutable?: boolean;
  order?: number;
  placeholder?: string;
  unit?: string;
  language?: "sql" | "json" | "text";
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
  widget?: MoonrakeWidget;
  scope?: MoonrakeScope;
  secret?: boolean;
  varRef?: boolean;
  group?: string;
  immutable?: boolean;
  order?: number;
  placeholder?: string;
  unit?: string;
  language?: "sql" | "json" | "text";
}

export interface JsonSchemaObject extends JsonSchemaProperty {
  $schema?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
}

export interface SchemaFieldEntry {
  name: string;
  property: JsonSchemaProperty;
  required: boolean;
  group: string;
  order: number;
}

export interface SchemaFieldGroup {
  name: string;
  fields: SchemaFieldEntry[];
}

export interface SchemaFormProps {
  schema: JsonSchemaObject;
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
  onSubmit?: (values: Record<string, unknown>) => void | Promise<void>;
  scope?: "component" | "environment";
  baseValues?: Record<string, unknown>;
  mode?: "create" | "edit";
  errors?: Record<string, string>;
  disabled?: boolean;
  isSubmitting?: boolean;
  submitLabel?: string;
  showSubmit?: boolean;
  dirty?: boolean;
  onReset?: () => void;
  className?: string;
}

function isVarRefValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith("${{") || !trimmed.endsWith("}}")) return false;
  const inner = trimmed.slice(3, -2);
  return inner.trim().length > 0 && !inner.includes("}");
}

function primaryType(prop: JsonSchemaProperty): string | undefined {
  if (typeof prop.type === "string") return prop.type;
  if (Array.isArray(prop.type)) {
    return prop.type.find((t) => t !== "null");
  }
  return undefined;
}

function resolveHints(prop: JsonSchemaProperty): MoonrakeSchemaHints {
  const xm = prop["x-moonrake"];
  return {
    widget: xm?.widget ?? prop.widget,
    scope: xm?.scope ?? prop.scope,
    secret: xm?.secret ?? prop.secret,
    varRef: xm?.varRef ?? prop.varRef,
    group: xm?.group ?? prop.group,
    immutable: xm?.immutable ?? prop.immutable,
    order: xm?.order ?? prop.order,
    placeholder: xm?.placeholder ?? prop.placeholder,
    unit: xm?.unit ?? prop.unit,
    language: xm?.language ?? prop.language,
  };
}

function resolvePlaceholder(prop: JsonSchemaProperty): string | undefined {
  if (Array.isArray(prop.examples) && prop.examples.length > 0) {
    const first = prop.examples[0];
    if (first !== undefined && first !== null) {
      return String(first);
    }
  }
  return resolveHints(prop).placeholder;
}

function resolveWidget(prop: JsonSchemaProperty): MoonrakeWidget {
  const hints = resolveHints(prop);
  if (prop.writeOnly || prop.format === "password") return "password";
  if (hints.widget) return hints.widget;
  if (hints.secret) return "password";
  if (prop.enum && prop.enum.length > 0) return "select";
  const kind = primaryType(prop);
  if (kind === "boolean") return "switch";
  if (kind === "number" || kind === "integer") return "number";
  if (kind === "array") return "tags";
  if (kind === "object") {
    if (prop.additionalProperties) return "key-value";
    return "json";
  }
  return "text";
}

function humanizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface GroupFieldsArgs {
  schema: JsonSchemaObject;
}

function groupFields({ schema }: GroupFieldsArgs): SchemaFieldGroup[] {
  const props = schema.properties ?? {};
  const requiredSet = new Set(schema.required ?? []);
  const entries: SchemaFieldEntry[] = Object.entries(props).map(
    ([name, property], idx) => {
      const hints = resolveHints(property);
      return {
        name,
        property,
        required: requiredSet.has(name),
        group: hints.group ?? "",
        order: hints.order ?? idx,
      };
    },
  );

  entries.sort((a, b) => a.order - b.order);

  const groupsMap = new Map<string, SchemaFieldEntry[]>();
  for (const entry of entries) {
    const existing = groupsMap.get(entry.group);
    if (existing) {
      existing.push(entry);
    } else {
      groupsMap.set(entry.group, [entry]);
    }
  }

  return Array.from(groupsMap.entries()).map(([name, fields]) => ({
    name,
    fields,
  }));
}

export interface GetDefaultValuesArgs {
  schema: JsonSchemaObject;
}

function getDefaultValues({
  schema,
}: GetDefaultValuesArgs): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const props = schema.properties ?? {};
  for (const [key, prop] of Object.entries(props)) {
    if (prop.default !== undefined) {
      result[key] = prop.default;
    } else if (prop.const !== undefined) {
      result[key] = prop.const;
    }
  }
  return result;
}

export interface ValidateSchemaArgs {
  schema: JsonSchemaObject;
  values: Record<string, unknown>;
  baseValues?: Record<string, unknown>;
}

function validateSchema({
  schema,
  values,
  baseValues,
}: ValidateSchemaArgs): Record<string, string> {
  const errors: Record<string, string> = {};
  const props = schema.properties ?? {};
  const requiredSet = new Set(schema.required ?? []);

  for (const [key, prop] of Object.entries(props)) {
    const hasOwn = Object.hasOwn(values, key);
    const val = hasOwn ? values[key] : baseValues?.[key];
    const hints = resolveHints(prop);
    const kind = primaryType(prop);

    const isEmpty =
      val === undefined ||
      val === null ||
      (typeof val === "string" && val.trim() === "");

    if (requiredSet.has(key) && isEmpty) {
      errors[key] = `${prop.title ?? humanizeKey(key)} is required`;
      continue;
    }

    if (isEmpty) continue;

    if (hints?.varRef && isVarRefValue(val)) {
      continue;
    }

    if (prop.enum && prop.enum.length > 0) {
      const matched = prop.enum.some((item) => item === val);
      if (!matched) {
        errors[key] = "Value must be one of the allowed options";
        continue;
      }
    }

    if (kind === "string" && typeof val === "string") {
      if (prop.minLength !== undefined && val.length < prop.minLength) {
        errors[key] = `Must be at least ${prop.minLength} characters`;
        continue;
      }
      if (prop.maxLength !== undefined && val.length > prop.maxLength) {
        errors[key] = `Must be at most ${prop.maxLength} characters`;
        continue;
      }
      if (prop.pattern) {
        try {
          const re = new RegExp(prop.pattern);
          if (!re.test(val)) {
            errors[key] = `Must match pattern ${prop.pattern}`;
            continue;
          }
        } catch {
          // ignore invalid regex in schema
        }
      }
    }

    if (kind === "number" || kind === "integer") {
      const num =
        typeof val === "number"
          ? val
          : typeof val === "string"
            ? Number(val)
            : Number.NaN;
      if (Number.isNaN(num)) {
        errors[key] = "Must be a valid number";
        continue;
      }
      if (kind === "integer" && !Number.isInteger(num)) {
        errors[key] = "Must be a whole number";
        continue;
      }
      if (prop.minimum !== undefined && num < prop.minimum) {
        errors[key] = `Must be at least ${prop.minimum}`;
        continue;
      }
      if (prop.exclusiveMinimum !== undefined && num <= prop.exclusiveMinimum) {
        errors[key] = `Must be greater than ${prop.exclusiveMinimum}`;
        continue;
      }
      if (prop.maximum !== undefined && num > prop.maximum) {
        errors[key] = `Must be at most ${prop.maximum}`;
        continue;
      }
      if (prop.exclusiveMaximum !== undefined && num >= prop.exclusiveMaximum) {
        errors[key] = `Must be less than ${prop.exclusiveMaximum}`;
        continue;
      }
    }

    const widget = resolveWidget(prop);
    if (widget === "json" && typeof val === "string") {
      try {
        JSON.parse(val);
      } catch {
        errors[key] = "Must be valid JSON";
      }
    }
  }

  return errors;
}

function KeyValueEditor({
  value,
  onChange,
  disabled,
}: {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  disabled?: boolean;
}) {
  const pairs = Object.entries(value);
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");

  const addPair = () => {
    const trimmed = newKey.trim();
    if (!trimmed) return;
    onChange({ ...value, [trimmed]: newVal });
    setNewKey("");
    setNewVal("");
  };

  const updateVal = (k: string, v: string) => {
    onChange({ ...value, [k]: v });
  };

  const removePair = (k: string) => {
    const next = { ...value };
    delete next[k];
    onChange(next);
  };

  return (
    <div className="space-y-1.5">
      {pairs.map(([k, v]) => (
        <div key={k} className="flex items-center gap-1.5">
          <Input
            value={k}
            readOnly
            disabled={disabled}
            className="w-2/5 font-mono text-xs"
          />
          <Input
            value={v}
            disabled={disabled}
            onChange={(e) => updateVal(k, e.target.value)}
            className="flex-1 font-mono text-xs"
          />
          <Button
            variant="ghost"
            size="icon-xs"
            isDisabled={disabled}
            aria-label={`Remove ${k}`}
            onPress={() => removePair(k)}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        </div>
      ))}
      {!disabled && (
        <div className="flex items-center gap-1.5">
          <Input
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            placeholder="KEY"
            className="w-2/5 font-mono text-xs"
          />
          <Input
            value={newVal}
            onChange={(e) => setNewVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addPair();
              }
            }}
            placeholder="value"
            className="flex-1 font-mono text-xs"
          />
          <Button
            variant="outline"
            size="icon-xs"
            isDisabled={!newKey.trim()}
            aria-label="Add entry"
            onPress={addPair}
          >
            <PlusIcon className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

function TagsEditor({
  value,
  onChange,
  disabled,
  placeholder = "Add item and press Enter",
}: {
  value: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState("");

  const addItem = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!value.includes(trimmed)) {
      onChange([...value, trimmed]);
    }
    setDraft("");
  };

  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((item) => (
            <span
              key={item}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground"
            >
              {item}
              {!disabled && (
                <button
                  type="button"
                  onClick={() => onChange(value.filter((x) => x !== item))}
                  aria-label={`Remove ${item}`}
                  className="cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {!disabled && (
        <div className="flex items-center gap-1.5">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addItem();
              }
            }}
            placeholder={placeholder}
            className="flex-1 text-xs"
          />
          <Button
            variant="outline"
            size="sm"
            isDisabled={!draft.trim()}
            onPress={addItem}
          >
            <PlusIcon className="size-3.5" />
            Add
          </Button>
        </div>
      )}
    </div>
  );
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = v === undefined || v === null ? "" : String(v);
  }
  return out;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

function SchemaForm({
  schema,
  values,
  onChange,
  onSubmit,
  scope = "component",
  baseValues,
  mode = "create",
  errors: externalErrors,
  disabled = false,
  isSubmitting = false,
  submitLabel = "Save",
  showSubmit = Boolean(onSubmit),
  dirty,
  onReset,
  className,
}: SchemaFormProps) {
  const formId = useId();
  const [revealedSecrets, setRevealedSecrets] = useState<Set<string>>(
    () => new Set(),
  );
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({});

  const groups = useMemo(() => groupFields({ schema }), [schema]);

  const mergedErrors = useMemo(
    () => ({ ...validationErrors, ...externalErrors }),
    [externalErrors, validationErrors],
  );

  const setFieldValue = useCallback(
    (key: string, nextValue: unknown) => {
      onChange({ ...values, [key]: nextValue });
      setValidationErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    },
    [onChange, values],
  );

  const resetOverride = useCallback(
    (key: string) => {
      const next = { ...values };
      delete next[key];
      onChange(next);
    },
    [onChange, values],
  );

  const enableOverride = useCallback(
    (key: string, prop: JsonSchemaProperty) => {
      const fallback = baseValues?.[key] ?? prop.default ?? "";
      onChange({ ...values, [key]: fallback });
    },
    [baseValues, onChange, values],
  );

  const toggleReveal = useCallback((key: string) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const errs = validateSchema({ schema, values, baseValues });
    setValidationErrors(errs);
    if (Object.keys(errs).length > 0) return;
    void onSubmit?.(values);
  };

  return (
    <form
      data-slot="schema-form"
      onSubmit={handleSubmit}
      className={cn("flex flex-col gap-6", className)}
      noValidate
    >
      {groups.map((group, gIdx) => (
        <div
          key={group.name || `group-${gIdx}`}
          className="flex flex-col gap-4"
        >
          {group.name && (
            <div className="space-y-2.5">
              {gIdx > 0 && <Separator />}
              <h3 className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                {group.name}
              </h3>
            </div>
          )}

          <div className="flex flex-col gap-4">
            {group.fields.map((entry) => {
              const { name, property, required } = entry;
              const hints = resolveHints(property);
              const widget = resolveWidget(property);
              const label = property.title ?? humanizeKey(name);
              const placeholder = resolvePlaceholder(property);
              const isSecret = Boolean(
                property.writeOnly ||
                  property.format === "password" ||
                  hints.secret,
              );
              const fieldError = mergedErrors[name];

              const isServiceOnlyInEnv =
                scope === "environment" &&
                (hints.scope === "component" || hints.scope === "project");
              const isImmutableLocked =
                Boolean(property.readOnly) ||
                (mode === "edit" && Boolean(hints.immutable));
              const isEnvOverrideMode =
                scope === "environment" &&
                baseValues !== undefined &&
                !isServiceOnlyInEnv;
              const isOverridden =
                isEnvOverrideMode && Object.hasOwn(values, name);

              const effectiveValue = Object.hasOwn(values, name)
                ? values[name]
                : baseValues?.[name] !== undefined
                  ? baseValues[name]
                  : property.default;

              const fieldDisabled =
                disabled ||
                isSubmitting ||
                Boolean(property.readOnly) ||
                isServiceOnlyInEnv ||
                isImmutableLocked ||
                (isEnvOverrideMode && !isOverridden);

              const inputId = `${formId}-schema-field-${name}`;

              return (
                <Field
                  key={name}
                  data-invalid={fieldError ? "true" : undefined}
                  data-disabled={fieldDisabled ? "true" : undefined}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel
                      htmlFor={inputId}
                      className="text-xs font-medium"
                    >
                      <span>{label}</span>
                      {required && (
                        <span className="text-severity-critical-text">*</span>
                      )}
                      {isImmutableLocked && (
                        <span
                          title="Immutable after creation"
                          className="inline-flex items-center gap-1 text-[11px] font-normal text-muted-foreground"
                        >
                          <LockIcon className="size-3" />
                          Immutable
                        </span>
                      )}
                    </FieldLabel>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {isSecret && <MonoChip tone="warning">Secret</MonoChip>}
                      {hints.varRef && (
                        <MonoChip tone="muted">
                          <VariableIcon className="size-2.5" />
                          {"${{ ref }}"}
                        </MonoChip>
                      )}
                      {isServiceOnlyInEnv && (
                        <MonoChip tone="muted">component scope</MonoChip>
                      )}
                      {isEnvOverrideMode &&
                        (isOverridden ? (
                          <>
                            <StatusBadge tone="info" size="sm">
                              Overridden
                            </StatusBadge>
                            <button
                              type="button"
                              disabled={disabled || isSubmitting}
                              onClick={() => resetOverride(name)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                            >
                              <RotateCcwIcon className="size-3" />
                              Reset
                            </button>
                          </>
                        ) : (
                          <>
                            <StatusBadge tone="neutral" size="sm">
                              Inherited
                            </StatusBadge>
                            <button
                              type="button"
                              disabled={
                                disabled || isSubmitting || isImmutableLocked
                              }
                              onClick={() => enableOverride(name, property)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
                            >
                              Override
                            </button>
                          </>
                        ))}
                    </div>
                  </div>

                  {widget === "switch" ? (
                    <Switch
                      id={inputId}
                      checked={Boolean(effectiveValue)}
                      disabled={fieldDisabled}
                      onChange={(e) => setFieldValue(name, e.target.checked)}
                      label={
                        <span className="text-xs font-normal text-muted-foreground">
                          {effectiveValue ? "Enabled" : "Disabled"}
                        </span>
                      }
                    />
                  ) : widget === "checkbox" ? (
                    <Checkbox
                      id={inputId}
                      checked={Boolean(effectiveValue)}
                      disabled={fieldDisabled}
                      onChange={(e) => setFieldValue(name, e.target.checked)}
                      label={
                        <span className="text-xs font-normal text-muted-foreground">
                          {effectiveValue ? "Enabled" : "Disabled"}
                        </span>
                      }
                    />
                  ) : widget === "select" && property.enum ? (
                    <Select
                      id={inputId}
                      selectSize="sm"
                      value={
                        effectiveValue === undefined || effectiveValue === null
                          ? ""
                          : String(effectiveValue)
                      }
                      disabled={fieldDisabled}
                      aria-invalid={fieldError ? "true" : undefined}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const matched = property.enum?.find(
                          (item) => String(item) === raw,
                        );
                        setFieldValue(
                          name,
                          matched !== undefined ? matched : raw,
                        );
                      }}
                    >
                      {!required && <option value="">Select...</option>}
                      {property.enum.map((opt) => (
                        <option key={String(opt)} value={String(opt)}>
                          {String(opt)}
                        </option>
                      ))}
                    </Select>
                  ) : widget === "textarea" ? (
                    <Textarea
                      id={inputId}
                      value={
                        effectiveValue === undefined || effectiveValue === null
                          ? ""
                          : String(effectiveValue)
                      }
                      disabled={fieldDisabled}
                      placeholder={placeholder}
                      aria-invalid={fieldError ? "true" : undefined}
                      onChange={(e) => setFieldValue(name, e.target.value)}
                    />
                  ) : widget === "password" ? (
                    <div className="relative flex items-center">
                      <Input
                        id={inputId}
                        inputSize="sm"
                        type={revealedSecrets.has(name) ? "text" : "password"}
                        value={
                          effectiveValue === undefined ||
                          effectiveValue === null
                            ? ""
                            : String(effectiveValue)
                        }
                        disabled={fieldDisabled}
                        placeholder={placeholder}
                        aria-invalid={fieldError ? "true" : undefined}
                        onChange={(e) => setFieldValue(name, e.target.value)}
                        className="pr-9 font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => toggleReveal(name)}
                        aria-label={
                          revealedSecrets.has(name)
                            ? "Hide secret"
                            : "Reveal secret"
                        }
                        className="absolute right-2 inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                      >
                        {revealedSecrets.has(name) ? (
                          <EyeOffIcon className="size-3.5" />
                        ) : (
                          <EyeIcon className="size-3.5" />
                        )}
                      </button>
                    </div>
                  ) : widget === "number" ? (
                    <div className="flex items-center">
                      <Input
                        id={inputId}
                        inputSize="sm"
                        type={hints.varRef ? "text" : "number"}
                        inputMode={hints.varRef ? "text" : "decimal"}
                        min={property.minimum}
                        max={property.maximum}
                        step={primaryType(property) === "integer" ? 1 : "any"}
                        value={
                          effectiveValue === undefined ||
                          effectiveValue === null
                            ? ""
                            : String(effectiveValue)
                        }
                        disabled={fieldDisabled}
                        placeholder={placeholder}
                        aria-invalid={fieldError ? "true" : undefined}
                        onChange={(e) => {
                          const raw = e.target.value;
                          if (raw === "") {
                            setFieldValue(name, undefined);
                            return;
                          }
                          if (hints.varRef && raw.includes("${{")) {
                            setFieldValue(name, raw);
                            return;
                          }
                          const parsed = Number(raw);
                          setFieldValue(
                            name,
                            Number.isNaN(parsed) ? raw : parsed,
                          );
                        }}
                        className={cn(
                          "font-mono",
                          hints.unit && "rounded-r-none border-r-0",
                        )}
                      />
                      {hints.unit && (
                        <span className="inline-flex h-8 shrink-0 items-center rounded-r-md border border-input bg-surface px-2.5 font-mono text-xs text-muted-foreground">
                          {hints.unit}
                        </span>
                      )}
                    </div>
                  ) : widget === "code" || widget === "json" ? (
                    <CodeEditor
                      value={
                        typeof effectiveValue === "string"
                          ? effectiveValue
                          : effectiveValue !== undefined
                            ? JSON.stringify(effectiveValue, null, 2)
                            : ""
                      }
                      onChange={(next) => setFieldValue(name, next)}
                      language={
                        hints.language ?? (widget === "json" ? "json" : "text")
                      }
                      readOnly={fieldDisabled}
                      placeholder={placeholder}
                      minHeight={110}
                      maxHeight={260}
                      ariaLabel={label}
                    />
                  ) : widget === "key-value" ? (
                    <KeyValueEditor
                      value={toStringRecord(effectiveValue)}
                      onChange={(next) => setFieldValue(name, next)}
                      disabled={fieldDisabled}
                    />
                  ) : widget === "tags" ? (
                    <TagsEditor
                      value={toStringArray(effectiveValue)}
                      onChange={(next) => setFieldValue(name, next)}
                      disabled={fieldDisabled}
                      placeholder={placeholder}
                    />
                  ) : (
                    <Input
                      id={inputId}
                      inputSize="sm"
                      type="text"
                      value={
                        effectiveValue === undefined || effectiveValue === null
                          ? ""
                          : String(effectiveValue)
                      }
                      disabled={fieldDisabled}
                      placeholder={placeholder}
                      aria-invalid={fieldError ? "true" : undefined}
                      onChange={(e) => setFieldValue(name, e.target.value)}
                      className={hints.varRef ? "font-mono" : undefined}
                    />
                  )}

                  {property.description && (
                    <FieldDescription className="text-xs">
                      {property.description}
                    </FieldDescription>
                  )}
                  {fieldError && <FieldError>{fieldError}</FieldError>}
                </Field>
              );
            })}
          </div>
        </div>
      ))}

      {showSubmit && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3.5">
          <div className="text-xs text-muted-foreground">
            {dirty === true && (
              <span className="inline-flex items-center gap-1.5 text-foreground/80">
                <span className="size-1.5 rounded-full bg-primary" />
                Unsaved changes
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {onReset && dirty === true && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                isDisabled={disabled || isSubmitting}
                onPress={onReset}
              >
                Discard
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              isDisabled={disabled || isSubmitting || dirty === false}
            >
              {isSubmitting && <Spinner className="size-3.5" />}
              {submitLabel}
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}

export const schemaForm = {
  validate: validateSchema,
  getDefaultValues,
  groupFields,
};

export { SchemaForm };
