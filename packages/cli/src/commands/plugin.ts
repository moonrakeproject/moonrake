import { parseCommandArgs } from "../args.ts";
import { resolveClientContext } from "../context.ts";
import { formatter } from "../format.ts";
import { confirmPrompt } from "../prompt.ts";
import {
  CliError,
  type CliRuntime,
  isRecord,
  type PluginComponentTypeSummary,
  type PluginDependentEnvironment,
  type PluginDependentProject,
  type PluginDependentsResponse,
  type PluginInspectResponse,
  type PluginPanelSummary,
  type PluginPolicyRule,
  type PluginResponse,
  type PluginScope,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
} from "../types.ts";

export interface PluginCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
}

function parsePolicyRules(raw: unknown): PluginPolicyRule[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rules: PluginPolicyRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const apiGroups = readStringArray(item, "apiGroups") ?? [];
    const resources = readStringArray(item, "resources") ?? [];
    const verbs = readStringArray(item, "verbs") ?? [];
    const resourceNames = readStringArray(item, "resourceNames");
    rules.push({
      apiGroups,
      resources,
      verbs,
      ...(resourceNames && resourceNames.length > 0 ? { resourceNames } : {}),
    });
  }
  return rules;
}

function parseComponentTypes(raw: unknown): PluginComponentTypeSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: PluginComponentTypeSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readString(item, "id");
    if (!id) {
      continue;
    }
    const displayName = readString(item, "displayName");
    const description = readString(item, "description");
    const schemaVersion = readNumber(item, "schemaVersion");
    out.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    });
  }
  return out;
}

function parsePanels(raw: unknown): PluginPanelSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: PluginPanelSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readString(item, "id");
    if (!id) {
      continue;
    }
    const title = readString(item, "title");
    const icon = readString(item, "icon");
    const componentTypes = readStringArray(item, "componentTypes");
    out.push({
      id,
      ...(title ? { title } : {}),
      ...(icon ? { icon } : {}),
      ...(componentTypes && componentTypes.length > 0
        ? { componentTypes }
        : {}),
    });
  }
  return out;
}

function parsePluginScope(raw: unknown): PluginScope {
  if (!isRecord(raw)) {
    return { type: "Cluster" };
  }
  const rawType = readString(raw, "type");
  const projects = readStringArray(raw, "projects");
  if (rawType === "Projects") {
    return { type: "Projects", projects: projects ?? [] };
  }
  return { type: "Cluster" };
}

function parsePluginResponse(raw: unknown): PluginResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid plugin response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const ref = readString(raw, "ref") ?? "";
  const scope = parsePluginScope(raw["scope"]);
  const enabled = readBoolean(raw, "enabled") ?? true;
  const approvedPermissions = parsePolicyRules(raw["approvedPermissions"]);
  const rawStatus = isRecord(raw["status"]) ? raw["status"] : {};
  const phase = readString(rawStatus, "phase") ?? "Pending";
  const version = readString(rawStatus, "version");
  const resolvedDigest = readString(rawStatus, "resolvedDigest");
  const pluginApiVersion = readString(rawStatus, "pluginApiVersion");
  const uiEntry = readString(rawStatus, "uiEntry");
  const backendEndpoint = readString(rawStatus, "backendEndpoint");
  const componentTypes = parseComponentTypes(rawStatus["componentTypes"]);
  const panels = Array.isArray(rawStatus["panels"])
    ? parsePanels(rawStatus["panels"])
    : undefined;
  const declaredPermissions = parsePolicyRules(
    rawStatus["declaredPermissions"],
  );

  const rawPullSecret = raw["pullSecretRef"];
  let pullSecretRef: { name: string } | undefined;
  if (isRecord(rawPullSecret)) {
    const secretName = readString(rawPullSecret, "name");
    if (secretName) {
      pullSecretRef = { name: secretName };
    }
  }

  return {
    name,
    ref,
    ...(pullSecretRef ? { pullSecretRef } : {}),
    scope,
    enabled,
    approvedPermissions,
    status: {
      phase,
      ...(version ? { version } : {}),
      ...(resolvedDigest ? { resolvedDigest } : {}),
      ...(pluginApiVersion ? { pluginApiVersion } : {}),
      ...(uiEntry ? { uiEntry } : {}),
      ...(backendEndpoint ? { backendEndpoint } : {}),
      componentTypes,
      ...(panels ? { panels } : {}),
      declaredPermissions,
    },
    ...(readString(raw, "createdAt")
      ? { createdAt: readString(raw, "createdAt") }
      : {}),
  };
}

