import { randomBytes } from "node:crypto";
import type {
  OutputDefinition,
  WorkloadArg,
  WorkloadProbe,
  WorkloadSecretSpec,
  WorkloadSpec,
} from "./define.js";
import type { CoreResourceSpec } from "./provision.js";

const ALPHANUMERIC_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const DEFAULT_SECRET_LENGTH = 32;

export interface RenderedPort {
  readonly name: string;
  readonly port: number;
  readonly protocol: "TCP" | "UDP";
}

export interface RenderedFile {
  readonly path: string;
  readonly content: string;
  readonly secret: boolean;
}

export interface RenderedVolume {
  readonly name: string;
  readonly mountPath: string;
  readonly size: string;
}

export interface RenderedResources {
  readonly cpu?: string;
  readonly memory?: string;
  readonly cpuLimit?: string;
  readonly memoryLimit?: string;
}

export interface RenderedProbe {
  readonly httpGet?: {
    readonly path: string;
    readonly port: number;
  };
  readonly tcpSocket?: {
    readonly port: number;
  };
  readonly exec?: readonly string[];
  readonly initialDelaySeconds?: number;
  readonly periodSeconds?: number;
}

export interface RenderedRoute {
  readonly host: string;
  readonly port: number;
  readonly pathPrefix: string;
  readonly url: string;
}

export interface RenderedWorkload {
  readonly kind: "stateless" | "stateful";
  readonly image: string;
  readonly replicas: number;
  readonly command: readonly string[];
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly inheritEnvVars: boolean;
  readonly ports: readonly RenderedPort[];
  readonly files: readonly RenderedFile[];
  readonly volumes: readonly RenderedVolume[];
  readonly resources: RenderedResources;
  readonly probes: {
    readonly readiness?: RenderedProbe;
    readonly liveness?: RenderedProbe;
  };
  readonly route?: RenderedRoute;
}

export interface RenderWorkloadArgs {
  readonly workload?: WorkloadSpec;
  readonly resource?: CoreResourceSpec;
  readonly outputs: readonly OutputDefinition[];
  readonly settings: Readonly<Record<string, unknown>>;
  readonly knownSettingsKeys?: ReadonlySet<string>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly instance?: string;
  readonly component?: string;
  readonly environment?: string;
  readonly project?: string;
  readonly namespace?: string;
  readonly serviceHost?: string;
  readonly servicePorts?: Readonly<Record<string, number>>;
  readonly routeScheme?: "http" | "https";
}

