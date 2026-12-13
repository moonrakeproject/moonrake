import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { changesets } from "./changesets";
import { subscribe } from "./stream";
import type {
  Changeset,
  StagedChange,
  StagedChangeKind,
  StagedChangeOp,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStagedChangeKind(value: unknown): value is StagedChangeKind {
  return (
    value === "component" ||
    value === "instance" ||
    value === "secret" ||
    value === "environment"
  );
}

function isStagedChangeOp(value: unknown): value is StagedChangeOp {
  return value === "create" || value === "update" || value === "delete";
}

function parseStagedChange(value: unknown): StagedChange | null {
  if (!isRecord(value)) return null;
  if (!isStagedChangeKind(value.kind)) return null;
  if (typeof value.name !== "string") return null;
  if (!isStagedChangeOp(value.operation)) return null;

  const out: StagedChange = {
    kind: value.kind,
    name: value.name,
    operation: value.operation,
  };
  if (isRecord(value.patch)) {
    out.patch = value.patch;
  }
  if (typeof value.secretRef === "string") {
    out.secretRef = value.secretRef;
  }
  if (typeof value.actor === "string") {
    out.actor = value.actor;
  }
  if (typeof value.updatedAt === "string") {
    out.updatedAt = value.updatedAt;
  }
  return out;
}

function parseChangeset(value: unknown): Changeset | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.name !== "string" ||
    typeof value.project !== "string" ||
    typeof value.environment !== "string"
  ) {
    return null;
  }

  const parsedChanges: StagedChange[] = [];
  if (Array.isArray(value.changes)) {
    for (const item of value.changes) {
      const change = parseStagedChange(item);
      if (!change) return null;
      parsedChanges.push(change);
    }
  } else if (value.changes !== undefined && value.changes !== null) {
    return null;
  }

  const out: Changeset = {
    name: value.name,
    project: value.project,
    environment: value.environment,
    changes: parsedChanges,
  };
  if (typeof value.resourceVersion === "string") {
    out.resourceVersion = value.resourceVersion;
  }
  if (typeof value.createdAt === "string") {
    out.createdAt = value.createdAt;
  }
  if (typeof value.updatedAt === "string") {
    out.updatedAt = value.updatedAt;
  }
  return out;
}

// Opens an SSE subscription for an Environment's pending Changeset and updates
// the React Query cache live.
export function useChangesetStream(
  project: string,
  env: string,
  enabled = true,
) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled || !project || !env) return;
    const url = `/api/sse/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset`;
    return subscribe(url, queryClient, (data) => {
      try {
        const parsed: unknown = JSON.parse(data);
        const next = parseChangeset(parsed);
        if (!next) return;
        queryClient.setQueryData<Changeset>(
          changesets.get(project, env).queryKey,
          next,
        );
      } catch {
        // ignore malformed frames
      }
    });
  }, [project, env, enabled, queryClient]);
}
