import { createInterface } from "node:readline/promises";
import type { OutputStream, PromptReader } from "./types.ts";

export interface ConfirmPromptArgs {
  question: string;
  prompt: PromptReader;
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
  const answer = await args.prompt(`${args.question} [y/N] `);
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}
