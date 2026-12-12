import type { StatusTone } from "@moonrake/ui";
import type { AccessSubjectKind, BuiltinRole } from "@/lib/api";

export interface BuiltinRoleMeta {
  name: BuiltinRole;
  label: string;
  description: string;
  tone: StatusTone;
}

export const BUILTIN_ROLES: readonly BuiltinRoleMeta[] = [
  {
    name: "moonrake-viewer",
    label: "Viewer",
    description: "Read projects, environments, components, and status.",
    tone: "neutral",
  },
  {
    name: "moonrake-deployer",
    label: "Deployer",
    description: "Viewer access plus deploy, promote, scale, and read logs.",
    tone: "info",
  },
  {
    name: "moonrake-editor",
    label: "Editor",
    description:
      "Deployer access plus manage components, environments, variables, secrets, and registries.",
    tone: "warning",
  },
  {
    name: "moonrake-admin",
    label: "Admin",
    description: "Full administrative access including settings and access bindings.",
    tone: "success",
  },
];

export function isBuiltinRole(value: string): value is BuiltinRole {
  return (
    value === "moonrake-viewer" ||
    value === "moonrake-deployer" ||
    value === "moonrake-editor" ||
    value === "moonrake-admin"
  );
}

export function isSubjectKind(value: string): value is AccessSubjectKind {
  return value === "User" || value === "Group";
}

export function getBuiltinRoleMeta(roleName: string): BuiltinRoleMeta | undefined {
  return BUILTIN_ROLES.find((role) => role.name === roleName);
}
