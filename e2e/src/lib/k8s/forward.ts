import { spawn } from "node:child_process";

import { KUBECONFIG } from "../../../config.ts";

export interface ForwardArgs {
  namespace: string;
  service: string;
  port: number;
}

export interface Forward {
  url: string;
  close: () => void;
}

export async function forward(input: ForwardArgs): Promise<Forward> {
  const child = spawn("kubectl", [
    "--kubeconfig",
    KUBECONFIG,
    "-n",
    input.namespace,
    "port-forward",
    `svc/${input.service}`,
    `:${input.port}`,
  ]);

  const localPort = await new Promise<number>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(`port-forward to ${input.service} timed out: ${output}`),
      );
    }, 30_000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(`port-forward to ${input.service} exited ${code}: ${output}`),
      );
    });
  });

  return { url: `http://127.0.0.1:${localPort}`, close: () => child.kill() };
}
