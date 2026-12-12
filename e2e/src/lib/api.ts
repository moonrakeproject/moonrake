import { createHash, randomBytes } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  expect,
} from "@playwright/test";

import { BASE_URL } from "../../config.ts";
import {
  type CliStoredAuth,
  type PluginSseEvent,
  plugins as pluginLib,
} from "./plugins.ts";

export interface CreateEnvironmentArgs {
  project: string;
  name: string;
}

export interface CreateComponentArgs {
  project: string;
  name: string;
  image?: string;
  tag?: string;
  port?: number;
}

export interface CreatePluginComponentArgs {
  project: string;
  name: string;
  plugin: string;
  componentType: string;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
  displayName?: string;
}

export interface GetInstanceArgs {
  project: string;
  env: string;
  component: string;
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

export interface PluginInspectResult {
  name: string;
  displayName?: string;
  version: string;
  resolvedDigest: string;
  pluginApiVersion: string;
  compatible: boolean;
  incompatibleReason?: string;
  declaredPermissions: PluginPolicyRule[];
  addedPermissions?: PluginPolicyRule[];
}

export interface PluginRecord {
  name: string;
  ref: string;
  scope: PluginScope;
  enabled: boolean;
  approvedPermissions: PluginPolicyRule[];
  status: {
    phase: string;
    version?: string;
    resolvedDigest?: string;
    backendEndpoint?: string;
  };
}

export interface PluginDependentsResult {
  plugin: string;
  totalComponents: number;
  projects: Array<{
    project: string;
    environments: Array<{
      environment: string;
      components: string[];
    }>;
  }>;
}

export interface ListPluginsArgs {
  project?: string;
}

export interface GetPluginArgs {
  name: string;
}

export interface InspectPluginArgs {
  ref: string;
  existingPlugin?: string;
  pullSecretRef?: { name: string };
}

export interface InstallPluginArgs {
  name?: string;
  ref: string;
  scope?: PluginScope;
  enabled?: boolean;
  approvedPermissions: PluginPolicyRule[];
  pullSecretRef?: { name: string };
}

export interface UpdatePluginArgs {
  name: string;
  ref?: string;
  scope?: PluginScope;
  enabled?: boolean;
  approvedPermissions?: PluginPolicyRule[];
  pullSecretRef?: { name: string };
}

export interface RemovePluginArgs {
  name: string;
  force?: boolean;
}

export interface EnsurePluginInstalledArgs {
  name?: string;
  ref: string;
  scope?: PluginScope;
}

export interface InvokePluginActionArgs {
  project: string;
  env: string;
  component: string;
  plugin: string;
  action: string;
  payload?: Record<string, unknown>;
}

export interface InvokePluginActionResult {
  readonly status: number;
  readonly ok: boolean;
  readonly result: unknown;
  readonly body: unknown;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly errorPlugin?: string;
}

export interface StreamPluginActionArgs {
  request: APIRequestContext;
  project: string;
  env: string;
  component: string;
  plugin: string;
  action: string;
  payload?: Record<string, unknown>;
  baseUrl?: string;
  maxEvents?: number;
  timeoutMs?: number;
  stopWhen?: (
    event: PluginSseEvent,
    events: readonly PluginSseEvent[],
  ) => boolean;
}

export interface StreamPluginActionResult {
  readonly status: number;
  readonly ok: boolean;
  readonly events: readonly PluginSseEvent[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type BuiltinRoleName =
  | "moonrake-viewer"
  | "moonrake-deployer"
  | "moonrake-editor"
  | "moonrake-admin";

export interface AccessSubject {
  kind: "User" | "Group";
  name: string;
}

export interface AccessActionGrant {
  plugin: string;
  action: string;
}

export interface CreateClusterAccessArgs {
  roleName: BuiltinRoleName;
  subjects: AccessSubject[];
  name?: string;
}

export interface DeleteClusterAccessArgs {
  name: string;
}

export interface ListProjectAccessArgs {
  project: string;
}

export interface CreateProjectAccessArgs {
  project: string;
  roleName?: BuiltinRoleName;
  action?: AccessActionGrant;
  subjects: AccessSubject[];
  name?: string;
}

export interface DeleteProjectAccessArgs {
  project: string;
  name: string;
}

export interface CreateEnvironmentAccessArgs {
  project: string;
  env: string;
  roleName?: BuiltinRoleName;
  action?: AccessActionGrant;
  subjects: AccessSubject[];
  name?: string;
}

export interface DeleteEnvironmentAccessArgs {
  project: string;
  env: string;
  name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
): string[] {
  const raw = record[key];
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function parsePolicyRules(raw: unknown): PluginPolicyRule[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rules: PluginPolicyRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const resourceNames = readStringArray(item, "resourceNames");
    rules.push({
      apiGroups: readStringArray(item, "apiGroups"),
      resources: readStringArray(item, "resources"),
      verbs: readStringArray(item, "verbs"),
      ...(resourceNames.length > 0 ? { resourceNames } : {}),
    });
  }
  return rules;
}

function parsePluginScope(raw: unknown): PluginScope {
  if (!isRecord(raw)) {
    return { type: "Cluster" };
  }
  if (readString(raw, "type") === "Projects") {
    return { type: "Projects", projects: readStringArray(raw, "projects") };
  }
  return { type: "Cluster" };
}

function parsePluginRecord(raw: unknown): PluginRecord {
  if (!isRecord(raw)) {
    throw new Error("Invalid plugin JSON payload");
  }
  const rawStatus = isRecord(raw["status"]) ? raw["status"] : {};
  return {
    name: readString(raw, "name") ?? "",
    ref: readString(raw, "ref") ?? "",
    scope: parsePluginScope(raw["scope"]),
    enabled: readBoolean(raw, "enabled") ?? true,
    approvedPermissions: parsePolicyRules(raw["approvedPermissions"]),
    status: {
      phase: readString(rawStatus, "phase") ?? "Pending",
      version: readString(rawStatus, "version"),
      resolvedDigest: readString(rawStatus, "resolvedDigest"),
      backendEndpoint: readString(rawStatus, "backendEndpoint"),
    },
  };
}

function parsePluginInspect(raw: unknown): PluginInspectResult {
  if (!isRecord(raw)) {
    throw new Error("Invalid plugin inspect JSON payload");
  }
  return {
    name: readString(raw, "name") ?? "",
    displayName: readString(raw, "displayName"),
    version: readString(raw, "version") ?? "",
    resolvedDigest: readString(raw, "resolvedDigest") ?? "",
    pluginApiVersion: readString(raw, "pluginApiVersion") ?? "",
    compatible: readBoolean(raw, "compatible") ?? false,
    incompatibleReason: readString(raw, "incompatibleReason"),
    declaredPermissions: parsePolicyRules(raw["declaredPermissions"]),
    ...(Array.isArray(raw["addedPermissions"])
      ? { addedPermissions: parsePolicyRules(raw["addedPermissions"]) }
      : {}),
  };
}

function parsePluginDependents(raw: unknown): PluginDependentsResult {
  if (!isRecord(raw)) {
    throw new Error("Invalid plugin dependents JSON payload");
  }
  const projects: PluginDependentsResult["projects"] = [];
  if (Array.isArray(raw["projects"])) {
    for (const rawProj of raw["projects"]) {
      if (!isRecord(rawProj)) continue;
      const environments: PluginDependentsResult["projects"][number]["environments"] =
        [];
      if (Array.isArray(rawProj["environments"])) {
        for (const rawEnv of rawProj["environments"]) {
          if (!isRecord(rawEnv)) continue;
          const components = readStringArray(rawEnv, "components");
          environments.push({
            environment: readString(rawEnv, "environment") ?? "",
            components,
          });
        }
      }
      projects.push({
        project: readString(rawProj, "project") ?? "",
        environments,
      });
    }
  }
  return {
    plugin: readString(raw, "plugin") ?? "",
    totalComponents: readNumber(raw, "totalComponents") ?? 0,
    projects,
  };
}

async function readJsonSafe(res: APIResponse): Promise<unknown> {
  const text = await res.text();
  if (text.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractApiError(body: unknown): {
  code?: string;
  message?: string;
  plugin?: string;
} {
  if (!isRecord(body)) {
    return {};
  }
  const errObj = isRecord(body["error"]) ? body["error"] : body;
  return {
    code: readString(errObj, "code"),
    message: readString(errObj, "message"),
    plugin: readString(errObj, "plugin"),
  };
}

export async function createProject(
  request: APIRequestContext,
  slug: string,
): Promise<void> {
  const res = await request.post("/api/projects", {
    data: { name: slug, displayName: slug },
  });
  expect(res.status(), await res.text()).toBe(201);
}

export async function deleteProject(
  request: APIRequestContext,
  slug: string,
): Promise<void> {
  await request.delete(`/api/projects/${slug}`);
}

export async function createEnvironment(
  request: APIRequestContext,
  input: CreateEnvironmentArgs,
): Promise<void> {
  const res = await request.post(
    `/api/projects/${input.project}/environments`,
    {
      data: { name: input.name },
    },
  );
  expect(res.status(), await res.text()).toBe(201);
}

/** Creates a podinfo Component. */
export async function createComponent(
  request: APIRequestContext,
  input: CreateComponentArgs,
): Promise<void> {
  const res = await request.post(`/api/projects/${input.project}/components`, {
    data: {
      name: input.name,
      port: input.port ?? 9898,
      source: {
        config: {
          repo: "stefanprodan/podinfo",
          image: input.image ?? "ghcr.io/stefanprodan/podinfo",
          tag: input.tag ?? "6.7.1",
        },
      },
    },
  });
  expect(res.status(), await res.text()).toBe(201);
}

/** Creates a plugin-backed Component via POST /api/projects/{project}/components. */
export async function createPluginComponent(
  request: APIRequestContext,
  input: CreatePluginComponentArgs,
): Promise<unknown> {
  const res = await request.post(
    `/api/projects/${encodeURIComponent(input.project)}/components`,
    {
      data: {
        name: input.name,
        ...(input.displayName ? { displayName: input.displayName } : {}),
        plugin: input.plugin,
        componentType: input.componentType,
        ...(input.schemaVersion !== undefined
          ? { schemaVersion: input.schemaVersion }
          : {}),
        settings: input.settings ?? {},
      },
    },
  );
  expect(res.status(), await res.text()).toBe(201);
  return readJsonSafe(res);
}

export async function getInstance(
  request: APIRequestContext,
  input: GetInstanceArgs,
): Promise<Record<string, unknown>> {
  const res = await request.get(
    `/api/projects/${encodeURIComponent(input.project)}/environments/${encodeURIComponent(input.env)}/instances/${encodeURIComponent(input.component)}`,
  );
  expect(res.status(), await res.text()).toBe(200);
  const body = await readJsonSafe(res);
  if (!isRecord(body)) {
    throw new Error("Invalid Instance API response");
  }
  return body;
}

/** Exchanges an authenticated browser session for a CLI Bearer token via PKCE device flow. */
export async function mintCliToken(
  request: APIRequestContext,
): Promise<CliStoredAuth> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const startRes = await request.post("/api/auth/cli/start", {
    data: { challenge },
  });
  expect(startRes.status(), await startRes.text()).toBe(200);
  const startBody = await readJsonSafe(startRes);
  if (!isRecord(startBody)) {
    throw new Error("Invalid /api/auth/cli/start response");
  }
  const deviceCode = readString(startBody, "deviceCode");
  const userCode = readString(startBody, "userCode");
  if (!deviceCode || !userCode) {
    throw new Error("Missing deviceCode or userCode in CLI auth start");
  }

  const approveRes = await request.post("/api/auth/cli/approve", {
    data: { userCode },
  });
  expect(approveRes.status(), await approveRes.text()).toBe(200);

  const tokenRes = await request.post("/api/auth/cli/token", {
    data: { deviceCode, verifier },
  });
  expect(tokenRes.status(), await tokenRes.text()).toBe(200);
  const tokenBody = await readJsonSafe(tokenRes);
  if (!isRecord(tokenBody)) {
    throw new Error("Invalid /api/auth/cli/token response");
  }
  const accessToken = readString(tokenBody, "accessToken");
  if (!accessToken) {
    throw new Error("Missing accessToken in CLI token exchange");
  }
  return {
    accessToken,
    refreshToken: readString(tokenBody, "refreshToken"),
    expiresAt: readString(tokenBody, "expiresAt"),
    user: readString(tokenBody, "user"),
  };
}

export const plugins = {
  async list(
    request: APIRequestContext,
    args: ListPluginsArgs = {},
  ): Promise<PluginRecord[]> {
    const query = args.project
      ? `?project=${encodeURIComponent(args.project)}`
      : "";
    const res = await request.get(`/api/plugins${query}`);
    expect(res.status(), await res.text()).toBe(200);
    const body = await readJsonSafe(res);
    const items = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body["plugins"])
        ? body["plugins"]
        : [];
    return items.map((item) => parsePluginRecord(item));
  },

  async get(
    request: APIRequestContext,
    args: GetPluginArgs,
  ): Promise<PluginRecord> {
    const res = await request.get(
      `/api/plugins/${encodeURIComponent(args.name)}`,
    );
    expect(res.status(), await res.text()).toBe(200);
    return parsePluginRecord(await readJsonSafe(res));
  },

  async inspect(
    request: APIRequestContext,
    args: InspectPluginArgs,
  ): Promise<{
    status: number;
    ok: boolean;
    data?: PluginInspectResult;
    body: unknown;
  }> {
    const res = await request.post("/api/plugins/inspect", { data: args });
    const body = await readJsonSafe(res);
    return {
      status: res.status(),
      ok: res.ok(),
      data: res.ok() ? parsePluginInspect(body) : undefined,
      body,
    };
  },

  async install(
    request: APIRequestContext,
    args: InstallPluginArgs,
  ): Promise<{
    status: number;
    ok: boolean;
    data?: PluginRecord;
    body: unknown;
  }> {
    const res = await request.post("/api/plugins", {
      data: {
        ...(args.name ? { name: args.name } : {}),
        ref: args.ref,
        scope: args.scope ?? { type: "Cluster" },
        enabled: args.enabled ?? true,
        approvedPermissions: args.approvedPermissions,
        ...(args.pullSecretRef ? { pullSecretRef: args.pullSecretRef } : {}),
      },
    });
    const body = await readJsonSafe(res);
    return {
      status: res.status(),
      ok: res.ok(),
      data: res.ok() ? parsePluginRecord(body) : undefined,
      body,
    };
  },

  async update(
    request: APIRequestContext,
    args: UpdatePluginArgs,
  ): Promise<{
    status: number;
    ok: boolean;
    data?: PluginRecord;
    body: unknown;
  }> {
    const { name, ...payload } = args;
    const res = await request.patch(
      `/api/plugins/${encodeURIComponent(name)}`,
      {
        data: payload,
      },
    );
    const body = await readJsonSafe(res);
    return {
      status: res.status(),
      ok: res.ok(),
      data: res.ok() ? parsePluginRecord(body) : undefined,
      body,
    };
  },

  async dependents(
    request: APIRequestContext,
    args: GetPluginArgs,
  ): Promise<PluginDependentsResult> {
    const res = await request.get(
      `/api/plugins/${encodeURIComponent(args.name)}/dependents`,
    );
    expect(res.status(), await res.text()).toBe(200);
    return parsePluginDependents(await readJsonSafe(res));
  },

  async remove(
    request: APIRequestContext,
    args: RemovePluginArgs,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
    const query = args.force ? "?force=true" : "";
    const res = await request.delete(
      `/api/plugins/${encodeURIComponent(args.name)}${query}`,
    );
    const body = await readJsonSafe(res);
    return { status: res.status(), ok: res.ok(), body };
  },

  async ensureInstalled(
    request: APIRequestContext,
    args: EnsurePluginInstalledArgs,
  ): Promise<PluginRecord> {
    const inspected = await plugins.inspect(request, { ref: args.ref });
    expect(inspected.ok, JSON.stringify(inspected.body)).toBe(true);
    const manifest = inspected.data;
    if (!manifest) {
      throw new Error(`Failed to inspect plugin ref "${args.ref}"`);
    }
    const pluginName = args.name ?? manifest.name;
    const existingRes = await request.get(
      `/api/plugins/${encodeURIComponent(pluginName)}`,
    );
    if (existingRes.ok()) {
      return parsePluginRecord(await readJsonSafe(existingRes));
    }
    const installed = await plugins.install(request, {
      name: pluginName,
      ref: args.ref,
      scope: args.scope ?? { type: "Cluster" },
      approvedPermissions: manifest.declaredPermissions,
    });
    expect(installed.ok, JSON.stringify(installed.body)).toBe(true);
    if (!installed.data) {
      throw new Error(`Failed to install plugin "${pluginName}"`);
    }
    return installed.data;
  },
};

function actionPath(args: {
  project: string;
  env: string;
  component: string;
  plugin: string;
  action: string;
}): string {
  return `/api/projects/${encodeURIComponent(args.project)}/environments/${encodeURIComponent(args.env)}/components/${encodeURIComponent(args.component)}/actions/${encodeURIComponent(args.plugin)}/${encodeURIComponent(args.action)}`;
}

export const actions = {
  async invoke(
    request: APIRequestContext,
    args: InvokePluginActionArgs,
  ): Promise<InvokePluginActionResult> {
    const res = await request.post(actionPath(args), {
      headers: { Accept: "application/json" },
      data: args.payload ?? {},
    });
    const body = await readJsonSafe(res);
    const err = res.ok() ? {} : extractApiError(body);
    const result =
      res.ok() && isRecord(body) && "result" in body ? body["result"] : body;
    return {
      status: res.status(),
      ok: res.ok(),
      result,
      body,
      errorCode: err.code,
      errorMessage: err.message,
      errorPlugin: err.plugin,
    };
  },

  async stream(
    args: StreamPluginActionArgs,
  ): Promise<StreamPluginActionResult> {
    const baseUrl = (args.baseUrl ?? BASE_URL).replace(/\/+$/, "");
    const state = await args.request.storageState();
    const cookieHeader = state.cookies
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

    const controller = new AbortController();
    const timeoutMs = args.timeoutMs ?? 20_000;
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const res = await fetch(`${baseUrl}${actionPath(args)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        body: JSON.stringify(args.payload ?? {}),
        signal: controller.signal,
      });

      if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        let parsed: unknown = rawText;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          // keep text
        }
        const err = extractApiError(parsed);
        return {
          status: res.status,
          ok: false,
          events: [],
          errorCode: err.code,
          errorMessage: err.message,
        };
      }

      const events: PluginSseEvent[] = [];
      if (res.body) {
        try {
          for await (const ev of pluginLib.parseSseStream({
            stream: res.body,
            signal: controller.signal,
          })) {
            events.push(ev);
            if (args.stopWhen?.(ev, events)) {
              controller.abort();
              break;
            }
            if (
              args.maxEvents !== undefined &&
              events.length >= args.maxEvents
            ) {
              controller.abort();
              break;
            }
          }
        } catch {
          if (!controller.signal.aborted) {
            throw new Error("SSE stream terminated unexpectedly");
          }
        }
      }

      return { status: res.status, ok: true, events };
    } finally {
      clearTimeout(timer);
    }
  },
};

export const access = {
  async listCluster(request: APIRequestContext): Promise<unknown> {
    const res = await request.get("/api/admin/access/cluster");
    expect(res.status(), await res.text()).toBe(200);
    return readJsonSafe(res);
  },

  async createCluster(
    request: APIRequestContext,
    args: CreateClusterAccessArgs,
  ): Promise<APIResponse> {
    return request.post("/api/admin/access/cluster", { data: args });
  },

  async deleteCluster(
    request: APIRequestContext,
    args: DeleteClusterAccessArgs,
  ): Promise<APIResponse> {
    return request.delete(
      `/api/admin/access/cluster/${encodeURIComponent(args.name)}`,
    );
  },

  async listProject(
    request: APIRequestContext,
    args: ListProjectAccessArgs,
  ): Promise<unknown> {
    const res = await request.get(
      `/api/projects/${encodeURIComponent(args.project)}/access`,
    );
    expect(res.status(), await res.text()).toBe(200);
    return readJsonSafe(res);
  },

  async createProject(
    request: APIRequestContext,
    args: CreateProjectAccessArgs,
  ): Promise<APIResponse> {
    const { project, ...body } = args;
    return request.post(`/api/projects/${encodeURIComponent(project)}/access`, {
      data: body,
    });
  },

  async deleteProject(
    request: APIRequestContext,
    args: DeleteProjectAccessArgs,
  ): Promise<APIResponse> {
    return request.delete(
      `/api/projects/${encodeURIComponent(args.project)}/access/${encodeURIComponent(args.name)}`,
    );
  },

  async createEnvironment(
    request: APIRequestContext,
    args: CreateEnvironmentAccessArgs,
  ): Promise<APIResponse> {
    const { project, env, ...body } = args;
    return request.post(
      `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/access`,
      { data: body },
    );
  },

  async deleteEnvironment(
    request: APIRequestContext,
    args: DeleteEnvironmentAccessArgs,
  ): Promise<APIResponse> {
    return request.delete(
      `/api/projects/${encodeURIComponent(args.project)}/environments/${encodeURIComponent(args.env)}/access/${encodeURIComponent(args.name)}`,
    );
  },
};