function parsePluginInspectResponse(raw: unknown): PluginInspectResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid plugin inspect response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const version = readString(raw, "version") ?? "";
  const resolvedDigest = readString(raw, "resolvedDigest") ?? "";
  const pluginApiVersion = readString(raw, "pluginApiVersion") ?? "";
  const uiEntry = readString(raw, "uiEntry");
  const compatible = readBoolean(raw, "compatible") ?? false;
  const incompatibleReason = readString(raw, "incompatibleReason");
  const displayName = readString(raw, "displayName");
  const description = readString(raw, "description");
  const componentTypes = parseComponentTypes(raw["componentTypes"]);
  const panels = Array.isArray(raw["panels"])
    ? parsePanels(raw["panels"])
    : undefined;
  const declaredPermissions = parsePolicyRules(raw["declaredPermissions"]);
  const addedPermissions = Array.isArray(raw["addedPermissions"])
    ? parsePolicyRules(raw["addedPermissions"])
    : undefined;
  const existingApprovedPermissions = Array.isArray(
    raw["existingApprovedPermissions"],
  )
    ? parsePolicyRules(raw["existingApprovedPermissions"])
    : undefined;

  return {
    name,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    version,
    resolvedDigest,
    pluginApiVersion,
    ...(uiEntry ? { uiEntry } : {}),
    compatible,
    ...(incompatibleReason ? { incompatibleReason } : {}),
    componentTypes,
    ...(panels ? { panels } : {}),
    declaredPermissions,
    ...(addedPermissions ? { addedPermissions } : {}),
    ...(existingApprovedPermissions ? { existingApprovedPermissions } : {}),
  };
}

function parsePluginDependentsResponse(raw: unknown): PluginDependentsResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid plugin dependents response from server.");
  }
  const plugin = readString(raw, "plugin") ?? "";
  const totalComponents = readNumber(raw, "totalComponents") ?? 0;
  const rawProjects = raw["projects"];
  const projects: PluginDependentProject[] = [];

  if (Array.isArray(rawProjects)) {
    for (const rawProj of rawProjects) {
      if (!isRecord(rawProj)) {
        continue;
      }
      const projectName = readString(rawProj, "project") ?? "";
      const rawEnvs = rawProj["environments"];
      const environments: PluginDependentEnvironment[] = [];
      if (Array.isArray(rawEnvs)) {
        for (const rawEnv of rawEnvs) {
          if (!isRecord(rawEnv)) {
            continue;
          }
          const envName = readString(rawEnv, "environment") ?? "";
          const components = readStringArray(rawEnv, "components") ?? [];
          environments.push({ environment: envName, components });
        }
      }
      projects.push({ project: projectName, environments });
    }
  }

  return { plugin, totalComponents, projects };
}

function formatScopeSummary(scope: PluginScope): string {
  if (scope.type === "Projects") {
    const list = scope.projects ?? [];
    return list.length > 0 ? `Projects (${list.join(", ")})` : "Projects";
  }
  return "Cluster";
}

function parseInstallScope(
  rawScope: string | undefined,
  rawProjects: string | undefined,
): PluginScope | undefined {
  const projects = rawProjects
    ? rawProjects
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
    : undefined;

  if (!rawScope && !projects) {
    return undefined;
  }

  const normalized = (rawScope ?? "projects").trim().toLowerCase();
  if (normalized === "cluster") {
    if (projects && projects.length > 0) {
      throw new CliError('Cannot combine "--scope cluster" with "--projects".');
    }
    return { type: "Cluster" };
  }

  if (normalized === "projects") {
    if (!projects || projects.length === 0) {
      throw new CliError(
        '"--projects a,b" is required when "--scope projects" is used.',
      );
    }
    return { type: "Projects", projects };
  }

  throw new CliError(
    `Invalid "--scope" value "${rawScope}". Expected "cluster" or "projects".`,
  );
}

