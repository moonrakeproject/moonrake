import { createInterface } from "node:readline/promises";
import type { OutputStream, PromptReader } from "./types.ts";

export interface ConfirmPromptArgs {
  question: string;
  prompt: PromptReader;
  defaultValue?: boolean;
}

export function createTerminalPrompt(stdout: OutputStream): PromptReader {
  return async (question: string): Promise<string> => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      if (stdout !== process.stdout) {
        stdout.write(question);
        return await rl.question("");
      }
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
}

export async function confirmPrompt(args: ConfirmPromptArgs): Promise<boolean> {
  const hint = args.defaultValue ? "[Y/n]" : "[y/N]";
  const answer = await args.prompt(`${args.question} ${hint} `);
  const normalized = answer.trim().toLowerCase();
  if (normalized.length === 0) {
    return args.defaultValue === true;
  }
  return normalized === "y" || normalized === "yes";
}
