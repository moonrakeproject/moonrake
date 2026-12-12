import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import * as instances from "./instances";
import { subscribe } from "./stream";
import type { Instance, InstanceStatus } from "./types";

// Opens an SSE subscription for an Environment's Instance statuses and
// patches the instances list cache live.
export function useEnvStatusStream(project: string, env: string) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!project || !env) return;
    const url = `/api/sse/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/status`;
    return subscribe(url, queryClient, (data) => {
      try {
        const statuses: Record<string, InstanceStatus> = JSON.parse(data);
        const queryKey = instances.list(project, env).queryKey;
        const prev = queryClient.getQueryData<Instance[]>(queryKey);
        if (!prev) return;
        const known = new Set(prev.map((inst) => inst.name));
        if (Object.keys(statuses).some((name) => !known.has(name))) {
          queryClient.invalidateQueries({ queryKey });
        }
        queryClient.setQueryData<Instance[]>(queryKey, (current) =>
          current?.map((inst) => {
            const nextStatus = statuses[inst.name];
            if (!nextStatus) return inst;
            return { ...inst, status: nextStatus };
          }),
        );
        for (const [name, status] of Object.entries(statuses)) {
          queryClient.setQueryData<Instance>(
            instances.get(project, env, name).queryKey,
            (current) => (current ? { ...current, status } : current),
          );
        }
      } catch {
        // ignore malformed frames
      }
    });
  }, [project, env, queryClient]);
}