export interface RenderWorkloadResult {
  readonly workload: RenderedWorkload;
  readonly outputs: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toTemplateString(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (typeof value === "number") {
    return value !== 0 && !Number.isNaN(value);
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isPlainRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
}

function isJqTruthy(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (typeof value === "number") {
    return value !== 0 && !Number.isNaN(value);
  }
  return true;
}

// ============================================================================
// Secret generation (matches packages/core/workload/render.go)
// ============================================================================

function randomFromAlphabet(alphabet: string, length: number): string {
  const alphaLen = alphabet.length;
  const limit = 256 - (256 % alphaLen);
  let out = "";
  while (out.length < length) {
    const buf = randomBytes(Math.max(length * 2, 16));
    for (const byte of buf) {
      if (byte >= limit) {
        continue;
      }
      out += alphabet[byte % alphaLen] ?? "";
      if (out.length === length) {
        break;
      }
    }
  }
  return out;
}

export function generateSecretValue(spec: WorkloadSecretSpec): string {
  const length =
    spec.length !== undefined && spec.length > 0
      ? spec.length
      : DEFAULT_SECRET_LENGTH;
  switch (spec.generate) {
    case "alphanumeric":
      return randomFromAlphabet(ALPHANUMERIC_ALPHABET, length);
    case "hex": {
      const byteLen = Math.ceil(length / 2);
      return randomBytes(byteLen).toString("hex").slice(0, length);
    }
    case "base64": {
      const byteLen = Math.ceil((length * 3) / 4) + 2;
      return randomBytes(byteLen).toString("base64url").slice(0, length);
    }
  }
}

// ============================================================================
// Built-in Go template helpers (exact parity with render.go)
// ============================================================================

function pgToJdbc(raw: unknown): string {
  const s = toTemplateString(raw).trim();
  if (s.length === 0) {
    return "";
  }
  if (s.startsWith("jdbc:")) {
    return s;
  }
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return "";
  }
  if (parsed.host.length === 0) {
    return "";
  }
  return `jdbc:postgresql://${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function pgUser(raw: unknown): string {
  const s = toTemplateString(raw).trim();
  if (s.length === 0) {
    return "";
  }
  try {
    const parsed = new URL(s);
    return decodeURIComponent(parsed.username);
  } catch {
    return "";
  }
}

function pgPassword(raw: unknown): string {
  const s = toTemplateString(raw).trim();
  if (s.length === 0) {
    return "";
  }
  try {
    const parsed = new URL(s);
    return decodeURIComponent(parsed.password);
  } catch {
    return "";
  }
}

function imageRef(imageArg: unknown, tagArg: unknown): string {
  const img = toTemplateString(imageArg).trim();
  const tag = toTemplateString(tagArg).trim();
  if (img.length === 0) {
    return "";
  }
  if (tag.length === 0) {
    return img;
  }
  if (img.includes("@")) {
    return img;
  }
  const lastSlash = img.lastIndexOf("/");
  const tail = img.slice(lastSlash + 1);
  if (tail.includes(":")) {
    return img;
  }
  if (tag.startsWith("@")) {
    return `${img}${tag}`;
  }
  return `${img}:${tag}`;
}

function defaultValue(def: unknown, val: unknown): unknown {
  if (val === null || val === undefined) {
    return def;
  }
  if (typeof val === "string" && val.length === 0) {
    return def;
  }
  return val;
}

type TemplateHelperFn = (...args: unknown[]) => unknown;

const TEMPLATE_FUNCS: Readonly<Record<string, TemplateHelperFn>> = {
  pgToJdbc: (v) => pgToJdbc(v),
  pgUser: (v) => pgUser(v),
  pgPassword: (v) => pgPassword(v),
  imageRef: (img, tag) => imageRef(img, tag),
  trim: (v) => toTemplateString(v).trim(),
  lower: (v) => toTemplateString(v).toLowerCase(),
  upper: (v) => toTemplateString(v).toUpperCase(),
  default: (def, val) => defaultValue(def, val),
  json: (v) => JSON.stringify(v),
  not: (v) => !isTruthy(v),
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  and: (...args) => {
    let last: unknown = true;
    for (const a of args) {
      if (!isTruthy(a)) {
        return a;
      }
      last = a;
    }
    return last;
  },
  or: (...args) => {
    let last: unknown = false;
    for (const a of args) {
      if (isTruthy(a)) {
        return a;
      }
      last = a;
    }
    return last;
  },
  index: (target, key) => {
    if (isPlainRecord(target)) {
      const k = toTemplateString(key);
      if (!(k in target)) {
        throw new Error(`Unknown key "${k}" in index lookup`);
      }
      return target[k];
    }
    if (Array.isArray(target) && typeof key === "number") {
      return target[key];
    }
    return undefined;
  },
};

// ============================================================================
// gojq `when` expression evaluator (strict — catches missing leading `.`)
// ============================================================================

type JqToken =
  | { readonly kind: "lparen" }
  | { readonly kind: "rparen" }
  | { readonly kind: "lbracket" }
  | { readonly kind: "rbracket" }
  | { readonly kind: "dot" }
  | { readonly kind: "pipe" }
  | { readonly kind: "alt" }
  | {
      readonly kind: "cmp";
      readonly op: "==" | "!=" | "<=" | ">=" | "<" | ">";
    }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "ident"; readonly value: string };

function tokenizeJq(expr: string): JqToken[] {
  const tokens: JqToken[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (ch === undefined) {
      break;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === "[") {
      tokens.push({ kind: "lbracket" });
      i += 1;
      continue;
    }
    if (ch === "]") {
      tokens.push({ kind: "rbracket" });
      i += 1;
      continue;
    }
    if (ch === ".") {
      tokens.push({ kind: "dot" });
      i += 1;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "pipe" });
      i += 1;
      continue;
    }
    if (ch === "/" && expr[i + 1] === "/") {
      tokens.push({ kind: "alt" });
      i += 2;
      continue;
    }
    if (
      (ch === "=" || ch === "!" || ch === "<" || ch === ">") &&
      expr[i + 1] === "="
    ) {
      const two = expr.slice(i, i + 2);
      if (two === "==" || two === "!=" || two === "<=" || two === ">=") {
        tokens.push({ kind: "cmp", op: two });
        i += 2;
        continue;
      }
    }
    if (ch === "<" || ch === ">") {
      tokens.push({ kind: "cmp", op: ch });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let str = "";
      let closed = false;
      while (i < expr.length) {
        const c = expr[i];
        if (c === undefined) {
          break;
        }
        if (c === "\\") {
          const next = expr[i + 1];
          if (next === undefined) {
            break;
          }
          if (next === "n") str += "\n";
          else if (next === "t") str += "\t";
          else if (next === "r") str += "\r";
          else str += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) {
        throw new Error(
          `Invalid when expression ${JSON.stringify(expr)}: unterminated string literal`,
        );
      }
      tokens.push({ kind: "string", value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(expr.charAt(i + 1)))) {
      let end = i + 1;
      while (end < expr.length && /[0-9.]/.test(expr.charAt(end))) {
        end += 1;
      }
      const raw = expr.slice(i, end);
      const num = Number(raw);
      if (Number.isNaN(num)) {
        throw new Error(
          `Invalid when expression ${JSON.stringify(expr)}: invalid number "${raw}"`,
        );
      }
      tokens.push({ kind: "number", value: num });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[A-Za-z0-9_-]/.test(expr.charAt(end))) {
        end += 1;
      }
      tokens.push({ kind: "ident", value: expr.slice(i, end) });
      i = end;
      continue;
    }
    throw new Error(
      `Invalid when expression ${JSON.stringify(expr)}: unexpected character "${ch}"`,
    );
  }

  return tokens;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if ((a === null || a === undefined) && (b === null || b === undefined)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]))
    );
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((k) => k in b && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

export function evalWhen(
  expr: string | undefined,
  settings: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): boolean {
  if (expr === undefined || expr.trim().length === 0) {
    return true;
  }

  const tokens = tokenizeJq(expr);
  let pos = 0;

  const peek = (): JqToken | undefined => tokens[pos];
  const next = (): JqToken | undefined => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  const parsePipe = (current: unknown): unknown => {
    let val = parseOr(current);
    while (peek()?.kind === "pipe") {
      next();
      const fnTok = peek();
      if (fnTok?.kind === "ident" && fnTok.value === "not") {
        next();
        val = !isJqTruthy(val);
      } else if (fnTok?.kind === "ident" && fnTok.value === "length") {
        next();
        if (typeof val === "string" || Array.isArray(val)) {
          val = val.length;
        } else if (isPlainRecord(val)) {
          val = Object.keys(val).length;
        } else if (val === null || val === undefined) {
          val = 0;
        } else {
          throw new Error(
            `Invalid when expression ${JSON.stringify(expr)}: cannot take length of ${typeof val}`,
          );
        }
      } else {
        val = parseOr(val);
      }
    }
    return val;
  };

  const parseOr = (current: unknown): unknown => {
    let left = parseAnd(current);
    while (true) {
      const tok = peek();
      if (tok?.kind !== "ident" || tok.value !== "or") {
        break;
      }
      next();
      const right = parseAnd(current);
      left = isJqTruthy(left) || isJqTruthy(right);
    }
    return left;
  };

  const parseAnd = (current: unknown): unknown => {
    let left = parseComparison(current);
    while (true) {
      const tok = peek();
      if (tok?.kind !== "ident" || tok.value !== "and") {
        break;
      }
      next();
      const right = parseComparison(current);
      left = isJqTruthy(left) && isJqTruthy(right);
    }
    return left;
  };

  const parseComparison = (current: unknown): unknown => {
    const left = parseAlt(current);
    const tok = peek();
    if (tok?.kind !== "cmp") {
      return left;
    }
    next();
    const right = parseAlt(current);
    switch (tok.op) {
      case "==":
        return deepEqual(left, right);
      case "!=":
        return !deepEqual(left, right);
      case "<":
        return Number(left) < Number(right);
      case "<=":
        return Number(left) <= Number(right);
      case ">":
        return Number(left) > Number(right);
      case ">=":
        return Number(left) >= Number(right);
    }
  };

  const parseAlt = (current: unknown): unknown => {
    let left = parseUnary(current);
    while (peek()?.kind === "alt") {
      next();
      const right = parseUnary(current);
      if (left === null || left === undefined || left === false) {
        left = right;
      }
    }
    return left;
  };

  const parseUnary = (current: unknown): unknown => {
    const tok = peek();
    if (tok?.kind === "ident" && tok.value === "not") {
      next();
      return !isJqTruthy(parseUnary(current));
    }
    return parsePrimary(current);
  };

  const parsePrimary = (current: unknown): unknown => {
    const tok = peek();
    if (tok === undefined) {
      throw new Error(
        `Invalid when expression ${JSON.stringify(expr)}: unexpected end of expression`,
      );
    }
    if (tok.kind === "lparen") {
      next();
      const inner = parsePipe(current);
      if (next()?.kind !== "rparen") {
        throw new Error(
          `Invalid when expression ${JSON.stringify(expr)}: missing closing ")"`,
        );
      }
      return inner;
    }
    if (tok.kind === "string") {
      next();
      return tok.value;
    }
    if (tok.kind === "number") {
      next();
      return tok.value;
    }
    if (tok.kind === "ident") {
      next();
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      if (tok.value === "null") return null;
      throw new Error(
        `Invalid when expression ${JSON.stringify(expr)}: unknown identifier "${tok.value}" (did you mean ".${tok.value}"?)`,
      );
    }
    if (tok.kind === "dot") {
      next();
      let val: unknown = current;
      let isRootSettings = current === settings;
      let atFirstSegment = true;

      while (true) {
        const after = peek();
        if (atFirstSegment && after?.kind === "ident") {
          next();
          if (
            isRootSettings &&
            knownSettingsKeys !== undefined &&
            knownSettingsKeys.size > 0 &&
            !(after.value in settings) &&
            !knownSettingsKeys.has(after.value)
          ) {
            throw new Error(
              `Invalid when expression ${JSON.stringify(expr)}: unknown setting ".${after.value}"`,
            );
          }
          val = isPlainRecord(val) ? (val[after.value] ?? null) : null;
          isRootSettings = false;
          atFirstSegment = false;
          continue;
        }
        if (after?.kind === "dot") {
          next();
          const field = next();
          if (field?.kind !== "ident") {
            throw new Error(
              `Invalid when expression ${JSON.stringify(expr)}: expected field name after "."`,
            );
          }
          val = isPlainRecord(val) ? (val[field.value] ?? null) : null;
          isRootSettings = false;
          atFirstSegment = false;
          continue;
        }
        if (after?.kind === "lbracket") {
          next();
          const indexTok = next();
          if (indexTok?.kind === "string") {
            val = isPlainRecord(val) ? (val[indexTok.value] ?? null) : null;
          } else if (indexTok?.kind === "number") {
            val = Array.isArray(val) ? (val[indexTok.value] ?? null) : null;
          } else {
            throw new Error(
              `Invalid when expression ${JSON.stringify(expr)}: expected string or number inside "[...]"`,
            );
          }
          if (next()?.kind !== "rbracket") {
            throw new Error(
              `Invalid when expression ${JSON.stringify(expr)}: missing closing "]"`,
            );
          }
          isRootSettings = false;
          atFirstSegment = false;
          continue;
        }
        break;
      }
      return val;
    }

    throw new Error(
      `Invalid when expression ${JSON.stringify(expr)}: unexpected token "${tok.kind}"`,
    );
  };

  const result = parsePipe(settings);
  if (pos !== tokens.length) {
    throw new Error(
      `Invalid when expression ${JSON.stringify(expr)}: unexpected trailing tokens`,
    );
  }
  return isJqTruthy(result);
}

// ============================================================================
// Go text/template renderer (strict mode catches undefined keys/ports/secrets)
// ============================================================================

interface TemplateEvalContext {
  readonly data: Readonly<Record<string, unknown>>;
  readonly knownSettingsKeys?: ReadonlySet<string>;
  readonly strict: boolean;
}

type TmplExprToken =
  | { readonly kind: "pipe" }
  | { readonly kind: "lparen" }
  | { readonly kind: "rparen" }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "path"; readonly segments: readonly string[] }
  | { readonly kind: "ident"; readonly value: string };

function tokenizeTemplateExpr(
  expr: string,
  rawTemplate: string,
): TmplExprToken[] {
  const tokens: TmplExprToken[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (ch === undefined) {
      break;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "pipe" });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      let str = "";
      let closed = false;
      while (i < expr.length) {
        const c = expr[i];
        if (c === undefined) break;
        if (quote === '"' && c === "\\") {
          const next = expr[i + 1];
          if (next === undefined) break;
          if (next === "n") str += "\n";
          else if (next === "t") str += "\t";
          else if (next === "r") str += "\r";
          else str += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) {
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: unterminated string literal`,
        );
      }
      tokens.push({ kind: "string", value: str });
      continue;
    }
    if (ch === ".") {
      let end = i + 1;
      while (end < expr.length && /[A-Za-z0-9_.-]/.test(expr.charAt(end))) {
        end += 1;
      }
      const rawPath = expr.slice(i + 1, end);
      const segments =
        rawPath.length === 0 ? [] : rawPath.split(".").filter(Boolean);
      tokens.push({ kind: "path", segments });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(expr.charAt(i + 1)))) {
      let end = i + 1;
      while (end < expr.length && /[0-9.]/.test(expr.charAt(end))) {
        end += 1;
      }
      tokens.push({ kind: "number", value: Number(expr.slice(i, end)) });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[A-Za-z0-9_]/.test(expr.charAt(end))) {
        end += 1;
      }
      tokens.push({ kind: "ident", value: expr.slice(i, end) });
      i = end;
      continue;
    }
    throw new Error(
      `Template ${JSON.stringify(rawTemplate)}: unexpected character "${ch}" in expression "${expr}"`,
    );
  }

  return tokens;
}

