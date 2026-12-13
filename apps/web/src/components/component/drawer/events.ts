import type { StatusTone } from "@moonrake/ui";
import type { ComponentEvent, EventCategory, EventSeverity } from "@/lib/api";

const CATEGORY_LABELS: Record<EventCategory, string> = {
  deploy: "Deploy",
  image: "Image",
  replica: "Replica",
  health: "Health",
  scaling: "Scaling",
  storage: "Storage",
  network: "Network",
  runtime: "Runtime",
};

const SEVERITY_TONES: Record<EventSeverity, StatusTone> = {
  info: "neutral",
  warning: "warning",
  error: "critical",
};

const SEVERITY_LABELS: Record<EventSeverity, string> = {
  info: "Info",
  warning: "Warning",
  error: "Error",
};

const SEVERITY_TEXT_CLASSES: Record<EventSeverity, string> = {
  info: "text-foreground",
  warning: "text-severity-warning-text",
  error: "text-severity-critical-text",
};

function categoryLabel(category: EventCategory): string {
  return CATEGORY_LABELS[category] ?? "Runtime";
}

function severityTone(severity: EventSeverity): StatusTone {
  return SEVERITY_TONES[severity] ?? "neutral";
}

function severityLabel(severity: EventSeverity): string {
  return SEVERITY_LABELS[severity] ?? "Info";
}

function severityTextClass(severity: EventSeverity): string {
  return SEVERITY_TEXT_CLASSES[severity] ?? "text-foreground";
}

function isAlert(event: Pick<ComponentEvent, "severity">): boolean {
  return event.severity === "warning" || event.severity === "error";
}

function timestamp(
  event: Pick<ComponentEvent, "firstSeen" | "lastSeen">,
): string {
  return event.lastSeen || event.firstSeen;
}

function title(
  event: Pick<ComponentEvent, "title" | "rawReason" | "kind">,
): string {
  return event.title || event.rawReason || event.kind;
}

function timeMs(event: Pick<ComponentEvent, "firstSeen" | "lastSeen">): number {
  const ts = timestamp(event);
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

function compareNewestFirst(a: ComponentEvent, b: ComponentEvent): number {
  const diff = timeMs(b) - timeMs(a);
  if (diff !== 0) return diff;
  return b.id.localeCompare(a.id);
}

export const componentEvents = {
  categoryLabel,
  severityTone,
  severityLabel,
  severityTextClass,
  isAlert,
  timestamp,
  title,
  compareNewestFirst,
};
