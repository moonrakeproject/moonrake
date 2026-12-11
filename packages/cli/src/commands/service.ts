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
  isRecord,
  type JsonObject,
  readNumber,
  readString,
  readStringArray,
  type ServiceInstanceResponse,
  type ServiceResponse,
} from "../types.ts";

export interface ServiceCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
}

function parseServiceResponse(raw: unknown): ServiceResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid service response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const createdAt = readString(raw, "createdAt");
  const topPlugin = readString(raw, "plugin");
  const topType = readString(raw, "type");
  const topSettings = isRecord(raw["settings"]) ? raw["settings"] : undefined;

  const rawSpec = isRecord(raw["spec"]) ? raw["spec"] : undefined;
  let spec: ServiceResponse["spec"];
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

function parseServiceInstanceResponse(raw: unknown): ServiceInstanceResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid service instance response from server.");
  }
  const name = readString(raw, "name") ?? "";
  const namespace = readString(raw, "namespace");
  const createdAt = readString(raw, "createdAt");

  const rawSpec = isRecord(raw["spec"]) ? raw["spec"] : undefined;
  let spec: ServiceInstanceResponse["spec"];
  if (rawSpec) {
    const rawRelease = isRecord(rawSpec["release"])
      ? rawSpec["release"]
      : undefined;
    const rawReleaseCfg =
      rawRelease && isRecord(rawRelease["config"])
        ? rawRelease["config"]
        : undefined;
    spec = {
      ...(readString(rawSpec, "service")
        ? { service: readString(rawSpec, "service") }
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
  let status: ServiceInstanceResponse["status"];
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

function getServicePlugin(svc: ServiceResponse): string | undefined {
  return svc.spec?.plugin ?? svc.plugin;
}

function getServiceType(svc: ServiceResponse): string | undefined {
  return svc.spec?.type ?? svc.type;
}

function getServiceSettings(svc: ServiceResponse): JsonObject {
  return svc.spec?.settings ?? svc.settings ?? {};
}

async function list(args: ServiceCommandArgs): Promise<number> {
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
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake service list [--project <p>] [--env <e>] [--json]`,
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
    const instances: ServiceInstanceResponse[] = Array.isArray(raw)
      ? raw.map((item) => parseServiceInstanceResponse(item))
      : [];

    if (parsed.booleans["json"]) {
      args.runtime.stdout.write(`${JSON.stringify(instances, null, 2)}\n`);
      return 0;
    }

    if (instances.length === 0) {
      args.runtime.stdout.write(
        `No service instances found in "${project}/${env}".\n`,
      );
      return 0;
    }

    const rows = instances.map((si) => {
      const release = si.spec?.release?.type
        ? si.spec.release.config?.tag
          ? `${si.spec.release.type}:${si.spec.release.config.tag}`
          : si.spec.release.type
        : si.spec?.plugin && si.spec?.type
          ? `${si.spec.plugin}/${si.spec.type}`
          : "-";
      const ready =
        si.status?.readyReplicas !== undefined
          ? String(si.status.readyReplicas)
          : "-";
      return [
        si.name,
        si.status?.phase ?? "Pending",
        release,
        ready,
        si.status?.url ?? "-",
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
    path: `/api/projects/${encodeURIComponent(project)}/services`,
    signal: args.runtime.signal,
  });
  const services: ServiceResponse[] = Array.isArray(raw)
    ? raw.map((item) => parseServiceResponse(item))
    : [];

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(`${JSON.stringify(services, null, 2)}\n`);
    return 0;
  }

  if (services.length === 0) {
    args.runtime.stdout.write(`No services found in project "${project}".\n`);
    return 0;
  }

  const rows = services.map((svc) => {
    const plugin = getServicePlugin(svc);
    const type = getServiceType(svc);
    const kind =
      plugin && type
        ? `${plugin}/${type}`
        : (svc.spec?.source?.config?.image ?? "-");
    const envs =
      svc.status?.instances && svc.status.instances.length > 0
        ? svc.status.instances.join(", ")
        : "-";
    return [svc.name, kind, envs];
  });

  const table = formatter.formatTable({
    headers: ["NAME", "TYPE", "ENVIRONMENTS"],
    rows,
  });
  args.runtime.stdout.write(`${table}\n`);
  return 0;
}

async function create(args: ServiceCommandArgs): Promise<number> {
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
      "Usage: moonrake service create <name> --plugin <p> --type <t> [--settings '<json>' | --settings-file <path>] [--project <p>]",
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
    path: `/api/projects/${encodeURIComponent(project)}/services`,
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
    `Created service "${name}" (${plugin}/${type}) in project "${project}".\n`,
  );
  return 0;
}

async function config(args: ServiceCommandArgs): Promise<number> {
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
      "Usage: moonrake service config <name> [--settings '<json>' | --settings-file <path> | --set key=val] [--env <e>] [--project <p>]",
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });
  const project = resolveProject(parsed.strings["project"], ctx.server);
  const env = parsed.strings["env"]?.trim();

  const rawService = await ctx.client.requestJson({
    method: "GET",
    path: `/api/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(name)}`,
    signal: args.runtime.signal,
  });
  const service = parseServiceResponse(rawService);
  const serviceBaseSettings = getServiceSettings(service);

  let currentTargetSettings: JsonObject = serviceBaseSettings;
  if (env && !hasSettings) {
    try {
      const rawInstance = await ctx.client.requestJson({
        method: "GET",
        path: `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(name)}`,
        signal: args.runtime.signal,
      });
      const instance = parseServiceInstanceResponse(rawInstance);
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

  const plugin = parsed.strings["plugin"]?.trim() ?? getServicePlugin(service);
  const type = parsed.strings["type"]?.trim() ?? getServiceType(service);

  if (plugin && type) {
    const schema = await ctx.client.requestJson({
      method: "GET",
      path: `/api/plugins/${encodeURIComponent(plugin)}/schemas/${encodeURIComponent(type)}`,
      signal: args.runtime.signal,
    });

    const hasBaseSettings = Object.keys(serviceBaseSettings).length > 0;
    const dataToValidate =
      env && hasBaseSettings
        ? deepMergeObjects(serviceBaseSettings, nextSettings)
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
    : `/api/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(name)}`;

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
    `Updated settings for service "${name}" in "${scopeLabel}".\n`,
  );
  return 0;
}

async function dispatch(args: ServiceCommandArgs): Promise<number> {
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
          "Usage: moonrake service <command> [options]",
          "",
          "Commands:",
          "  list    List services in a project (or instances with --env <e>)",
          "  create  Create a plugin-backed service with schema validation",
          "  config  Update service or environment instance settings",
          "",
        ].join("\n"),
      );
      return 0;
    default:
      throw new CliError(
        `Unknown service subcommand "${subcommand}". Run "moonrake service --help" for usage.`,
      );
  }
}

export const serviceCommands = {
  dispatch,
  list,
  create,
  config,
};
