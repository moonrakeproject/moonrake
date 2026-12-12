import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import * as observability from "./observability";
import { subscribe } from "./stream";
import type { ComponentEvent } from "./types";

// Opens an SSE subscription for live Kubernetes events on an Instance
// and merges updates into the events query cache.
export function useComponentEventsStream(
  project: string,
  env: string,
  component: string,
) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!project || !env || !component) return;
    const url = `/api/sse/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/components/${encodeURIComponent(component)}/events`;
    return subscribe(url, queryClient, (data) => {
      try {
        const incoming: ComponentEvent = JSON.parse(data);
        const key = observability.events(project, env, component).queryKey;
        queryClient.setQueryData<ComponentEvent[]>(key, (prev) => {
          const list = prev ?? [];
          const idx = list.findIndex((e) => e.id === incoming.id);
          if (idx >= 0) {
            const next = [...list];
            next[idx] = incoming;
            return next;
          }
          return [...list, incoming];
        });
      } catch {
        // ignore malformed frames
      }
    });
  }, [project, env, component, queryClient]);
}