async function list(args: PluginCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      project: { kind: "string", short: "p" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  if (parsed.positionals.length > 0) {
    throw new CliError(
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake plugin list [--project <p>] [--json]`,
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });

  const projectFilter = parsed.strings["project"];
  const raw = await ctx.client.requestJson({
    method: "GET",
    path: "/api/plugins",
    query: projectFilter ? { project: projectFilter } : undefined,
    signal: args.runtime.signal,
  });

  const plugins: PluginResponse[] = Array.isArray(raw)
    ? raw.map((item) => parsePluginResponse(item))
    : [];

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(plugins, null, 2)}\n`);
    return 0;
  }

  if (plugins.length === 0) {
    args.runtime.stdout.write("No plugins installed.\n");
    return 0;
  }

  const rows = plugins.map((plugin) => {
    const componentTypes =
      plugin.status.componentTypes.length > 0
        ? plugin.status.componentTypes.map((ct) => ct.id).join(", ")
        : "-";
    return [
      plugin.name,
      plugin.status.phase,
      plugin.status.version ?? "-",
      formatScopeSummary(plugin.scope),
      componentTypes,
    ];
  });

  const table = formatter.formatTable({
    headers: ["NAME", "PHASE", "VERSION", "SCOPE", "COMPONENT TYPES"],
    rows,
  });
  args.runtime.stdout.write(`${table}\n`);
  return 0;
}

async function install(args: PluginCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      name: { kind: "string", short: "n" },
      scope: { kind: "string" },
      projects: { kind: "string" },
      "pull-secret": { kind: "string" },
      yes: { kind: "boolean", short: "y" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  const ociRef = parsed.positionals[0]?.trim();
  if (!ociRef || parsed.positionals.length > 1) {
    throw new CliError(
      "Usage: moonrake plugin install <oci-ref> [--name <n>] [--scope cluster|projects] [--projects a,b] [--pull-secret <s>] [--yes]",
    );
  }

  const scope = parseInstallScope(
    parsed.strings["scope"],
    parsed.strings["projects"],
  );
  const pullSecret = parsed.strings["pull-secret"]?.trim();

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });

  const rawInspect = await ctx.client.requestJson({
    method: "POST",
    path: "/api/plugins/inspect",
    body: {
      ref: ociRef,
      ...(pullSecret ? { pullSecretRef: pullSecret } : {}),
    },
    signal: args.runtime.signal,
  });
  const inspect = parsePluginInspectResponse(rawInspect);

  if (!inspect.compatible) {
    const reason =
      inspect.incompatibleReason ??
      `plugin API version "${inspect.pluginApiVersion || "unknown"}" is not compatible with this Moonrake server`;
    throw new CliError(
      `Plugin "${inspect.name || ociRef}" is incompatible: ${reason}`,
    );
  }

  const pluginName = parsed.strings["name"]?.trim() || inspect.name;
  const componentTypesSummary =
    inspect.componentTypes.length > 0
      ? inspect.componentTypes.map((ct) => ct.id).join(", ")
      : "(none)";

  args.runtime.stdout.write(
    `Plugin:          ${pluginName} (${inspect.version || "unknown"})\n`,
  );
  args.runtime.stdout.write(`Component types: ${componentTypesSummary}\n`);
  if (inspect.uiEntry) {
    args.runtime.stdout.write(`UI entry:        ${inspect.uiEntry}\n`);
  }

  if (inspect.declaredPermissions.length === 0) {
    args.runtime.stdout.write("No Kubernetes API permissions requested\n");
  } else {
    args.runtime.stdout.write("Requested Kubernetes API permissions:\n");
    for (const rule of inspect.declaredPermissions) {
      args.runtime.stdout.write(`  - ${formatter.formatPolicyRule(rule)}\n`);
    }
  }

  if (!parsed.booleans["yes"]) {
    const approved = await confirmPrompt({
      question: "Approve permissions and install?",
      prompt: args.runtime.prompt,
    });
    if (!approved) {
      throw new CliError("Plugin installation cancelled.");
    }
  }

  const rawCreated = await ctx.client.requestJson({
    method: "POST",
    path: "/api/plugins",
    body: {
      ...(pluginName ? { name: pluginName } : {}),
      ref: ociRef,
      ...(pullSecret ? { pullSecretRef: pullSecret } : {}),
      ...(scope ? { scope } : {}),
      approvedPermissions: inspect.declaredPermissions,
    },
    signal: args.runtime.signal,
  });
  const created = parsePluginResponse(rawCreated);

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
    return 0;
  }

  args.runtime.stdout.write(
    `Installed plugin "${created.name}" (${created.status.phase}).\n`,
  );
  return 0;
}

