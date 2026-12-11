import { queryOptions } from "@tanstack/react-query";
import { requestJSON } from "./client";
import type { ProjectCapability } from "./types";

export type Capabilities = Partial<Record<ProjectCapability, boolean>> & {
  actions?: Record<string, boolean>;
};

/**
 * What the current user may do in a project and, when env is given, in one
 * of its environments. The UI uses it to hide or disable actions; the API
 * enforces the same rules.
 */
export const project = (projectName: string, env?: string) =>
  queryOptions({
    queryKey: ["projects", projectName, "capabilities", env ?? ""] as const,
    queryFn: () => {
      const query = env ? `?environment=${encodeURIComponent(env)}` : "";
      return requestJSON<Capabilities>(
        `/projects/${encodeURIComponent(projectName)}/capabilities${query}`,
      );
    },
    staleTime: 5_000,
  });