function resolvePath(
  segments: readonly string[],
  ctx: TemplateEvalContext,
  rawTemplate: string,
): unknown {
  if (segments.length === 0) {
    return ctx.data;
  }

  let current: unknown = ctx.data;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === undefined) {
      break;
    }
    if (!isPlainRecord(current)) {
      if (ctx.strict) {
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: cannot access ".${segments.slice(0, i + 1).join(".")}"`,
        );
      }
      return "";
    }

    if (seg in current) {
      current = current[seg];
      continue;
    }

    // Optional settings declared in the component JSON schema are valid even
    // when omitted/undefined in the parsed object; undeclared keys still fail.
    if (
      i === 1 &&
      segments[0] === "settings" &&
      ctx.knownSettingsKeys?.has(seg)
    ) {
      return "";
    }

    if (ctx.strict) {
      throw new Error(
        `Template ${JSON.stringify(rawTemplate)}: unknown key ".${segments.slice(0, i + 1).join(".")}"`,
      );
    }
    return "";
  }

  return current;
}

function evalTemplatePipeline(
  tokens: readonly TmplExprToken[],
  ctx: TemplateEvalContext,
  rawTemplate: string,
): unknown {
  // Split into pipe stages at top-level (respecting parentheses)
  const stages: TmplExprToken[][] = [[]];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.kind === "lparen") {
      depth += 1;
      stages[stages.length - 1]?.push(tok);
    } else if (tok.kind === "rparen") {
      depth -= 1;
      if (depth < 0) {
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: unmatched ")"`,
        );
      }
      stages[stages.length - 1]?.push(tok);
    } else if (tok.kind === "pipe" && depth === 0) {
      stages.push([]);
    } else {
      stages[stages.length - 1]?.push(tok);
    }
  }
  if (depth !== 0) {
    throw new Error(`Template ${JSON.stringify(rawTemplate)}: unmatched "("`);
  }

  let pipedValue: unknown;
  let hasPiped = false;

  for (const stage of stages) {
    if (stage.length === 0) {
      throw new Error(
        `Template ${JSON.stringify(rawTemplate)}: empty pipeline stage`,
      );
    }
    pipedValue = evalTemplateStage(
      stage,
      hasPiped ? { has: true, value: pipedValue } : { has: false },
      ctx,
      rawTemplate,
    );
    hasPiped = true;
  }

  return pipedValue;
}

