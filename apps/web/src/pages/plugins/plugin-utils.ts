import type { StatusTone, TreeNode } from "@moonrake/ui";
import { BoxIcon, FolderIcon, LayersIcon } from "lucide-react";
import { createElement } from "react";
import type * as api from "@/lib/api";

export interface PhaseMeta {
  label: string;
  tone: StatusTone;
  dot: boolean;
  pulse: boolean;
}

export interface ValidateOciRefResult {
  valid: boolean;
  error?: string;
}

export interface CapabilityMeta {
  capability: api.PluginCapability;
  label: string;
  description: string;
  mutating: boolean;
}

function getPhaseMeta(phase: string): PhaseMeta {
  switch (phase) {
    case "Ready":
      return { label: "Ready", tone: "success", dot: true, pulse: false };
    case "PendingApproval":
      return {
        label: "Pending approval",
        tone: "warning",
        dot: true,
        pulse: false,
      };
    case "Incompatible":
      return {
        label: "Incompatible",
        tone: "critical",
        dot: true,
        pulse: false,
      };
    case "Degraded":
      return { label: "Degraded", tone: "warning", dot: true, pulse: false };
    case "Installing":
      return { label: "Installing", tone: "info", dot: true, pulse: true };
    case "Failed":
      return { label: "Failed", tone: "critical", dot: true, pulse: false };
    default:
      return {
        label: phase || "Unknown",
        tone: "neutral",
        dot: true,
        pulse: false,
      };
  }
}

function formatShortDigest(digest?: string): string | null {
  if (!digest) return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  const prefixIdx = trimmed.indexOf(":");
  if (prefixIdx >= 0) {
    const algo = trimmed.slice(0, prefixIdx);
    const hex = trimmed.slice(prefixIdx + 1);
    return `${algo}:${hex.slice(0, 12)}`;
  }
  return trimmed.slice(0, 12);
}

function validateOciRef(rawRef: string): ValidateOciRefResult {
  const ref = rawRef.trim();
  if (!ref) {
    return { valid: false, error: "OCI reference is required." };
  }
  if (/\s/.test(ref)) {
    return { valid: false, error: "OCI reference cannot contain whitespace." };
  }

  const lastSlash = ref.lastIndexOf("/");
  const lastSegment = lastSlash >= 0 ? ref.slice(lastSlash + 1) : ref;
  if (!lastSegment) {
    return { valid: false, error: "Enter a valid OCI image reference." };
  }

  const atIdx = lastSegment.indexOf("@");
  const nameAndTag = atIdx >= 0 ? lastSegment.slice(0, atIdx) : lastSegment;
  const digest = atIdx >= 0 ? lastSegment.slice(atIdx + 1) : undefined;

  const colonIdx = nameAndTag.indexOf(":");
  const tag = colonIdx >= 0 ? nameAndTag.slice(colonIdx + 1) : undefined;

  if (tag !== undefined && tag.toLowerCase() === "latest") {
    return {
      valid: false,
      error:
        "Floating :latest tag is blocked. Pin an immutable version tag (e.g. :v1.0.0) or digest (@sha256:...).",
    };
  }

  if (tag !== undefined && tag.length === 0) {
    return { valid: false, error: "Tag after ':' cannot be empty." };
  }

  if (digest !== undefined) {
    if (!/^sha256:[a-fA-F0-9]{12,}$/.test(digest)) {
      return {
        valid: false,
        error: "Digest must be a valid sha256 digest (e.g. @sha256:...).",
      };
    }
    return { valid: true };
  }

  if (!tag) {
    return {
      valid: false,
      error:
        "Pin a specific version tag (e.g. :v1.0.0) or digest (@sha256:...) instead of an untagged reference.",
    };
  }

  return { valid: true };
}

function getCapabilityMeta(capability: api.PluginCapability): CapabilityMeta {
  switch (capability) {
    case "component:read":
      return {
        capability,
        label: "Read component",
        description: "Read component status & revisions",
        mutating: false,
      };
    case "component:write":
      return {
        capability,
        label: "Write component",
        description: "Update component settings & rollback",
        mutating: true,
      };
    case "jobs:run":
      return {
        capability,
        label: "Run jobs",
        description: "Run & list component jobs",
        mutating: true,
      };
  }
}

function getLatestConditionMessage(
  conditions?: readonly api.PluginCondition[],
): string | null {
  if (!conditions || conditions.length === 0) return null;
  for (let i = conditions.length - 1; i >= 0; i -= 1) {
    const cond = conditions[i];
    if (cond && cond.message) {
      return cond.message;
    }
  }
  return null;
}

function buildDependentsTree(
  dependents: api.PluginDependentsResponse,
): TreeNode[] {
  return dependents.projects.map((proj) => {
    const projectComponentCount = proj.environments.reduce(
      (sum, env) => sum + env.components.length,
      0,
    );
    return {
      id: `project:${proj.project}`,
      label: proj.project,
      description: `${projectComponentCount} ${projectComponentCount === 1 ? "component" : "components"}`,
      icon: createElement(FolderIcon, { className: "size-3.5" }),
      children: proj.environments.map((env) => ({
        id: `project:${proj.project}:env:${env.environment}`,
        label: env.environment,
        description: `${env.components.length} ${env.components.length === 1 ? "component" : "components"}`,
        icon: createElement(LayersIcon, { className: "size-3.5" }),
        children: env.components.map((componentName) => ({
          id: `project:${proj.project}:env:${env.environment}:component:${componentName}`,
          label: componentName,
          icon: createElement(BoxIcon, { className: "size-3.5" }),
        })),
      })),
    };
  });
}

export const pluginUtils = {
  getPhaseMeta,
  formatShortDigest,
  validateOciRef,
  getCapabilityMeta,
  getLatestConditionMessage,
  buildDependentsTree,
};
