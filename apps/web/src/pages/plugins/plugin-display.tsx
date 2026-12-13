import {
  StatusBadge,
  type StatusTone,
  Tooltip,
  TooltipTrigger,
} from "@moonrake/ui";
import {
  AppWindow,
  Broadcast,
  Database,
  FolderSimple,
  Globe,
  HardDrives,
  Key,
  Lightning,
  MagnifyingGlass,
  PuzzlePiece,
  Stack,
  Table,
} from "@phosphor-icons/react";
import type * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { pluginUtils } from "./plugin-utils";

const KNOWN_PLUGINS: Record<string, { title: string; summary: string }> = {
  moonrake: {
    title: "Moonrake",
    summary:
      "Official components for apps, databases, caches, queues, search, storage, and identity",
  },
  app: {
    title: "App",
    summary: "Containers from an image or a GitHub repository",
  },
  database: {
    title: "Database",
    summary: "Relational database with SQL console and backups",
  },
  postgres: {
    title: "PostgreSQL",
    summary: "Relational database with SQL console and backups",
  },
  kv: {
    title: "Key-Value",
    summary: "In-memory cache and queue store with a key browser",
  },
  valkey: {
    title: "Valkey",
    summary: "In-memory cache with a key browser",
  },
  nats: {
    title: "NATS",
    summary: "JetStream messaging and live subject watcher",
  },
  clickhouse: {
    title: "ClickHouse",
    summary: "Column store for analytics and SQL queries",
  },
  meilisearch: {
    title: "Meilisearch",
    summary: "Full-text search with an interactive playground",
  },
  "object-storage": {
    title: "Object Storage",
    summary: "S3-compatible object storage and bucket browser",
  },
  seaweedfs: {
    title: "SeaweedFS",
    summary: "S3-compatible object storage and bucket browser",
  },
  keycloak: {
    title: "Keycloak",
    summary: "Identity, login, realms, and SSO",
  },
};

function humanizeSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function resolvePluginTitle(plugin: api.Plugin): string {
  const statusDisplayName = plugin.status.displayName?.trim();
  if (statusDisplayName) return statusDisplayName;
  const known = KNOWN_PLUGINS[plugin.name.toLowerCase()];
  if (known) return known.title;
  const firstType = plugin.status.componentTypes?.[0];
  if (
    plugin.status.componentTypes?.length === 1 &&
    firstType?.displayName?.trim()
  ) {
    return firstType.displayName.trim();
  }
  return humanizeSlug(plugin.name);
}

function resolvePluginDescription(plugin: api.Plugin): string {
  const statusDescription = plugin.status.description?.trim();
  if (statusDescription) return statusDescription;
  const known = KNOWN_PLUGINS[plugin.name.toLowerCase()];
  if (known) return known.summary;
  const types = plugin.status.componentTypes ?? [];
  if (types.length === 1 && types[0]?.description?.trim()) {
    return types[0].description.trim();
  }
  if (types.length > 0) {
    return `Provides ${types.map((t) => t.displayName || t.id).join(", ")}`;
  }
  const panels = plugin.status.panels ?? [];
  if (panels.length > 0) {
    return `Adds ${panels.map((p) => p.title || p.id).join(", ")}`;
  }
  return "Cluster plugin";
}

function formatPluginVersion(version?: string): string | null {
  if (!version) return null;
  const trimmed = version.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function formatScopeShort(plugin: api.Plugin): string {
  if (plugin.scope.type === "Cluster") return "All projects";
  const count = plugin.scope.projects?.length ?? 0;
  if (count === 0) return "No projects";
  if (count === 1) return plugin.scope.projects?.[0] ?? "1 project";
  return `${count} projects`;
}

export const pluginDisplay = {
  resolveTitle: resolvePluginTitle,
  resolveDescription: resolvePluginDescription,
  formatVersion: formatPluginVersion,
  formatScopeShort,
};

export interface PluginIconTileArgs {
  name: string;
  size?: "sm" | "default" | "lg";
}

export function PluginIconTile({ name, size = "default" }: PluginIconTileArgs) {
  const lower = name.toLowerCase();
  const iconClass =
    size === "sm" ? "size-4" : size === "lg" ? "size-5" : "size-[18px]";

  const icon =
    lower === "moonrake" ? (
      <Stack weight="regular" className={iconClass} />
    ) : lower.includes("app") ? (
      <AppWindow weight="regular" className={iconClass} />
    ) : lower.includes("postgres") ||
      lower.includes("database") ||
      lower.includes("sql") ? (
      <Database weight="regular" className={iconClass} />
    ) : lower.includes("clickhouse") ? (
      <Table weight="regular" className={iconClass} />
    ) : lower === "kv" ||
      lower.includes("valkey") ||
      lower.includes("redis") ? (
      <Lightning weight="regular" className={iconClass} />
    ) : lower.includes("nats") || lower.includes("queue") ? (
      <Broadcast weight="regular" className={iconClass} />
    ) : lower.includes("meili") || lower.includes("search") ? (
      <MagnifyingGlass weight="regular" className={iconClass} />
    ) : lower.includes("seaweed") ||
      lower.includes("s3") ||
      lower.includes("storage") ? (
      <HardDrives weight="regular" className={iconClass} />
    ) : lower.includes("keycloak") || lower.includes("auth") ? (
      <Key weight="regular" className={iconClass} />
    ) : (
      <PuzzlePiece weight="regular" className={iconClass} />
    );

  if (size === "sm") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center text-muted-foreground"
      >
        {icon}
      </span>
    );
  }

  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground/85",
        size === "lg" ? "size-10" : "size-9",
      )}
    >
      {icon}
    </div>
  );
}

export interface PluginStatusPillArgs {
  plugin: api.Plugin;
  size?: "sm" | "default";
}

export function PluginStatusPill({
  plugin,
  size = "sm",
}: PluginStatusPillArgs) {
  const meta = pluginUtils.getPhaseMeta(plugin.status.phase);
  const conditionMsg = pluginUtils.getLatestConditionMessage(
    plugin.status.conditions,
  );
  const tone: StatusTone = !plugin.enabled ? "neutral" : meta.tone;
  const label = !plugin.enabled ? "Disabled" : meta.label;

  const badge = (
    <StatusBadge
      variant="plain"
      size={size}
      tone={tone}
      dot
      pulse={Boolean(meta.pulse && plugin.enabled)}
      data-testid={`plugin-status-${plugin.name}`}
    >
      {label}
    </StatusBadge>
  );

  if (conditionMsg && plugin.status.phase !== "Ready") {
    return (
      <TooltipTrigger delay={180}>
        <span className="relative z-10 inline-flex">{badge}</span>
        <Tooltip placement="top" className="max-w-xs">
          {conditionMsg}
        </Tooltip>
      </TooltipTrigger>
    );
  }

  return badge;
}

export function PluginScopeLabel({ plugin }: { plugin: api.Plugin }) {
  const isCluster = plugin.scope.type === "Cluster";
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      {isCluster ? (
        <Globe weight="regular" className="size-3.5 shrink-0 opacity-70" />
      ) : (
        <FolderSimple
          weight="regular"
          className="size-3.5 shrink-0 opacity-70"
        />
      )}
      <span className="truncate">{formatScopeShort(plugin)}</span>
    </span>
  );
}