function evalTemplateAtom(
  tokens: readonly TmplExprToken[],
  startIdx: number,
  ctx: TemplateEvalContext,
  rawTemplate: string,
): { readonly value: unknown; readonly nextIdx: number } {
  const tok = tokens[startIdx];
  if (tok === undefined) {
    throw new Error(
      `Template ${JSON.stringify(rawTemplate)}: unexpected end of expression`,
    );
  }
  if (tok.kind === "lparen") {
    let depth = 1;
    let endIdx = startIdx + 1;
    while (endIdx < tokens.length && depth > 0) {
      const t = tokens[endIdx];
      if (t?.kind === "lparen") depth += 1;
      else if (t?.kind === "rparen") depth -= 1;
      endIdx += 1;
    }
    if (depth !== 0) {
      throw new Error(`Template ${JSON.stringify(rawTemplate)}: unmatched "("`);
    }
    const inner = tokens.slice(startIdx + 1, endIdx - 1);
    return {
      value: evalTemplatePipeline(inner, ctx, rawTemplate),
      nextIdx: endIdx,
    };
  }
  if (tok.kind === "string") {
    return { value: tok.value, nextIdx: startIdx + 1 };
  }
  if (tok.kind === "number") {
    return { value: tok.value, nextIdx: startIdx + 1 };
  }
  if (tok.kind === "path") {
    return {
      value: resolvePath(tok.segments, ctx, rawTemplate),
      nextIdx: startIdx + 1,
    };
  }
  if (tok.kind === "ident") {
    if (tok.value === "true") {
      return { value: true, nextIdx: startIdx + 1 };
    }
    if (tok.value === "false") {
      return { value: false, nextIdx: startIdx + 1 };
    }
    if (tok.value === "nil") {
      return { value: null, nextIdx: startIdx + 1 };
    }
    const fn = TEMPLATE_FUNCS[tok.value];
    if (fn !== undefined) {
      return { value: fn(), nextIdx: startIdx + 1 };
    }
    throw new Error(
      `Template ${JSON.stringify(rawTemplate)}: unknown helper "${tok.value}"`,
    );
  }
  throw new Error(
    `Template ${JSON.stringify(rawTemplate)}: unexpected token "${tok.kind}"`,
  );
}

function evalTemplateStage(
  stage: readonly TmplExprToken[],
  piped:
    | { readonly has: false }
    | { readonly has: true; readonly value: unknown },
  ctx: TemplateEvalContext,
  rawTemplate: string,
): unknown {
  const first = stage[0];
  if (first === undefined) {
    return "";
  }

  if (first.kind === "ident" && first.value in TEMPLATE_FUNCS) {
    const fn = TEMPLATE_FUNCS[first.value];
    if (fn === undefined) {
      throw new Error(
        `Template ${JSON.stringify(rawTemplate)}: unknown helper "${first.value}"`,
      );
    }
    const args: unknown[] = [];
    let idx = 1;
    while (idx < stage.length) {
      const atom = evalTemplateAtom(stage, idx, ctx, rawTemplate);
      args.push(atom.value);
      idx = atom.nextIdx;
    }
    if (piped.has) {
      args.push(piped.value);
    }
    return fn(...args);
  }

  if (piped.has) {
    throw new Error(
      `Template ${JSON.stringify(rawTemplate)}: cannot pipe into non-function expression`,
    );
  }

  const atom = evalTemplateAtom(stage, 0, ctx, rawTemplate);
  if (atom.nextIdx !== stage.length) {
    throw new Error(
      `Template ${JSON.stringify(rawTemplate)}: unexpected arguments after non-function value`,
    );
  }
  return atom.value;
}

type TemplateChunk =
  | { readonly kind: "text"; value: string }
  | {
      readonly kind: "action";
      readonly raw: string;
      readonly trimLeft: boolean;
      readonly trimRight: boolean;
    };

function splitTemplateChunks(tmpl: string): TemplateChunk[] {
  const chunks: TemplateChunk[] = [];
  let cursor = 0;

  while (cursor < tmpl.length) {
    const open = tmpl.indexOf("{{", cursor);
    if (open === -1) {
      chunks.push({ kind: "text", value: tmpl.slice(cursor) });
      break;
    }
    if (open > cursor) {
      chunks.push({ kind: "text", value: tmpl.slice(cursor, open) });
    }
    const close = tmpl.indexOf("}}", open + 2);
    if (close === -1) {
      throw new Error(`Template ${JSON.stringify(tmpl)}: unclosed "{{" action`);
    }
    let body = tmpl.slice(open + 2, close);
    let trimLeft = false;
    let trimRight = false;
    if (body.startsWith("-")) {
      trimLeft = true;
      body = body.slice(1);
    }
    if (body.endsWith("-")) {
      trimRight = true;
      body = body.slice(0, -1);
    }
    chunks.push({
      kind: "action",
      raw: body.trim(),
      trimLeft,
      trimRight,
    });
    cursor = close + 2;
  }

  // Apply Go text/template whitespace trimming (`{{-` and `-}}`)
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk?.kind !== "action") {
      continue;
    }
    if (chunk.trimLeft) {
      const prev = chunks[i - 1];
      if (prev?.kind === "text") {
        prev.value = trimTemplateSpaceEnd(prev.value);
      }
    }
    if (chunk.trimRight) {
      const nextChunk = chunks[i + 1];
      if (nextChunk?.kind === "text") {
        nextChunk.value = trimTemplateSpaceStart(nextChunk.value);
      }
    }
  }

  return chunks;
}

function isTemplateSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function trimTemplateSpaceEnd(value: string): string {
  let end = value.length;
  while (end > 0 && isTemplateSpace(value[end - 1] ?? "")) {
    end--;
  }
  return value.slice(0, end);
}

