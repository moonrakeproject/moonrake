import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import * as observability from "./observability";
import { subscribe } from "./stream";
import type { ComponentEvent, EventCategory, EventSeverity } from "./types";

const EVENT_CATEGORIES: ReadonlySet<string> = new Set<EventCategory>([
  "deploy",
  "image",
  "replica",
  "health",
  "scaling",
  "storage",
  "network",
  "runtime",
]);

const EVENT_SEVERITIES: ReadonlySet<string> = new Set<EventSeverity>([
  "info",
  "warning",
  "error",
]);

function isComponentEvent(value: unknown): value is ComponentEvent {
  if (typeof value !== "object" || value === null) return false;
  if (!("id" in value) || typeof value.id !== "string" || !value.id) {
    return false;
  }
  if (!("kind" in value) || typeof value.kind !== "string") return false;
  if (
    !("category" in value) ||
    typeof value.category !== "string" ||
    !EVENT_CATEGORIES.has(value.category)
  ) {
    return false;
  }
  if (
    !("severity" in value) ||
    typeof value.severity !== "string" ||
    !EVENT_SEVERITIES.has(value.severity)
  ) {
    return false;
  }
  if (!("title" in value) || typeof value.title !== "string") return false;
  if (!("message" in value) || typeof value.message !== "string") return false;
  if (!("count" in value) || typeof value.count !== "number") return false;
  if (!("firstSeen" in value) || typeof value.firstSeen !== "string") {
    return false;
  }
  if (!("lastSeen" in value) || typeof value.lastSeen !== "string") {
    return false;
  }
  return true;
}

function eventTimeMs(
  e: Pick<ComponentEvent, "firstSeen" | "lastSeen">,
): number {
  const ts = e.lastSeen || e.firstSeen;
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

function compareEventsNewestFirst(
  a: ComponentEvent,
  b: ComponentEvent,
): number {
  const diff = eventTimeMs(b) - eventTimeMs(a);
  if (diff !== 0) return diff;
  return b.id.localeCompare(a.id);
}

// Opens an SSE subscription for live runtime events on an Instance
// and merges updates into the events query cache, deduplicated by id
// and ordered newest-first by lastSeen (falling back to firstSeen).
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
        const parsed: unknown = JSON.parse(data);
        if (!isComponentEvent(parsed)) return;
        const key = observability.events(project, env, component).queryKey;
        queryClient.setQueryData<ComponentEvent[]>(key, (prev) => {
          const list = prev ?? [];
          const idx = list.findIndex((e) => e.id === parsed.id);
          const next =
            idx >= 0
              ? list.map((e, i) => (i === idx ? parsed : e))
              : [...list, parsed];
          return next.sort(compareEventsNewestFirst);
        });
      } catch {
        // ignore malformed frames
      }
    });
  }, [project, env, component, queryClient]);
}
