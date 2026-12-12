import { parseCommandArgs } from "../args.ts";
import {
  readJsonObjectInput,
  resolveClientContext,
  resolveEnvironment,
  resolveProject,
} from "../context.ts";
import { formatter } from "../format.ts";
import {
  CliError,
  type CliRuntime,
  isRecord,
  readString,
  type SseEvent,
} from "../types.ts";

export interface ActionCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
}

function parseActionTarget(raw: string): { plugin?: string; action: string } {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { action: trimmed };
  }
  const plugin = trimmed.slice(0, slashIdx).trim();
  const action = trimmed.slice(slashIdx + 1).trim();
  if (plugin.length === 0 || action.length === 0 || action.includes("/")) {
    throw new CliError(
      `Invalid action target "${raw}". Expected "<plugin>/<action>" or "<action>".`,
    );
  }
  return { plugin, action };
}

function formatStreamEvent(event: SseEvent, asJson: boolean): string {
  if (asJson) {
    try {
      const parsed: unknown = JSON.parse(event.data);
      if (event.event && event.event !== "message") {
        return JSON.stringify({ event: event.event, data: parsed });
      }
      return JSON.stringify(parsed);
    } catch {
      return JSON.stringify({
        ...(event.event ? { event: event.event } : {}),
        data: event.data,
      });
    }
  }

  let parsed: unknown;
  let isJson = false;
  try {
    parsed = JSON.parse(event.data);
    isJson = true;
  } catch {
    isJson = false;
  }

  const prefix =
    event.event && event.event !== "message" ? `[${event.event}] ` : "";

  if (isJson && isRecord(parsed)) {
    const target =
      Object.keys(parsed).length === 1 && Object.hasOwn(parsed, "data")
        ? parsed["data"]
        : parsed;
    if (typeof target === "string") {
      return `${prefix}${target}`;
    }
    if (isRecord(target)) {
      const line =
        readString(target, "line") ??
        readString(target, "message") ??
        readString(target, "text");
      if (line !== undefined) {
        return `${prefix}${line}`;
      }
    }
    return `${prefix}${JSON.stringify(target)}`;
  }

  return `${prefix}${event.data}`;
}

function parseStreamErrorEvent(event: SseEvent): string | undefined {
  if (event.event !== "error") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(event.data);
    if (isRecord(parsed)) {
      const nested = parsed["error"];
      if (isRecord(nested)) {
        const code = readString(nested, "code");
        const message = readString(nested, "message");
        if (code && message) {
          return `Error (${code}): ${message}`;
        }
        if (message) {
          return `Error: ${message}`;
        }
      }
      const message = readString(parsed, "message");
      if (message) {
        return `Error: ${message}`;
      }
    }
  } catch {
    // Fall through to raw text.
  }
  return `Error: ${event.data}`;
}

function extractComponentPlugin(rawComponent: unknown): string | undefined {
  if (!isRecord(rawComponent)) {
    return undefined;
  }
  const topPlugin = readString(rawComponent, "plugin");
  if (topPlugin) {
    return topPlugin;
  }
  const spec = rawComponent["spec"];
  if (isRecord(spec)) {
    return readString(spec, "plugin");
  }
  return undefined;
}

async function run(args: ActionCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      input: { kind: "string", short: "i" },
      "input-file": { kind: "string" },
      env: { kind: "string", short: "e" },
      project: { kind: "string", short: "p" },
      json: { kind: "boolean" },
      url: { kind: "string", short: "u" },
    },
  });

  const componentName = parsed.positionals[0]?.trim();
  const targetArg = parsed.positionals[1]?.trim();

  if (!componentName || !targetArg || parsed.positionals.length > 2) {
    throw new CliError(
      "Usage: moonrake action <component> [<plugin>/]<action> [--input '<json>' | --input-file <path>] [--env <e>] [--project <p>] [--json]",
    );
  }

  const input = readJsonObjectInput({
    inlineJson: parsed.strings["input"],
    filePath: parsed.strings["input-file"],
    cwd: args.runtime.cwd,
    flagName: "--input",
    fileFlagName: "--input-file",
    allowEmpty: true,
  });

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });
  const project = resolveProject(parsed.strings["project"], ctx.server);
  const env = resolveEnvironment(parsed.strings["env"], ctx.server);

  const target = parseActionTarget(targetArg);
  let pluginName = target.plugin;

  if (!pluginName) {
    const rawComponent = await ctx.client.requestJson({
      method: "GET",
      path: `/api/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(componentName)}`,
      signal: args.runtime.signal,
    });
    pluginName = extractComponentPlugin(rawComponent);
    if (!pluginName) {
      throw new CliError(
        `Could not infer plugin for component "${componentName}". Specify "<plugin>/${target.action}" explicitly.`,
      );
    }
  }

  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort();
  };
  if (args.runtime.signal) {
    if (args.runtime.signal.aborted) {
      controller.abort();
    } else {
      args.runtime.signal.addEventListener("abort", onParentAbort, {
        once: true,
      });
    }
  }

  const onSigint = (): void => {
    controller.abort();
  };
  process.on("SIGINT", onSigint);

  try {
    const result = await ctx.client.requestStream({
      method: "POST",
      path: `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/components/${encodeURIComponent(componentName)}/actions/${encodeURIComponent(pluginName)}/${encodeURIComponent(target.action)}`,
      body: input,
      signal: controller.signal,
    });

    const asJson = parsed.booleans["json"] === true;

    if (result.kind === "sse") {
      let hadStreamError = false;
      try {
        for await (const event of result.stream) {
          const streamError = parseStreamErrorEvent(event);
          if (streamError && !asJson) {
            args.runtime.stderr.write(`${streamError}\n`);
            hadStreamError = true;
            continue;
          }
          if (event.event === "error") {
            hadStreamError = true;
          }
          args.runtime.stdout.write(`${formatStreamEvent(event, asJson)}\n`);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          throw err;
        }
      }
      return hadStreamError ? 1 : 0;
    }

    if (result.kind === "json") {
      args.runtime.stdout.write(
        `${formatter.formatActionResult(result.data, asJson)}\n`,
      );
      return 0;
    }

    if (result.kind === "text") {
      args.runtime.stdout.write(`${result.text}\n`);
      return 0;
    }

    return 0;
  } catch (err) {
    if (controller.signal.aborted && !args.runtime.signal?.aborted) {
      return 0;
    }
    throw err;
  } finally {
    process.off("SIGINT", onSigint);
    args.runtime.signal?.removeEventListener("abort", onParentAbort);
  }
}

export const actionCommands = {
  run,
};