async function update(args: PluginCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      "pull-secret": { kind: "string" },
      yes: { kind: "boolean", short: "y" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  const name = parsed.positionals[0]?.trim();
  const ociRef = parsed.positionals[1]?.trim();
  if (!name || !ociRef || parsed.positionals.length > 2) {
    throw new CliError(
      "Usage: moonrake plugin update <name> <oci-ref> [--pull-secret <s>] [--yes]",
    );
  }

  const pullSecret = parsed.strings["pull-secret"]?.trim();
  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });

  const rawInspect = await ctx.client.requestJson({
    method: "POST",
    path: "/api/plugins/inspect",
    body: {
      ref: ociRef,
      existingPlugin: name,
      ...(pullSecret ? { pullSecretRef: pullSecret } : {}),
    },
    signal: args.runtime.signal,
  });
  const inspect = parsePluginInspectResponse(rawInspect);

  if (!inspect.compatible) {
    const reason =
      inspect.incompatibleReason ??
      `plugin API version "${inspect.pluginApiVersion || "unknown"}" is not compatible with this Moonrake server`;
    throw new CliError(`Plugin "${name}" update is incompatible: ${reason}`);
  }

  const addedPermissions = inspect.addedPermissions ?? [];
  if (addedPermissions.length > 0) {
    args.runtime.stdout.write(
      `Plugin "${name}" (${inspect.version || ociRef}) requests newly added Kubernetes API permissions:\n`,
    );
    for (const rule of addedPermissions) {
      args.runtime.stdout.write(`  + ${formatter.formatPolicyRule(rule)}\n`);
    }

    if (!parsed.booleans["yes"]) {
      const approved = await confirmPrompt({
        question: "Approve newly added permissions and update?",
        prompt: args.runtime.prompt,
      });
      if (!approved) {
        throw new CliError("Plugin update cancelled.");
      }
    }
  }

  const rawUpdated = await ctx.client.requestJson({
    method: "PATCH",
    path: `/api/plugins/${encodeURIComponent(name)}`,
    body: {
      ref: ociRef,
      ...(pullSecret ? { pullSecretRef: pullSecret } : {}),
      approvedPermissions: inspect.declaredPermissions,
    },
    signal: args.runtime.signal,
  });
  const updated = parsePluginResponse(rawUpdated);

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    return 0;
  }

  args.runtime.stdout.write(
    `Updated plugin "${updated.name}" to ${updated.ref} (${updated.status.phase}).\n`,
  );
  return 0;
}

async function remove(args: PluginCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      force: { kind: "boolean", short: "f" },
      yes: { kind: "boolean", short: "y" },
      url: { kind: "string", short: "u" },
    },
  });

  const name = parsed.positionals[0]?.trim();
  if (!name || parsed.positionals.length > 1) {
    throw new CliError(
      "Usage: moonrake plugin remove <name> [--force] [--yes]",
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });

  const rawDependents = await ctx.client.requestJson({
    method: "GET",
    path: `/api/plugins/${encodeURIComponent(name)}/dependents`,
    signal: args.runtime.signal,
  });
  const dependents = parsePluginDependentsResponse(rawDependents);

  const force = parsed.booleans["force"] === true;

  if (dependents.totalComponents > 0) {
    const tree = formatter.formatDependentsTree(dependents);
    args.runtime.stderr.write(`${tree}\n`);

    if (!force) {
      throw new CliError(
        `Cannot remove plugin "${name}": ${dependents.totalComponents} component(s) still depend on it. Delete those components first or pass "--force" to remove anyway.`,
      );
    }

    args.runtime.stderr.write(
      `Warning: force-removing plugin "${name}" leaves existing workloads and data running unmanaged in the cluster.\n`,
    );

    if (!parsed.booleans["yes"]) {
      const confirmed = await confirmPrompt({
        question: `Force remove plugin "${name}" anyway?`,
        prompt: args.runtime.prompt,
      });
      if (!confirmed) {
        throw new CliError("Plugin removal cancelled.");
      }
    }
  }

  await ctx.client.requestJson({
    method: "DELETE",
    path: `/api/plugins/${encodeURIComponent(name)}`,
    query: force ? { force: "true" } : undefined,
    signal: args.runtime.signal,
  });

  args.runtime.stdout.write(`Removed plugin "${name}".\n`);
  return 0;
}

async function dispatch(args: PluginCommandArgs): Promise<number> {
  const [subcommand, ...rest] = args.argv;
  switch (subcommand) {
    case "list":
    case "ls":
      return list({ ...args, argv: rest });
    case "install":
      return install({ ...args, argv: rest });
    case "update":
      return update({ ...args, argv: rest });
    case "remove":
    case "rm":
    case "delete":
      return remove({ ...args, argv: rest });
    case undefined:
    case "help":
    case "--help":
    case "-h":
      args.runtime.stdout.write(
        [
          "Usage: moonrake plugin <command> [options]",
          "",
          "Commands:",
          "  list     List installed plugins [--project <p>] [--json]",
          "  install  Inspect and install a plugin from an OCI reference",
          "  update   Update an installed plugin to a new OCI reference",
          "  remove   Remove an installed plugin [--force] [--yes]",
          "",
        ].join("\n"),
      );
      return 0;
    default:
      throw new CliError(
        `Unknown plugin subcommand "${subcommand}". Run "moonrake plugin --help" for usage.`,
      );
  }
}

export const pluginCommands = {
  dispatch,
  list,
  install,
  update,
  remove,
};