function trimTemplateSpaceStart(value: string): string {
  let start = 0;
  while (start < value.length && isTemplateSpace(value[start] ?? "")) {
    start++;
  }
  return value.slice(start);
}

type TemplateNode =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "expr"; readonly expr: string }
  | {
      readonly kind: "if";
      readonly condition: string;
      readonly thenBranch: readonly TemplateNode[];
      readonly elseBranch: readonly TemplateNode[];
    };

function parseTemplateNodes(
  chunks: readonly TemplateChunk[],
  rawTemplate: string,
): readonly TemplateNode[] {
  let idx = 0;

  const parseBlock = (
    stopKeywords: readonly string[],
  ): { readonly nodes: TemplateNode[]; readonly stoppedBy?: string } => {
    const nodes: TemplateNode[] = [];
    while (idx < chunks.length) {
      const chunk = chunks[idx];
      if (chunk === undefined) {
        break;
      }
      if (chunk.kind === "text") {
        nodes.push({ kind: "text", value: chunk.value });
        idx += 1;
        continue;
      }
      const body = chunk.raw;
      if (body.startsWith("/*") && body.endsWith("*/")) {
        idx += 1;
        continue;
      }
      if (body === "end" || body === "else" || body.startsWith("else if ")) {
        const keyword = body.startsWith("else if ") ? "else if" : body;
        if (stopKeywords.includes(keyword)) {
          return { nodes, stoppedBy: body };
        }
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: unexpected "{{ ${body} }}"`,
        );
      }
      if (body.startsWith("if ")) {
        const condition = body.slice("if ".length).trim();
        idx += 1;
        const thenRes = parseBlock(["else", "else if", "end"]);
        if (thenRes.stoppedBy === undefined) {
          throw new Error(
            `Template ${JSON.stringify(rawTemplate)}: unclosed "{{ if ${condition} }}"`,
          );
        }
        const elseBranch = parseElseChain(thenRes.stoppedBy);
        nodes.push({
          kind: "if",
          condition,
          thenBranch: thenRes.nodes,
          elseBranch,
        });
        continue;
      }
      nodes.push({ kind: "expr", expr: body });
      idx += 1;
    }
    return { nodes };
  };

  const parseElseChain = (trigger: string): readonly TemplateNode[] => {
    if (trigger === "end") {
      idx += 1;
      return [];
    }
    if (trigger === "else") {
      idx += 1;
      const elseRes = parseBlock(["end"]);
      if (elseRes.stoppedBy !== "end") {
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: unclosed "{{ else }}"`,
        );
      }
      idx += 1;
      return elseRes.nodes;
    }
    if (trigger.startsWith("else if ")) {
      const condition = trigger.slice("else if ".length).trim();
      idx += 1;
      const branchRes = parseBlock(["else", "else if", "end"]);
      if (branchRes.stoppedBy === undefined) {
        throw new Error(
          `Template ${JSON.stringify(rawTemplate)}: unclosed "{{ else if ${condition} }}"`,
        );
      }
      const nextElse = parseElseChain(branchRes.stoppedBy);
      return [
        {
          kind: "if",
          condition,
          thenBranch: branchRes.nodes,
          elseBranch: nextElse,
        },
      ];
    }
    return [];
  };

  return parseBlock([]).nodes;
}

function evalTemplateNodes(
  nodes: readonly TemplateNode[],
  ctx: TemplateEvalContext,
  rawTemplate: string,
): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += node.value;
    } else if (node.kind === "expr") {
      const tokens = tokenizeTemplateExpr(node.expr, rawTemplate);
      const val = evalTemplatePipeline(tokens, ctx, rawTemplate);
      out += toTemplateString(val);
    } else {
      const condTokens = tokenizeTemplateExpr(node.condition, rawTemplate);
      const condVal = evalTemplatePipeline(condTokens, ctx, rawTemplate);
      if (isTruthy(condVal)) {
        out += evalTemplateNodes(node.thenBranch, ctx, rawTemplate);
      } else {
        out += evalTemplateNodes(node.elseBranch, ctx, rawTemplate);
      }
    }
  }
  return out;
}

export function renderTemplate(
  tmpl: string,
  data: Readonly<Record<string, unknown>>,
  opts?: {
    readonly knownSettingsKeys?: ReadonlySet<string>;
    readonly strict?: boolean;
  },
): string {
  if (!tmpl.includes("{{")) {
    return tmpl;
  }
  const chunks = splitTemplateChunks(tmpl);
  const nodes = parseTemplateNodes(chunks, tmpl);
  return evalTemplateNodes(
    nodes,
    {
      data,
      knownSettingsKeys: opts?.knownSettingsKeys,
      strict: opts?.strict ?? true,
    },
    tmpl,
  );
}

// ============================================================================
// Full workload & outputs renderer
// ============================================================================

const OUTPUT_FIELD_REF_RE = /\.outputs\.([A-Za-z_][A-Za-z0-9_]*)/g;
const OUTPUT_INDEX_REF_RE = /index\s+\.outputs\s+"([A-Za-z_][A-Za-z0-9_]*)"/g;

function extractOutputRefs(value: string): string[] {
  const refs = new Set<string>();
  for (const match of value.matchAll(OUTPUT_FIELD_REF_RE)) {
    if (match[1] !== undefined) refs.add(match[1]);
  }
  for (const match of value.matchAll(OUTPUT_INDEX_REF_RE)) {
    if (match[1] !== undefined) refs.add(match[1]);
  }
  return [...refs];
}

function renderPortNumber(
  raw: string | number,
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): number {
  const rendered =
    typeof raw === "number"
      ? String(raw)
      : renderTemplate(raw, data, { knownSettingsKeys }).trim();
  const port = Number.parseInt(rendered, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port ${JSON.stringify(raw)} (rendered "${rendered}")`,
    );
  }
  return port;
}

function resolvePortRef(
  raw: string | number,
  ports: readonly RenderedPort[],
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): number {
  if (typeof raw === "number") {
    return renderPortNumber(raw, data, knownSettingsKeys);
  }
  const rendered = renderTemplate(raw, data, { knownSettingsKeys }).trim();
  if (rendered.length === 0 && ports.length > 0 && ports[0] !== undefined) {
    return ports[0].port;
  }
  const named = ports.find((p) => p.name === rendered);
  if (named !== undefined) {
    return named.port;
  }
  const port = Number.parseInt(rendered, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port reference ${JSON.stringify(raw)} (rendered "${rendered}")`,
    );
  }
  return port;
}

