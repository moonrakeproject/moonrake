import { execFileSync } from "node:child_process";

/** How finished a release is: a pre-release label, or stable. */
export type Stage = "alpha" | "beta" | "rc" | "stable";

export interface Release {
  /** Without the v, such as 0.1.0-alpha.1. */
  version: string;
  /** The git tag, such as v0.1.0-alpha.1. */
  tag: string;
  stage: Stage;
  /** The GitHub release page. */
  url: string;
}

const repository = "https://github.com/moonrakeproject/moonrake";
const pattern = /^v?(\d+\.\d+\.\d+)(?:-(alpha|beta|rc)\.\d+)?$/;

const labels: Record<Stage, string> = {
  alpha: "Alpha",
  beta: "Beta",
  rc: "Release candidate",
  stable: "Stable",
};

function toStage(label: string | undefined): Stage {
  switch (label) {
    case "alpha":
    case "beta":
    case "rc":
      return label;
    default:
      return "stable";
  }
}

/** Parses a version or tag such as v0.1.0-alpha.1; undefined if it is not one. */
function parse(value: string): Release | undefined {
  const trimmed = value.trim();
  const match = pattern.exec(trimmed);
  if (!match) return undefined;
  const version = trimmed.replace(/^v/, "");
  return {
    version,
    tag: `v${version}`,
    stage: toStage(match[2]),
    url: `${repository}/releases/tag/v${version}`,
  };
}

function newestTag(): string | undefined {
  try {
    return execFileSync(
      "git",
      ["describe", "--tags", "--abbrev=0", "--match", "v*"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  } catch {
    return undefined;
  }
}

/**
 * The release the site describes: MOONRAKE_VERSION, which the Pages workflow
 * sets to the newest GitHub release, or else the newest v* tag in git.
 * Undefined when there is neither, such as in a fresh clone without tags.
 */
function current(): Release | undefined {
  const value = process.env.MOONRAKE_VERSION || newestTag();
  return value ? parse(value) : undefined;
}

/** A human name for a stage, such as "Alpha". */
function label(stage: Stage): string {
  return labels[stage];
}

export const release = { current, parse, label };
