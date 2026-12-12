import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

function resolveBashExecutable() {
  if (process.platform !== "win32") {
    return "bash";
  }

  const candidates = [];
  if (process.env.GIT_BASH) {
    candidates.push(process.env.GIT_BASH);
  }
  if (process.env.ProgramFiles) {
    candidates.push(
      join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
      join(process.env.ProgramFiles, "Git", "usr", "bin", "bash.exe"),
    );
  }
  const whereGit = spawnSync("where.exe", ["git"], { encoding: "utf8" });
  if (whereGit.status === 0 && whereGit.stdout) {
    for (const line of whereGit.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const gitRoot = dirname(dirname(trimmed));
      candidates.push(
        join(gitRoot, "bin", "bash.exe"),
        join(gitRoot, "usr", "bin", "bash.exe"),
      );
    }
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  console.error(
    "Git Bash was not found. Install Git for Windows (or set GIT_BASH) to run shell scripts on Windows.",
  );
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("Usage: node hack/run-bash.mjs <script> [args...]");
  process.exit(2);
}

const bash = resolveBashExecutable();
const result = spawnSync(bash, args, {
  stdio: "inherit",
  env: {
    ...process.env,
    // Prevent Git Bash from rewriting Kubernetes/Helm paths like /api or /healthz.
    MSYS_NO_PATHCONV: "1",
  },
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