function renderArgsList(
  items: readonly WorkloadArg[] | undefined,
  settings: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): string[] {
  if (items === undefined || items.length === 0) {
    return [];
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      out.push(renderTemplate(item, data, { knownSettingsKeys }));
      continue;
    }
    if (!evalWhen(item.when, settings, knownSettingsKeys)) {
      continue;
    }
    const vals = typeof item.value === "string" ? [item.value] : item.value;
    for (const v of vals) {
      out.push(renderTemplate(v, data, { knownSettingsKeys }));
    }
  }
  return out;
}

function renderProbeSpec(
  probe: WorkloadProbe,
  ports: readonly RenderedPort[],
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): RenderedProbe {
  return {
    ...(probe.httpGet !== undefined
      ? {
          httpGet: {
            path: renderTemplate(probe.httpGet.path, data, {
              knownSettingsKeys,
            }).trim(),
            port: resolvePortRef(
              probe.httpGet.port,
              ports,
              data,
              knownSettingsKeys,
            ),
          },
        }
      : {}),
    ...(probe.tcpSocket !== undefined
      ? {
          tcpSocket: {
            port: resolvePortRef(
              probe.tcpSocket.port,
              ports,
              data,
              knownSettingsKeys,
            ),
          },
        }
      : {}),
    ...(probe.exec !== undefined
      ? {
          exec: probe.exec.map((arg) =>
            renderTemplate(arg, data, { knownSettingsKeys }),
          ),
        }
      : {}),
    ...(probe.initialDelaySeconds !== undefined
      ? { initialDelaySeconds: probe.initialDelaySeconds }
      : {}),
    ...(probe.periodSeconds !== undefined
      ? { periodSeconds: probe.periodSeconds }
      : {}),
  };
}

export function renderOutputs(args: {
  readonly outputs: readonly OutputDefinition[];
  readonly data: Record<string, unknown>;
  readonly knownSettingsKeys?: ReadonlySet<string>;
}): Readonly<Record<string, string>> {
  const byName = new Map<string, OutputDefinition>();
  for (const o of args.outputs) {
    byName.set(o.name, o);
  }

  const resolved: Record<string, string> = {};
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const evalOutput = (name: string): void => {
    if (visited.has(name)) {
      return;
    }
    if (visiting.has(name)) {
      throw new Error(`Circular output reference involving "${name}"`);
    }
    const def = byName.get(name);
    if (def === undefined) {
      throw new Error(`Unknown output reference ".outputs.${name}"`);
    }
    visiting.add(name);
    if (def.value !== undefined) {
      for (const ref of extractOutputRefs(def.value)) {
        evalOutput(ref);
      }
      args.data["outputs"] = resolved;
      resolved[name] = renderTemplate(def.value, args.data, {
        knownSettingsKeys: args.knownSettingsKeys,
      });
    } else {
      resolved[name] = "";
    }
    visiting.delete(name);
    visited.add(name);
  };

  for (const o of args.outputs) {
    evalOutput(o.name);
  }

  return resolved;
}

interface ExpandedCoreResource {
  readonly workload: WorkloadSpec;
  readonly buildFacts: (args: {
    readonly secrets: Readonly<Record<string, string>>;
    readonly serviceHost: string;
    readonly servicePorts: Readonly<Record<string, string>>;
    readonly routeUrl: string;
  }) => Readonly<Record<string, string>>;
}

function renderOptString(
  raw: string | undefined,
  fallback: string,
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): string {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const rendered = renderTemplate(raw, data, { knownSettingsKeys }).trim();
  return rendered.length > 0 ? rendered : fallback;
}

