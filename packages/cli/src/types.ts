export type JsonObject = Record<string, unknown>;

export interface StoredAuth {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
}

export interface StoredContext {
  project?: string;
  environment?: string;
}

export interface ServerConfig {
  url: string;
  auth?: StoredAuth;
  context?: StoredContext;
}

export interface CliConfig {
  currentServer?: string;
  servers: Record<string, ServerConfig>;
}

export interface MeResponse {
  user: string;
  name?: string;
  email?: string;
  method: string;
  groups: string[];
  expiresAt?: string;
  capabilities?: Record<string, boolean>;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
}

export interface CliStartResponse {
  verificationUrl?: string;
  authUrl?: string;
  userCode?: string;
  deviceCode?: string;
  redirectUri?: string;
  interval?: number;
}

export interface PluginPolicyRule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
}

export interface PluginScope {
  type: "Cluster" | "Projects";
  projects?: string[];
}

export interface PluginComponentTypeSummary {
  id: string;
  displayName?: string;
  description?: string;
  schemaVersion?: number;
}

export interface PluginPanelSummary {
  id: string;
  title?: string;
  icon?: string;
  componentTypes?: string[];
}

export interface PluginActionSummary {
  id: string;
  displayName?: string;
  description?: string;
  componentTypes?: string[];
  role?: string;
  mutating?: boolean;
  streaming?: boolean;
}

export interface PluginStatusResponse {
  phase: string;
  version?: string;
  resolvedDigest?: string;
  pluginApiVersion?: string;
  uiEntry?: string;
  backendEndpoint?: string;
  componentTypes: PluginComponentTypeSummary[];
  panels?: PluginPanelSummary[];
  actions?: PluginActionSummary[];
  declaredPermissions?: PluginPolicyRule[];
}

export interface PluginResponse {
  name: string;
  ref: string;
  pullSecretRef?: { name: string };
  scope: PluginScope;
  enabled: boolean;
  approvedPermissions: PluginPolicyRule[];
  status: PluginStatusResponse;
  createdAt?: string;
}

export interface PluginInspectResponse {
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  resolvedDigest: string;
  pluginApiVersion: string;
  uiEntry?: string;
  compatible: boolean;
  incompatibleReason?: string;
  componentTypes: PluginComponentTypeSummary[];
  panels?: PluginPanelSummary[];
  actions?: PluginActionSummary[];
  declaredPermissions: PluginPolicyRule[];
  addedPermissions?: PluginPolicyRule[];
  existingApprovedPermissions?: PluginPolicyRule[];
}

export interface PluginDependentEnvironment {
  environment: string;
  components: string[];
}

export interface PluginDependentProject {
  project: string;
  environments: PluginDependentEnvironment[];
}

export interface PluginDependentsResponse {
  plugin: string;
  totalComponents: number;
  projects: PluginDependentProject[];
}

export interface ComponentSpec {
  displayName?: string;
  plugin?: string;
  type?: string;
  settings?: JsonObject;
  source?: {
    type?: string;
    config?: {
      repo?: string;
      image?: string;
      tag?: string;
    };
  };
  port?: number;
  replicas?: number;
}

export interface ComponentStatus {
  instances?: string[];
}

export interface ComponentResponse {
  name: string;
  createdAt?: string;
  plugin?: string;
  type?: string;
  settings?: JsonObject;
  spec?: ComponentSpec;
  status?: ComponentStatus;
}

export interface InstanceSpec {
  component?: string;
  plugin?: string;
  type?: string;
  settings?: JsonObject;
  release?: {
    type?: string;
    config?: {
      tag?: string;
      digest?: string;
    };
  };
  replicas?: number;
  domains?: string[];
}

export interface InstanceStatus {
  phase?: string;
  digest?: string;
  image?: string;
  url?: string;
  readyReplicas?: number;
}

export interface InstanceResponse {
  name: string;
  namespace?: string;
  createdAt?: string;
  spec?: InstanceSpec;
  status?: InstanceStatus;
}

export interface SseEvent {
  event?: string;
  id?: string;
  data: string;
}

export type PromptReader = (question: string) => Promise<string>;
export type BrowserOpener = (url: string) => Promise<void> | void;

export interface OutputStream {
  write(chunk: string): void;
}

export interface CliRuntime {
  stdout: OutputStream;
  stderr: OutputStream;
  prompt: PromptReader;
  openBrowser: BrowserOpener;
  env: Record<string, string | undefined>;
  cwd: string;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  loginTimeoutMs?: number;
  pollIntervalMs?: number;
}

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(obj: JsonObject, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

export function readBoolean(obj: JsonObject, key: string): boolean | undefined {
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

export function readNumber(obj: JsonObject, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function readStringArray(
  obj: JsonObject,
  key: string,
): string[] | undefined {
  const value = obj[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      result.push(item);
    }
  }
  return result;
}

export function isStringRecord(
  value: unknown,
): value is Record<string, string> {
  if (!isRecord(value)) {
    return false;
  }
  for (const item of Object.values(value)) {
    if (typeof item !== "string") {
      return false;
    }
  }
  return true;
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
