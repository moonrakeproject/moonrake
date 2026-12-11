import { CliError } from "./types.ts";

export type FlagKind = "boolean" | "string" | "string-list";

export interface FlagDefinition {
  kind: FlagKind;
  short?: string;
}

export interface ParseArgsInput {
  argv: readonly string[];
  flags: Record<string, FlagDefinition>;
}

export interface ParsedArgs {
  positionals: string[];
  booleans: Record<string, boolean>;
  strings: Record<string, string>;
  stringLists: Record<string, string[]>;
}

export function parseCommandArgs(args: ParseArgsInput): ParsedArgs {
  const positionals: string[] = [];
  const booleans: Record<string, boolean> = {};
  const strings: Record<string, string> = {};
  const stringLists: Record<string, string[]> = {};

  const shortMap = new Map<string, string>();
  for (const [name, def] of Object.entries(args.flags)) {
    if (def.short) {
      shortMap.set(def.short, name);
    }
  }

  let endOfFlags = false;
  for (let i = 0; i < args.argv.length; i++) {
    const token = args.argv[i];
    if (token === undefined) {
      continue;
    }

    if (endOfFlags) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      endOfFlags = true;
      continue;
    }

    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      const name = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : raw.slice(eqIdx + 1);

      const def = args.flags[name];
      if (!def) {
        throw new CliError(`Unknown flag "--${name}".`);
      }

      if (def.kind === "boolean") {
        if (inlineValue !== undefined) {
          if (inlineValue === "true") {
            booleans[name] = true;
          } else if (inlineValue === "false") {
            booleans[name] = false;
          } else {
            throw new CliError(
              `Flag "--${name}" expects a boolean value ("true" or "false"), got "${inlineValue}".`,
            );
          }
        } else {
          booleans[name] = true;
        }
        continue;
      }

      const value = inlineValue ?? args.argv[i + 1];
      if (value === undefined) {
        throw new CliError(`Flag "--${name}" requires a value.`);
      }
      if (inlineValue === undefined) {
        i += 1;
      }

      if (def.kind === "string") {
        strings[name] = value;
      } else {
        const list = stringLists[name] ?? [];
        list.push(value);
        stringLists[name] = list;
      }
      continue;
    }

    if (token.startsWith("-") && token.length === 2) {
      const short = token.slice(1);
      const longName = shortMap.get(short);
      if (!longName) {
        throw new CliError(`Unknown flag "-${short}".`);
      }
      const def = args.flags[longName];
      if (!def) {
        throw new CliError(`Unknown flag "-${short}".`);
      }
      if (def.kind === "boolean") {
        booleans[longName] = true;
        continue;
      }
      const value = args.argv[i + 1];
      if (value === undefined) {
        throw new CliError(`Flag "-${short}" requires a value.`);
      }
      i += 1;
      if (def.kind === "string") {
        strings[longName] = value;
      } else {
        const list = stringLists[longName] ?? [];
        list.push(value);
        stringLists[longName] = list;
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, booleans, strings, stringLists };
}