function renderOptInt(
  raw: string | number | undefined,
  fallback: number,
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
  label = "integer",
): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      throw new Error(`Invalid ${label}: "${raw}"`);
    }
    return raw;
  }
  if (raw.trim().length === 0) {
    return fallback;
  }
  const rendered = renderTemplate(raw, data, { knownSettingsKeys }).trim();
  if (rendered.length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(rendered, 10);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid ${label}: rendered "${rendered}" from "${raw}"`);
  }
  return parsed;
}

function expandCoreResource(
  core: CoreResourceSpec,
  data: Readonly<Record<string, unknown>>,
  knownSettingsKeys?: ReadonlySet<string>,
): ExpandedCoreResource {
  if (core.kind === "database") {
    const db = core.database;
    if (db === undefined || db.engine !== "postgres") {
      throw new Error(
        `Unsupported database engine "${String(db?.engine)}" in core resource`,
      );
    }
    const version = renderOptString(db.version, "17", data, knownSettingsKeys);
    const database = renderOptString(
      db.database,
      "app",
      data,
      knownSettingsKeys,
    );
    const username = renderOptString(
      db.username,
      "postgres",
      data,
      knownSettingsKeys,
    );
    const storageSize = renderOptString(
      db.storageSize,
      "10Gi",
      data,
      knownSettingsKeys,
    );
    const cpu = renderOptString(db.cpu, "500m", data, knownSettingsKeys);
    const memory = renderOptString(db.memory, "512Mi", data, knownSettingsKeys);
    const maxConnections = renderOptInt(
      db.maxConnections,
      100,
      data,
      knownSettingsKeys,
      "maxConnections",
    );
    const sharedBuffers = renderOptString(
      db.sharedBuffers,
      "128MB",
      data,
      knownSettingsKeys,
    );

    const workload: WorkloadSpec = {
      kind: "stateful",
      image: `postgres:${version}-alpine`,
      ports: [{ name: "postgres", port: 5432 }],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      args: [
        "postgres",
        "-c",
        `max_connections=${maxConnections}`,
        "-c",
        `shared_buffers=${sharedBuffers}`,
      ],
      env: {
        POSTGRES_DB: database,
        POSTGRES_USER: username,
        POSTGRES_PASSWORD: "{{ .secrets.password }}",
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      volumes: [
        {
          name: "data",
          mountPath: "/var/lib/postgresql/data",
          size: storageSize,
        },
      ],
      resources: { cpu, memory },
      probes: {
        readiness: {
          exec: ["pg_isready", "-U", username, "-d", database],
          initialDelaySeconds: 5,
          periodSeconds: 10,
        },
      },
    };

    return {
      workload,
      buildFacts: ({ secrets, serviceHost, servicePorts }) => {
        const pw = secrets["password"] ?? "";
        const port = servicePorts["postgres"] ?? "5432";
        return {
          host: serviceHost,
          port,
          database,
          username,
          password: pw,
          url: `postgresql://${username}:${pw}@${serviceHost}:${port}/${database}`,
        };
      },
    };
  }

  if (core.kind === "kv") {
    const kv = core.kv ?? {};
    const version = renderOptString(kv.version, "8", data, knownSettingsKeys);
    const memoryMb = renderOptInt(
      kv.memoryMb,
      256,
      data,
      knownSettingsKeys,
      "memoryMb",
    );
    const maxmemoryPolicy = renderOptString(
      kv.maxmemoryPolicy,
      "noeviction",
      data,
      knownSettingsKeys,
    );
    const persistence = renderOptString(
      kv.persistence,
      "rdb",
      data,
      knownSettingsKeys,
    );
    const storageSize = renderOptString(
      kv.storageSize,
      "1Gi",
      data,
      knownSettingsKeys,
    );

    const cmdArgs: string[] = [
      "valkey-server",
      "--requirepass",
      "{{ .secrets.password }}",
      "--maxmemory",
      `${memoryMb}mb`,
      "--maxmemory-policy",
      maxmemoryPolicy,
    ];
    const volumes: { name: string; mountPath: string; size: string }[] = [];
    if (persistence === "rdb") {
      cmdArgs.push("--save", "60", "1");
      volumes.push({ name: "data", mountPath: "/data", size: storageSize });
    } else if (persistence === "aof") {
      cmdArgs.push("--appendonly", "yes");
      volumes.push({ name: "data", mountPath: "/data", size: storageSize });
    } else {
      cmdArgs.push("--save", "");
    }

    const workload: WorkloadSpec = {
      kind: "stateful",
      image: `valkey/valkey:${version}-alpine`,
      ports: [{ name: "valkey", port: 6379 }],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      args: cmdArgs,
      ...(volumes.length > 0 ? { volumes } : {}),
      probes: {
        readiness: { tcpSocket: { port: "valkey" } },
      },
    };

    return {
      workload,
      buildFacts: ({ secrets, serviceHost, servicePorts }) => {
        const pw = secrets["password"] ?? "";
        const port = servicePorts["valkey"] ?? "6379";
        return {
          host: serviceHost,
          port,
          password: pw,
          url: `redis://:${pw}@${serviceHost}:${port}`,
        };
      },
    };
  }

  const obj = core.objectStorage ?? {};
  const version = renderOptString(obj.version, "4.21", data, knownSettingsKeys);
  const storageSize = renderOptString(
    obj.storageSize,
    "10Gi",
    data,
    knownSettingsKeys,
  );
  const region = renderOptString(
    obj.region,
    "us-east-1",
    data,
    knownSettingsKeys,
  );
  const publicDomain = renderOptString(
    obj.publicDomain,
    "",
    data,
    knownSettingsKeys,
  );
  const port = renderOptInt(obj.port, 8333, data, knownSettingsKeys, "port");
  const volumeSizeLimitMb = renderOptInt(
    obj.volumeSizeLimitMb,
    1024,
    data,
    knownSettingsKeys,
    "volumeSizeLimitMb",
  );

  const workload: WorkloadSpec = {
    kind: "stateful",
    image: `chrislusf/seaweedfs:${version}`,
    ports: [
      { name: "s3", port },
      { name: "master", port: 9333 },
      { name: "filer", port: 8888 },
    ],
    secrets: {
      accessKeyId: { generate: "alphanumeric", length: 20 },
      secretAccessKey: { generate: "alphanumeric", length: 40 },
    },
    files: [
      {
        path: "/etc/seaweedfs/s3.json",
        secret: true,
        content:
          '{"identities":[{"name":"admin","credentials":[{"accessKey":"{{ .secrets.accessKeyId }}","secretKey":"{{ .secrets.secretAccessKey }}"}],"actions":["Admin","Read","List","Tagging","Write"]}]}',
      },
    ],
    args: [
      "server",
      "-dir=/data",
      "-s3",
      `-s3.port=${port}`,
      "-s3.config=/etc/seaweedfs/s3.json",
      "-volume.max=0",
      `-master.volumeSizeLimitMB=${volumeSizeLimitMb}`,
    ],
    volumes: [{ name: "data", mountPath: "/data", size: storageSize }],
    ...(publicDomain.length > 0
      ? { route: { host: publicDomain, port: "s3" } }
      : {}),
    probes: {
      readiness: {
        tcpSocket: { port: "s3" },
        initialDelaySeconds: 5,
        periodSeconds: 10,
      },
      liveness: {
        tcpSocket: { port: "s3" },
        initialDelaySeconds: 15,
        periodSeconds: 20,
      },
    },
  };

  return {
    workload,
    buildFacts: ({ secrets, serviceHost, servicePorts, routeUrl }) => {
      const s3Port = servicePorts["s3"] ?? String(port);
      const endpoint = `http://${serviceHost}:${s3Port}`;
      return {
        endpoint,
        region,
        publicUrl: routeUrl.length > 0 ? routeUrl : endpoint,
        accessKeyId: secrets["accessKeyId"] ?? "",
        secretAccessKey: secrets["secretAccessKey"] ?? "",
      };
    },
  };
}

