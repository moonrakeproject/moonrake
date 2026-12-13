import * as clack from "@clack/prompts";
import pc from "picocolors";
import { confirmPrompt } from "./prompt.ts";
import { CliError, type CliRuntime } from "./types.ts";

export interface UiSpinner {
  start(message: string): void;
  message(message: string): void;
  stop(message?: string): void;
  error(message?: string): void;
}

export interface UiTextArgs {
  message: string;
  placeholder?: string;
  defaultValue?: string;
  validate?: (value: string | undefined) => string | Error | undefined;
}

export interface UiConfirmArgs {
  message: string;
  initialValue?: boolean;
}

export interface CliUi {
  readonly interactive: boolean;
  readonly color: boolean;
  readonly pc: ReturnType<typeof pc.createColors>;
  intro(title: string): void;
  outro(message: string): void;
  cancel(message: string): void;
  info(message: string): void;
  step(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  note(message: string, title?: string): void;
  spinner(): UiSpinner;
  text(args: UiTextArgs): Promise<string>;
  confirm(args: UiConfirmArgs): Promise<boolean>;
}

export function isInteractiveRuntime(runtime: CliRuntime): boolean {
  if (runtime.interactive !== undefined) {
    return runtime.interactive;
  }
  const ci = runtime.env["CI"];
  if (ci !== undefined && ci.length > 0 && ci !== "0" && ci !== "false") {
    return false;
  }
  return (
    runtime.stdout === process.stdout &&
    Boolean(process.stdout.isTTY) &&
    Boolean(process.stdin.isTTY)
  );
}

export function isColorEnabled(runtime: CliRuntime): boolean {
  if (runtime.color !== undefined) {
    return runtime.color;
  }
  if (
    runtime.env["NO_COLOR"] !== undefined &&
    runtime.env["NO_COLOR"].length > 0
  ) {
    return false;
  }
  const forceColor = runtime.env["FORCE_COLOR"];
  if (forceColor !== undefined && forceColor !== "0" && forceColor !== "") {
    return true;
  }
  return runtime.stdout === process.stdout && Boolean(process.stdout.isTTY);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function createUi(runtime: CliRuntime): CliUi {
  const interactive = isInteractiveRuntime(runtime);
  const color = isColorEnabled(runtime);
  const colors = pc.createColors(color);

  return {
    interactive,
    color,
    pc: colors,

    intro(title: string): void {
      if (interactive) {
        clack.intro(colors.bgCyan(colors.black(` ${title} `)));
      }
    },

    outro(message: string): void {
      if (interactive) {
        clack.outro(message);
      } else {
        runtime.stdout.write(`${message}\n`);
      }
    },

    cancel(message: string): void {
      if (interactive) {
        clack.cancel(message);
      } else {
        runtime.stderr.write(`${message}\n`);
      }
    },

    info(message: string): void {
      if (interactive) {
        clack.log.info(message);
      } else {
        runtime.stdout.write(`${message}\n`);
      }
    },

    step(message: string): void {
      if (interactive) {
        clack.log.step(message);
      } else {
        runtime.stdout.write(`${message}\n`);
      }
    },

    success(message: string): void {
      if (interactive) {
        clack.log.success(message);
      } else {
        runtime.stdout.write(`${message}\n`);
      }
    },

    warn(message: string): void {
      if (interactive) {
        clack.log.warn(message);
      } else {
        runtime.stderr.write(`Warning: ${message}\n`);
      }
    },

    error(message: string): void {
      if (interactive) {
        clack.log.error(message);
      } else {
        runtime.stderr.write(`Error: ${message}\n`);
      }
    },

    note(message: string, title?: string): void {
      if (interactive) {
        clack.note(message, title);
      } else {
        if (title) {
          runtime.stdout.write(`${title}:\n`);
        }
        for (const line of message.split("\n")) {
          runtime.stdout.write(`  ${line}\n`);
        }
      }
    },

    spinner(): UiSpinner {
      if (!interactive) {
        return {
          start() {},
          message() {},
          stop() {},
          error() {},
        };
      }
      const s = clack.spinner();
      let active = false;
      return {
        start(message: string) {
          active = true;
          s.start(message);
        },
        message(message: string) {
          if (active) {
            s.message(message);
          }
        },
        stop(message?: string) {
          if (active) {
            active = false;
            s.stop(message);
          }
        },
        error(message?: string) {
          if (active) {
            active = false;
            s.error(message);
          }
        },
      };
    },

    async text(args: UiTextArgs): Promise<string> {
      if (interactive) {
        const result = await clack.text({
          message: args.message,
          placeholder: args.placeholder,
          defaultValue: args.defaultValue,
          validate: args.validate,
        });
        if (clack.isCancel(result)) {
          clack.cancel("Operation cancelled.");
          throw new CliError("Operation cancelled.", 130);
        }
        return result;
      }
      return (await runtime.prompt(`${args.message} `)).trim();
    },

    async confirm(args: UiConfirmArgs): Promise<boolean> {
      if (interactive) {
        const result = await clack.confirm({
          message: args.message,
          initialValue: args.initialValue,
        });
        if (clack.isCancel(result)) {
          clack.cancel("Operation cancelled.");
          throw new CliError("Operation cancelled.", 130);
        }
        return result;
      }
      return confirmPrompt({
        question: args.message,
        prompt: runtime.prompt,
        defaultValue: args.initialValue,
      });
    },
  };
}

export const cliUi = {
  create: createUi,
  isInteractive: isInteractiveRuntime,
  isColorEnabled,
  formatBytes,
};
