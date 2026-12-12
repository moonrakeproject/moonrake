import { queryOptions } from "@tanstack/react-query";
import { requestJSON } from "./client";
import type { ComponentEvent, LogLine } from "./types";

export const logs = (
  project: string,
  env: string,
  component: string,
  limit = 200,
) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "components",
      component,
      "logs",
    ] as const,
    queryFn: async () => {
      const res = await requestJSON<{ lines: LogLine[] }>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/components/${encodeURIComponent(component)}/logs?limit=${limit}`,
      );
      return res.lines ?? [];
    },
  });

export const events = (project: string, env: string, component: string) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "components",
      component,
      "events",
    ] as const,
    queryFn: () =>
      requestJSON<ComponentEvent[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/components/${encodeURIComponent(component)}/events`,
      ),
  });
