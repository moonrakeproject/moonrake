import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixturesDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(fixturesDir, "..", "..");
const nodeModulesDir = join(fixturesDir, "node_modules");

const links = [
  {
    name: "@moonrake/plugin",
    target: join(repoRoot, "packages", "plugin"),
  },
  {
    name: "@moonrake/ui",
    target: join(repoRoot, "packages", "ui"),
  },
  {
    name: "zod",
    target: join(repoRoot, "packages", "plugin", "node_modules", "zod"),
  },
  {
    name: "vite",
    target: join(repoRoot, "apps", "web", "node_modules", "vite"),
  },
  {
    name: "react",
    target: join(repoRoot, "apps", "web", "node_modules", "react"),
  },
  {
    name: "react-dom",
    target: join(repoRoot, "apps", "web", "node_modules", "react-dom"),
  },
  {
    name: "@types/react",
    target: join(repoRoot, "apps", "web", "node_modules", "@types", "react"),
  },
  {
    name: "@types/react-dom",
    target: join(
      repoRoot,
      "apps",
      "web",
      "node_modules",
      "@types",
      "react-dom",
    ),
  },
];

const linkType = process.platform === "win32" ? "junction" : "dir";

for (const { name, target } of links) {
  if (!existsSync(target)) {
    throw new Error(
      `Missing workspace dependency "${name}" at "${target}". Run "pnpm install --frozen-lockfile" first.`,
    );
  }
  const dest = join(nodeModulesDir, ...name.split("/"));
  mkdirSync(dirname(dest), { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  symlinkSync(target, dest, linkType);
}

console.log(
  `Linked ${links.length} E2E fixture dependencies into ${nodeModulesDir}`,
);
