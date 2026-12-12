import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixturesDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(fixturesDir, "..", "..");
const cliBinPath = join(repoRoot, "packages", "cli", "dist", "bin.js");
const echoSrcDir = join(fixturesDir, "echo-plugin");
const brokenSrcDir = join(fixturesDir, "broken-plugin");
const v2MigrationScript = join(
  echoSrcDir,
  "v2",
  "migrations",
  "echo",
  "0002_rename_greeting.jq",
);

function parseArgs(argv) {
  const result = {
    pushRegistry: undefined,
    image: "moonrake-e2e-echo-backend:1.0.0",
    insecure: false,
    outBase: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push-registry" && argv[i + 1]) {
      result.pushRegistry = argv[i + 1].replace(/\/+$/, "");
      i += 1;
    } else if (arg === "--image" && argv[i + 1]) {
      result.image = argv[i + 1];
      i += 1;
    } else if (arg === "--out" && argv[i + 1]) {
      result.outBase = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--insecure") {
      result.insecure = true;
    }
  }
  return result;
}

function runCli(args, cwd) {
  const proc = spawnSync(process.execPath, [cliBinPath, ...args], {
    cwd,
    stdio: "inherit",
  });
  if (proc.error) {
    throw proc.error;
  }
  if (proc.status !== 0) {
    throw new Error(
      `moonrake ${args.join(" ")} failed with exit code ${String(proc.status)}`,
    );
  }
}

function linkNodeModules(targetDir) {
  const srcNodeModules = join(fixturesDir, "node_modules");
  if (!existsSync(srcNodeModules)) {
    throw new Error(
      `Missing ${srcNodeModules}. Run "node e2e/fixtures/link-deps.mjs" first.`,
    );
  }
  const destNodeModules = join(targetDir, "node_modules");
  rmSync(destNodeModules, { recursive: true, force: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(srcNodeModules, destNodeModules, linkType);
}

function stageEchoVariant(args) {
  const stageDir = mkdtempSync(
    join(tmpdir(), `moonrake-echo-${args.version}-`),
  );
  cpSync(echoSrcDir, stageDir, {
    recursive: true,
    filter: (src) =>
      !src.includes(".moonrake") && !src.includes("node_modules"),
  });
  linkNodeModules(stageDir);

  // Update component.ts to v2 schema (greeting -> message).
  const compPath = join(stageDir, "src", "component.ts");
  let compSrc = readFileSync(compPath, "utf8");
  compSrc = compSrc.replace(
    /greeting:\s*z\.string\(\)\.default\("hello"\)\.meta\(\{[\s\S]*?\}\),/,
    `message: z.string().default("hello").meta({
    title: "Message",
    description: "Message returned by the echo responder (migrated from greeting in v2)",
    widget: "text",
    group: "General",
  }),`,
  );
  writeFileSync(compPath, compSrc, "utf8");

  // Update plugin.ts version and optional expanded permissions.
  const pluginPath = join(stageDir, "src", "plugin.ts");
  let pluginSrc = readFileSync(pluginPath, "utf8");
  pluginSrc = pluginSrc.replace(
    'version: "1.0.0"',
    `version: "${args.version}"`,
  );
  if (args.expandedPermissions) {
    pluginSrc = pluginSrc.replace(
      `  permissions: [
    {
      apiGroups: [""],
      resources: ["configmaps"],
      verbs: ["get", "list"],
    },
  ],`,
      `  permissions: [
    {
      apiGroups: [""],
      resources: ["configmaps"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: ["batch"],
      resources: ["jobs"],
      verbs: ["get", "list", "create"],
    },
  ],`,
    );
  }
  writeFileSync(pluginPath, pluginSrc, "utf8");

  // Update package.json and Chart.yaml versions.
  const pkgPath = join(stageDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = args.version;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  const chartPath = join(stageDir, "charts", "echo", "Chart.yaml");
  const chartSrc = readFileSync(chartPath, "utf8").replace(
    "version: 1.0.0",
    `version: ${args.version}`,
  );
  writeFileSync(chartPath, chartSrc, "utf8");

  // Generate v2 snapshot with `moonrake migrate --yes`, then install the real gojq rename script.
  runCli(["migrate", "--dir", stageDir, "--yes"], stageDir);

  const journalPath = join(stageDir, "migrations", "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const v2Entry = journal.entries.find(
    (entry) => entry.componentType === "echo" && entry.schemaVersion === 2,
  );
  if (!v2Entry) {
    throw new Error("Expected v2 migration journal entry for echo component");
  }
  // Remove auto-generated script if its tag differs from 0002_rename_greeting.
  if (v2Entry.script) {
    rmSync(join(stageDir, "migrations", ...v2Entry.script.split("/")), {
      force: true,
    });
  }
  v2Entry.tag = "0002_rename_greeting";
  v2Entry.script = "echo/0002_rename_greeting.jq";
  writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, "utf8");

  const targetJq = join(
    stageDir,
    "migrations",
    "echo",
    "0002_rename_greeting.jq",
  );
  mkdirSync(dirname(targetJq), { recursive: true });
  writeFileSync(targetJq, readFileSync(v2MigrationScript, "utf8"), "utf8");

  return stageDir;
}

function buildAndMaybePush(args) {
  const cliArgs = ["build", "--dir", args.dir];
  if (args.outDir) {
    cliArgs.push("--out", args.outDir);
  }
  if (args.image) {
    cliArgs.push("--image", args.image);
  }
  if (args.pushRef) {
    cliArgs.push("--push", args.pushRef);
    if (args.insecure) {
      cliArgs.push("--insecure");
    }
  }
  runCli(cliArgs, args.dir);
}

const opts = parseArgs(process.argv.slice(2));
const pushRefFor = (name, tag) =>
  opts.pushRegistry ? `${opts.pushRegistry}/plugin-${name}:${tag}` : undefined;
const outFor = (label) =>
  opts.outBase ? join(opts.outBase, label) : undefined;

// 1. echo v1.0.0
buildAndMaybePush({
  dir: echoSrcDir,
  image: opts.image,
  outDir: outFor("echo-v1"),
  pushRef: pushRefFor("echo", "1.0.0"),
  insecure: opts.insecure,
});

// 2. echo v2.0.0 (gojq v1 -> v2 schema migration: greeting -> message)
const echoV2Dir = stageEchoVariant({
  version: "2.0.0",
  expandedPermissions: false,
});
try {
  buildAndMaybePush({
    dir: echoV2Dir,
    image: opts.image,
    outDir: outFor("echo-v2"),
    pushRef: pushRefFor("echo", "2.0.0"),
    insecure: opts.insecure,
  });
} finally {
  rmSync(echoV2Dir, { recursive: true, force: true });
}

// 3. echo v2.1.0 (v2 schema + expanded batch/jobs RBAC for PendingApproval test)
const echoV2PermsDir = stageEchoVariant({
  version: "2.1.0",
  expandedPermissions: true,
});
try {
  buildAndMaybePush({
    dir: echoV2PermsDir,
    image: opts.image,
    outDir: outFor("echo-v2-perms"),
    pushRef: pushRefFor("echo", "2.1.0"),
    insecure: opts.insecure,
  });
} finally {
  rmSync(echoV2PermsDir, { recursive: true, force: true });
}

// 4. broken v1.0.0 (browser fault-isolation fixture)
buildAndMaybePush({
  dir: brokenSrcDir,
  outDir: outFor("broken-v1"),
  pushRef: pushRefFor("broken", "1.0.0"),
  insecure: opts.insecure,
});