export function renderComponentWorkload(
  args: RenderWorkloadArgs,
): RenderWorkloadResult {
  const project = args.project ?? "test-project";
  const environment = args.environment ?? "test";
  const namespace = args.namespace ?? `${project}-${environment}`;
  const component = args.component ?? "test-component";
  const instance = args.instance ?? component;
  const serviceHost = args.serviceHost ?? `${instance}.${namespace}.svc`;
  const routeScheme = args.routeScheme ?? "http";

  const baseData: Record<string, unknown> = {
    settings: args.settings,
    instance,
    component,
    environment,
    project,
    namespace,
  };

  const expandedCore =
    args.resource !== undefined
      ? expandCoreResource(args.resource, baseData, args.knownSettingsKeys)
      : undefined;
  const spec = args.workload ?? expandedCore?.workload;
  if (spec === undefined) {
    throw new Error(
      "renderComponentWorkload requires either a workload or a core resource",
    );
  }

  const secrets: Record<string, string> = {};
  if (spec.secrets !== undefined) {
    for (const [key, secretSpec] of Object.entries(spec.secrets)) {
      secrets[key] = args.secrets?.[key] ?? generateSecretValue(secretSpec);
    }
  }
  if (args.secrets !== undefined) {
    for (const [key, value] of Object.entries(args.secrets)) {
      if (!(key in secrets)) {
        secrets[key] = value;
      }
    }
  }

  const servicePorts: Record<string, string> = {};
  const data: Record<string, unknown> = {
    settings: args.settings,
    secrets,
    instance,
    component,
    environment,
    project,
    namespace,
    service: {
      host: serviceHost,
      port: servicePorts,
    },
    route: {
      url: "",
    },
    outputs: {},
  };

  // 1. Ports
  const ports: RenderedPort[] = [];
  for (const p of spec.ports ?? []) {
    const portNum = renderPortNumber(p.port, data, args.knownSettingsKeys);
    const protocol: "TCP" | "UDP" = p.protocol === "UDP" ? "UDP" : "TCP";
    ports.push({ name: p.name, port: portNum, protocol });
    const effectivePort = args.servicePorts?.[p.name] ?? portNum;
    servicePorts[p.name] = String(effectivePort);
  }

  // 2. Route
  let route: RenderedRoute | undefined;
  if (
    spec.route !== undefined &&
    evalWhen(spec.route.when, args.settings, args.knownSettingsKeys)
  ) {
    const host = renderTemplate(spec.route.host, data, {
      knownSettingsKeys: args.knownSettingsKeys,
    }).trim();
    if (host.length > 0) {
      const portNum = resolvePortRef(
        spec.route.port,
        ports,
        data,
        args.knownSettingsKeys,
      );
      const pathPrefix =
        spec.route.pathPrefix !== undefined
          ? renderTemplate(spec.route.pathPrefix, data, {
              knownSettingsKeys: args.knownSettingsKeys,
            }).trim()
          : "";
      const normalizedPrefix =
        pathPrefix.length > 0 && pathPrefix !== "/"
          ? pathPrefix.startsWith("/")
            ? pathPrefix
            : `/${pathPrefix}`
          : "";
      const url = `${routeScheme}://${host}${normalizedPrefix}`;
      route = { host, port: portNum, pathPrefix, url };
      data["route"] = { url };
    }
  }

  // 3. Image & replicas
  const image = renderTemplate(spec.image, data, {
    knownSettingsKeys: args.knownSettingsKeys,
  }).trim();
  if (image.length === 0) {
    throw new Error("Rendered workload image is empty");
  }

  let replicas = 1;
  if (spec.replicas !== undefined) {
    if (typeof spec.replicas === "number") {
      replicas = spec.replicas;
    } else {
      const renderedReplicas = renderTemplate(spec.replicas, data, {
        knownSettingsKeys: args.knownSettingsKeys,
      }).trim();
      if (renderedReplicas.length > 0) {
        const parsed = Number.parseInt(renderedReplicas, 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(
            `Invalid replicas ${JSON.stringify(spec.replicas)} (rendered "${renderedReplicas}")`,
          );
        }
        replicas = parsed;
      }
    }
  }

  // 4. Command & args
  const command = renderArgsList(
    spec.command,
    args.settings,
    data,
    args.knownSettingsKeys,
  );
  const containerArgs = renderArgsList(
    spec.args,
    args.settings,
    data,
    args.knownSettingsKeys,
  );

  // 5. Env vars (sorted deterministically)
  const env: Record<string, string> = {};
  if (spec.env !== undefined) {
    for (const key of Object.keys(spec.env).sort()) {
      const val = spec.env[key];
      if (val === undefined) {
        continue;
      }
      if (typeof val === "string") {
        env[key] = renderTemplate(val, data, {
          knownSettingsKeys: args.knownSettingsKeys,
        });
      } else if (evalWhen(val.when, args.settings, args.knownSettingsKeys)) {
        env[key] = renderTemplate(val.value, data, {
          knownSettingsKeys: args.knownSettingsKeys,
        });
      }
    }
  }

  // 6. Files
  const files: RenderedFile[] = [];
  for (const file of spec.files ?? []) {
    if (!evalWhen(file.when, args.settings, args.knownSettingsKeys)) {
      continue;
    }
    const filePath = renderTemplate(file.path, data, {
      knownSettingsKeys: args.knownSettingsKeys,
    }).trim();
    if (!filePath.startsWith("/")) {
      throw new Error(`Rendered file path "${filePath}" must be absolute`);
    }
    const content = renderTemplate(file.content, data, {
      knownSettingsKeys: args.knownSettingsKeys,
    });
    files.push({
      path: filePath,
      content,
      secret: Boolean(file.secret),
    });
  }

  // 7. Volumes
  const volumes: RenderedVolume[] = [];
  for (const vol of spec.volumes ?? []) {
    if (!evalWhen(vol.when, args.settings, args.knownSettingsKeys)) {
      continue;
    }
    volumes.push({
      name: vol.name,
      mountPath: renderTemplate(vol.mountPath, data, {
        knownSettingsKeys: args.knownSettingsKeys,
      }).trim(),
      size: renderTemplate(vol.size, data, {
        knownSettingsKeys: args.knownSettingsKeys,
      }).trim(),
    });
  }

  // 8. Resources
  const resources: RenderedResources =
    spec.resources !== undefined
      ? {
          ...(spec.resources.cpu !== undefined
            ? {
                cpu: renderTemplate(spec.resources.cpu, data, {
                  knownSettingsKeys: args.knownSettingsKeys,
                }).trim(),
              }
            : {}),
          ...(spec.resources.memory !== undefined
            ? {
                memory: renderTemplate(spec.resources.memory, data, {
                  knownSettingsKeys: args.knownSettingsKeys,
                }).trim(),
              }
            : {}),
          ...(spec.resources.cpuLimit !== undefined
            ? {
                cpuLimit: renderTemplate(spec.resources.cpuLimit, data, {
                  knownSettingsKeys: args.knownSettingsKeys,
                }).trim(),
              }
            : {}),
          ...(spec.resources.memoryLimit !== undefined
            ? {
                memoryLimit: renderTemplate(spec.resources.memoryLimit, data, {
                  knownSettingsKeys: args.knownSettingsKeys,
                }).trim(),
              }
            : {}),
        }
      : {};

  // 9. Probes
  const probes: {
    readonly readiness?: RenderedProbe;
    readonly liveness?: RenderedProbe;
  } = {
    ...(spec.probes?.readiness !== undefined
      ? {
          readiness: renderProbeSpec(
            spec.probes.readiness,
            ports,
            data,
            args.knownSettingsKeys,
          ),
        }
      : {}),
    ...(spec.probes?.liveness !== undefined
      ? {
          liveness: renderProbeSpec(
            spec.probes.liveness,
            ports,
            data,
            args.knownSettingsKeys,
          ),
        }
      : {}),
  };

  // 10. Outputs
  if (expandedCore !== undefined) {
    data["resource"] = expandedCore.buildFacts({
      secrets,
      serviceHost,
      servicePorts,
      routeUrl: route?.url ?? "",
    });
  }
  const outputs = renderOutputs({
    outputs: args.outputs,
    data,
    knownSettingsKeys: args.knownSettingsKeys,
  });

  return {
    workload: {
      kind: spec.kind,
      image,
      replicas,
      command,
      args: containerArgs,
      env,
      inheritEnvVars: Boolean(spec.inheritEnvVars),
      ports,
      files,
      volumes,
      resources,
      probes,
      ...(route !== undefined ? { route } : {}),
    },
    outputs,
    secrets,
  };
}
