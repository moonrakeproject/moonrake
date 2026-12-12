import { parseCommandArgs } from "../args.ts";
import {
  applySetPairs,
  deepMergeObjects,
  readJsonObjectInput,
  resolveClientContext,
  resolveProject,
} from "../context.ts";
import { formatter } from "../format.ts";
import { schemaValidator } from "../schema.ts";
import {
  CliError,
  type CliRuntime,
  type ComponentResponse,
  type InstanceResponse,
  isRecord,
  type JsonObject,
  readNumber,
  readString,
  readStringArray,
} from "../types.ts";

export interface ComponentCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
}

function parseComponentResponse(raw: unknown): ComponentResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid component response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const createdAt = readString(raw, "createdAt");
  const topPlugin = readString(raw, "plugin");
  const topType = readString(raw, "type");
  const topSettings = isRecord(raw["settings"]) ? raw["settings"] : undefined;

  const rawSpec = isRecord(raw["spec"]) ? raw["spec"] : undefined;
  let spec: ComponentResponse["spec"];
  if (rawSpec) {
    const rawSource = isRecord(rawSpec["source"])
      ? rawSpec["source"]
      : undefined;
    const rawSourceConfig =
      rawSource && isRecord(rawSource["config"])
        ? rawSource["config"]
        : undefined;
    spec = {
      ...(readString(rawSpec, "displayName")
        ? { displayName: readString(rawSpec, "displayName") }
        : {}),
      ...(readString(rawSpec, "plugin")
        ? { plugin: readString(rawSpec, "plugin") }
        : {}),
      ...(readString(rawSpec, "type")
        ? { type: readString(rawSpec, "type") }
        : {}),
      ...(isRecord(rawSpec["settings"])
        ? { settings: rawSpec["settings"] }
        : {}),
      ...(readNumber(rawSpec, "port") !== undefined
        ? { port: readNumber(rawSpec, "port") }
        : {}),
      ...(readNumber(rawSpec, "replicas") !== undefined
        ? { replicas: readNumber(rawSpec, "replicas") }
        : {}),
      ...(rawSource
        ? {
            source: {
              ...(readString(rawSource, "type")
                ? { type: readString(rawSource, "type") }
                : {}),
              ...(rawSourceConfig
                ? {
                    config: {
                      ...(readString(rawSourceConfig, "repo")
                        ? { repo: readString(rawSourceConfig, "repo") }
                        : {}),
                      ...(readString(rawSourceConfig, "image")
                        ? { image: readString(rawSourceConfig, "image") }
                        : {}),
                      ...(readString(rawSourceConfig, "tag")
                        ? { tag: readString(rawSourceConfig, "tag") }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
  }

  const rawStatus = isRecord(raw["status"]) ? raw["status"] : undefined;
  const instances = rawStatus
    ? readStringArray(rawStatus, "instances")
    : undefined;

  return {
    name,
    ...(createdAt ? { createdAt } : {}),
    ...(topPlugin ? { plugin: topPlugin } : {}),
    ...(topType ? { type: topType } : {}),
    ...(topSettings ? { settings: topSettings } : {}),
    ...(spec ? { spec } : {}),
    ...(instances ? { status: { instances } } : {}),
  };
}

function parseInstanceResponse(raw: unknown): InstanceResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid instance response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const namespace = readString(raw, "namespace");
  const createdAt = readString(raw, "createdAt");

  const rawSpec = isRecord(raw["spec"]) ? raw["spec"] : undefined;
  let spec: InstanceResponse["spec"];
  if (rawSpec) {
    const rawRelease = isRecord(rawSpec["release"])
      ? rawSpec["release"]
      : undefined;
    const rawReleaseCfg =
      rawRelease && isRecord(rawRelease["config"])
        ? rawRelease["config"]
        : undefined;
    spec = {
      ...(readString(rawSpec, "component")
        ? { component: readString(rawSpec, "component") }
        : {}),
      ...(readString(rawSpec, "plugin")
        ? { plugin: readString(rawSpec, "plugin") }
        : {}),
      ...(readString(rawSpec, "type")
        ? { type: readString(rawSpec, "type") }
        : {}),
      ...(isRecord(rawSpec["settings"])
        ? { settings: rawSpec["settings"] }
        : {}),
      ...(readNumber(rawSpec, "replicas") !== undefined
        ? { replicas: readNumber(rawSpec, "replicas") }
        : {}),
      ...(readStringArray(rawSpec, "domains")
        ? { domains: readStringArray(rawSpec, "domains") }
        : {}),
      ...(rawRelease
        ? {
            release: {
              ...(readString(rawRelease, "type")
                ? { type: readString(rawRelease, "type") }
                : {}),
              ...(rawReleaseCfg
                ? {
                    config: {
                      ...(readString(rawReleaseCfg, "tag")
                        ? { tag: readString(rawReleaseCfg, "tag") }
                        : {}),
                      ...(readString(rawReleaseCfg, "digest")
                        ? { digest: readString(rawReleaseCfg, "digest") }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
  }

  const rawStatus = isRecord(raw["status"]) ? raw["status"] : undefined;
  let status: InstanceResponse["status"];
  if (rawStatus) {
    status = {
      ...(readString(rawStatus, "phase")
        ? { phase: readString(rawStatus, "phase") }
        : {}),
      ...(readString(rawStatus, "digest")
        ? { digest: readString(rawStatus, "digest") }
        : {}),
      ...(readString(rawStatus, "image")
        ? { image: readString(rawStatus, "image") }
        : {}),
      ...(readString(rawStatus, "url")
        ? { url: readString(rawStatus, "url") }
        : {}),
      ...(readNumber(rawStatus, "readyReplicas") !== undefined
        ? { readyReplicas: readNumber(rawStatus, "readyReplicas") }
        : {}),
    };
  }

  return {
    name,
    ...(namespace ? { namespace } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(spec ? { spec } : {}),
    ...(status ? { status } : {}),
  };
}

function getComponentPlugin(comp: ComponentResponse): string | undefined {
  return comp.spec?.plugin ?? comp.plugin;
}

function getComponentType(comp: ComponentResponse): string | undefined {
  return comp.spec?.type ?? comp.type;
}

function getComponentSettings(comp: ComponentResponse): JsonObject {
  return comp.spec?.settings ?? comp.settings ?? {};
}

async function list(args: ComponentCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      project: { kind: "string", short: "p" },
      env: { kind: "string", short: "e" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  if (parsed.positionals.length > 0) {
    throw new CliError(
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake component list [--project <p>] [--env <e>] [--json]`,
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });
  const project = resolveProject(parsed.strings["project"], ctx.server);
  const env = parsed.strings["env"]?.trim();

  if (env) {
    const raw = await ctx.client.requestJson({
      method: "GET",
      path: `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances`,
      signal: args.runtime.signal,
    });
    const instances: InstanceResponse[] = Array.isArray(raw)
      ? raw.map((item) => parseInstanceResponse(item))
      : [];

    if (parsed.booleans["json"]) {
      args.runtime.stdout.write(`${JSON.stringify(instances, null, 2)}\n`);
      return 0;
    }

    if (instances.length === 0) {
      args.runtime.stdout.write(`No instances found in "${project}/${env}".\n`);
      return 0;
    }

    const rows = instances.map((inst) => {
      const release = inst.spec?.release?.type
        ? inst.spec.release.config?.tag
          ? `${inst.spec.release.type}:${inst.spec.release.config.tag}`
          : inst.spec.release.type
        : inst.spec?.plugin && inst.spec?.type
          ? `${inst.spec.plugin}/${inst.spec.type}`
          : "-";
      const ready =
        inst.status?.readyReplicas !== undefined
          ? String(inst.status.readyReplicas)
          : "-";
      return [
        inst.name,
        inst.status?.phase ?? "Pending",
        release,
        ready,
        inst.status?.url ?? "-",
      ];
    });

    const table = formatter.formatTable({
      headers: ["NAME", "PHASE", "RELEASE", "READY", "URL"],
      rows,
    });
    args.runtime.stdout.write(`${table}\n`);
    return 0;
  }

  const raw = await ctx.client.requestJson({
    method: "GET",
    path: `/api/projects/${encodeURIComponent(project)}/components`,
    signal: args.runtime.signal,
  });
  const components: ComponentResponse[] = Array.isArray(raw)
    ? raw.map((item) => parseComponentResponse(item))
    : [];

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(components, null, 2)}\n`);
    return 0;
  }

  if (components.length === 0) {
    args.runtime.stdout.write(`No components found in project "${project}".\n`);
    return 0;
  }

  const rows = components.map((comp) => {
    const plugin = getComponentPlugin(comp);
    const type = getComponentType(comp);
    const kind =
      plugin && type
        ? `${plugin}/${type}`
        : (comp.spec?.source?.config?.image ?? "-");
    const envs =
      comp.status?.instances && comp.status.instances.length > 0
        ? comp.status.instances.join(", ")
        : "-";
    return [comp.name, kind, envs];
  });

  const table = formatter.formatTable({
    headers: ["NAME", "TYPE", "ENVIRONMENTS"],
    rows,
  });
  args.runtime.stdout.write(`${table}\n`);
  return 0;
}

async function create(args: ComponentCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      plugin: { kind: "string" },
      type: { kind: "string", short: "t" },
      settings: { kind: "string" },
      "settings-file": { kind: "string" },
      project: { kind: "string", short: "p" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  const name = parsed.positionals[0]?.trim();
  const plugin = parsed.strings["plugin"]?.trim();
  const type = parsed.strings["type"]?.trim();

  if (!name || !plugin || !type || parsed.positionals.length > 1) {
    throw new CliError(
      "Usage: moonrake component create <name> --plugin <p> --type <t> [--settings '<json>' | --settings-file <path>] [--project <p>]",
    );
  }

  const settings = readJsonObjectInput({
    inlineJson: parsed.strings["settings"],
    filePath: parsed.strings["settings-file"],
    cwd: args.runtime.cwd,
    flagName: "--settings",
    fileFlagName: "--settings-file",
    allowEmpty: true,
  });

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });
  const project = resolveProject(parsed.strings["project"], ctx.server);

  const schema = await ctx.client.requestJson({
    method: "GET",
    path: `/api/plugins/${encodeURIComponent(plugin)}/schemas/${encodeURIComponent(type)}`,
    signal: args.runtime.signal,
  });

  const validationErrors = schemaValidator.validate({
    schema,
    data: settings,
  });
  if (validationErrors.length > 0) {
    throw new CliError(
      `Invalid settings for ${plugin}/${type}:\n${schemaValidator.formatErrors(validationErrors)}`,
    );
  }

  const created = await ctx.client.requestJson({
    method: "POST",
    path: `/api/projects/${encodeURIComponent(project)}/components`,
    body: {
      name,
      plugin,
      type,
      settings,
    },
    signal: args.runtime.signal,
  });

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
    return 0;
  }

  args.runtime.stdout.write(
    `Created component "${name}" (${plugin}/${type}) in project "${project}".\n`,
  );
  return 0;
}

async function config(args: ComponentCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      settings: { kind: "string" },
      "settings-file": { kind: "string" },
      set: { kind: "string-list" },
      env: { kind: "string", short: "e" },
      project: { kind: "string", short: "p" },
      plugin: { kind: "string" },
      type: { kind: "string", short: "t" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  const name = parsed.positionals[0]?.trim();
  const setPairs = parsed.stringLists["set"] ?? [];
  const hasSettings =
    parsed.strings["settings"] !== undefined ||
    parsed.strings["settings-file"] !== undefined;

  if (
    !name ||
    parsed.positionals.length > 1 ||
    (!hasSettings && setPairs.length === 0)
  ) {
    throw new CliError(
      "Usage: moonrake component config <name> [--settings '<json>' | --settings-file <path> | --set key=val] [--env <e>] [--project <p>]",
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });
  const project = resolveProject(parsed.strings["project"], ctx.server);
  const env = parsed.strings["env"]?.trim();

  const rawComponent = await ctx.client.requestJson({
    method: "GET",
    path: `/api/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(name)}`,
    signal: args.runtime.signal,
  });
  const component = parseComponentResponse(rawComponent);
  const componentBaseSettings = getComponentSettings(component);

  let currentTargetSettings: JsonObject = componentBaseSettings;
  if (env && !hasSettings) {
    try {
      const rawInstance = await ctx.client.requestJson({
        method: "GET",
        path: `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(name)}`,
        signal: args.runtime.signal,
      });
      const instance = parseInstanceResponse(rawInstance);
      currentTargetSettings = instance.spec?.settings ?? {};
    } catch {
      currentTargetSettings = {};
    }
  }

  let nextSettings: JsonObject;
  if (hasSettings) {
    const loaded = readJsonObjectInput({
      inlineJson: parsed.strings["settings"],
      filePath: parsed.strings["settings-file"],
      cwd: args.runtime.cwd,
      flagName: "--settings",
      fileFlagName: "--settings-file",
      allowEmpty: false,
    });
    nextSettings =
      setPairs.length > 0
        ? applySetPairs({ base: loaded, pairs: setPairs })
        : loaded;
  } else {
    nextSettings = applySetPairs({
      base: currentTargetSettings,
      pairs: setPairs,
    });
  }

  const plugin =
    parsed.strings["plugin"]?.trim() ?? getComponentPlugin(component);
  const type = parsed.strings["type"]?.trim() ?? getComponentType(component);

  if (plugin && type) {
    const schema = await ctx.client.requestJson({
      method: "GET",
      path: `/api/plugins/${encodeURIComponent(plugin)}/schemas/${encodeURIComponent(type)}`,
      signal: args.runtime.signal,
    });

    const hasBaseSettings = Object.keys(componentBaseSettings).length > 0;
    const dataToValidate =
      env && hasBaseSettings
        ? deepMergeObjects(componentBaseSettings, nextSettings)
        : nextSettings;

    const validationErrors = schemaValidator.validate({
      schema,
      data: dataToValidate,
      ignoreRequired: Boolean(env && !hasBaseSettings),
    });

    if (validationErrors.length > 0) {
      throw new CliError(
        `Invalid settings for ${plugin}/${type}:\n${schemaValidator.formatErrors(validationErrors)}`,
      );
    }
  }

  const targetPath = env
    ? `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(name)}`
    : `/api/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(name)}`;

  const updated = await ctx.client.requestJson({
    method: "PATCH",
    path: targetPath,
    body: { settings: nextSettings },
    signal: args.runtime.signal,
  });

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    return 0;
  }

  const scopeLabel = env ? `${project}/${env}` : project;
  args.runtime.stdout.write(
    `Updated settings for component "${name}" in "${scopeLabel}".\n`,
  );
  return 0;
}

async function dispatch(args: ComponentCommandArgs): Promise<number> {
  const [subcommand, ...rest] = args.argv;
  switch (subcommand) {
    case "list":
    case "ls":
      return list({ ...args, argv: rest });
    case "create":
      return create({ ...args, argv: rest });
    case "config":
      return config({ ...args, argv: rest });
    case undefined:
    case "help":
    case "--help":
    case "-h":
      args.runtime.stdout.write(
        [
          "Usage: moonrake component <command> [options]",
          "",
          "Commands:",
          "  list    List components in a project (or instances with --env <e>)",
          "  create  Create a plugin-backed component with schema validation",
          "  config  Update component or environment instance settings",
          "",
        ].join("\n"),
      );
      return 0;
    default:
      throw new CliError(
        `Unknown component subcommand "${subcommand}". Run "moonrake component --help" for usage.`,
      );
  }
}

export const componentCommands = {
  dispatch,
  list,
  create,
  config,
};
