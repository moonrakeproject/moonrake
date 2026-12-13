import { Handle, type NodeProps, Position } from "@xyflow/react";
import {
  Broadcast,
  Cube,
  Database,
  GlobeSimple,
  HardDrives,
  Key,
  Lightning,
  MagnifyingGlass,
  Terminal,
} from "@phosphor-icons/react";
import { Spinner, StatusBadge, type StatusTone } from "@moonrake/ui";
import type { InstancePhase, StagedChangeOp } from "@/lib/api";
import { cn } from "@/lib/utils";

export type ComponentState =
  | "running"
  | "pending"
  | "deploying"
  | "failed"
  | "unknown";

export interface ComponentStatus {
  state: ComponentState;
  message?: string;
}

export function phaseToState(phase?: InstancePhase): ComponentState {
  switch (phase) {
    case "Running":
      return "running";
    case "Deploying":
      return "deploying";
    case "Pending":
      return "pending";
    case "Failed":
      return "failed";
    default:
      return "unknown";
  }
}

export interface ComponentNodeData extends Record<string, unknown> {
  label: string;
  image?: string;
  repo?: string;
  status: ComponentStatus;
  deployedAt?: string;
  readyReplicas?: number;
  replicas?: number;
  publicUrl?: string;
  selected?: boolean;
  stagedOp?: StagedChangeOp;
  hasTarget?: boolean;
  hasSource?: boolean;
  onClick?: () => void;
  onActivate?: () => void;
  onHover?: () => void;
}

function formatHost(url?: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//, "");
  }
}

function formatShortImage(image?: string, repo?: string): string | null {
  if (repo) return repo;
  if (!image) return null;
  const noDigest = image.split("@")[0] ?? image;
  const parts = noDigest.split("/");
  if (parts.length >= 2) {
    return parts.slice(-2).join("/");
  }
  return noDigest;
}

type ComponentRole =
  | "data"
  | "messaging"
  | "search"
  | "storage"
  | "auth"
  | "web"
  | "worker"
  | "api"
  | "generic";

function inferRole(name?: string, image?: string): ComponentRole {
  const hint = `${name ?? ""} ${image ?? ""}`.toLowerCase();
  if (
    /(valkey|redis|kv\b|postgres|database|mysql|mongo|db|cache|clickhouse|sqlite)/.test(
      hint,
    )
  ) {
    return "data";
  }
  if (/(nats|kafka|rabbit|broker|pubsub|messaging)/.test(hint)) {
    return "messaging";
  }
  if (/(meilisearch|meili|elastic|opensearch|typesense|search)/.test(hint)) {
    return "search";
  }
  if (/(seaweedfs|seaweed|minio|s3|storage|bucket|object)/.test(hint)) {
    return "storage";
  }
  if (/(keycloak|auth|oidc|sso|identity|iam)/.test(hint)) {
    return "auth";
  }
  if (/(web|frontend|site|app|docs|marketing|ui)/.test(hint)) {
    return "web";
  }
  if (/(worker|queue|cron|job|consumer|scheduler)/.test(hint)) {
    return "worker";
  }
  if (/(api|server|gateway|backend|graphql|grpc)/.test(hint)) {
    return "api";
  }
  return "generic";
}

const iconSizes = { xs: "size-3", sm: "size-3.5", md: "size-4" };

export function ComponentIcon({
  image,
  name,
  size = "md",
}: {
  image?: string;
  name?: string;
  size?: keyof typeof iconSizes;
}) {
  const sizeClass = iconSizes[size];
  const role = inferRole(name, image);
  if (role === "data") return <Database className={sizeClass} weight="regular" />;
  if (role === "messaging") return <Broadcast className={sizeClass} weight="regular" />;
  if (role === "search") return <MagnifyingGlass className={sizeClass} weight="regular" />;
  if (role === "storage") return <HardDrives className={sizeClass} weight="regular" />;
  if (role === "auth") return <Key className={sizeClass} weight="regular" />;
  if (role === "web") return <GlobeSimple className={sizeClass} weight="regular" />;
  if (role === "worker") return <Lightning className={sizeClass} weight="regular" />;
  if (role === "api") return <Terminal className={sizeClass} weight="regular" />;
  return <Cube className={sizeClass} weight="regular" />;
}

const stagedBadgeMeta: Record<
  StagedChangeOp,
  { label: string; tone: StatusTone }
> = {
  create: { label: "New", tone: "success" },
  update: { label: "Modified", tone: "warning" },
  delete: { label: "Removing", tone: "critical" },
};

export function ComponentNodeCard({
  label,
  image,
  repo,
  status,
  publicUrl,
  selected,
  stagedOp,
  onClick,
  onActivate,
  onHover,
}: ComponentNodeData) {
  const host = formatHost(publicUrl);
  const subtitle = host ?? formatShortImage(image, repo);
  const isProgressing =
    status.state === "pending" || status.state === "deploying";
  const isFailed = status.state === "failed";
  const showAlert = isFailed || isProgressing || Boolean(status.message);
  const badge = stagedOp ? stagedBadgeMeta[stagedOp] : null;

  return (
    <div className="relative w-[180px]">
      {badge && (
        <StatusBadge
          tone={badge.tone}
          size="sm"
          data-testid="component-staged-badge"
          className="pointer-events-none absolute -top-2.5 right-2 z-10 h-[18px] bg-card px-1.5 text-[10px] shadow-xs"
        >
          {badge.label}
        </StatusBadge>
      )}
      <div
        role="button"
        tabIndex={0}
        aria-label={`${label}, ${stagedOp ? `${stagedOp} staged` : status.state}`}
        className={cn(
          "relative flex min-h-[54px] w-full flex-col justify-center rounded-[8px] border bg-card px-3 py-2.5 cursor-pointer transition-all duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
          "shadow-[0_1px_2px_rgba(14,22,23,0.04),0_4px_12px_-4px_rgba(14,22,23,0.06)] hover:shadow-[0_2px_6px_rgba(14,22,23,0.06),0_10px_20px_-6px_rgba(14,22,23,0.09)]",
          "dark:shadow-[0_2px_10px_-2px_rgba(0,0,0,0.55),inset_0_1px_0_rgba(255,255,255,0.04)]",
          stagedOp === "delete" && "opacity-70",
          isFailed
            ? "border-rose-500/55 hover:border-rose-500/75"
            : selected
              ? "border-primary shadow-[0_0_0_1px_var(--primary),0_6px_20px_-8px_rgba(229,98,62,0.34)]"
              : stagedOp === "create"
                ? "border-dashed border-severity-success/55 hover:border-severity-success/80"
                : stagedOp === "update"
                  ? "border-severity-warning/50 hover:border-severity-warning/75"
                  : stagedOp === "delete"
                    ? "border-dashed border-severity-critical/50 hover:border-severity-critical/75"
                    : "border-border hover:border-border-strong",
        )}
        data-testid="component.node"
        data-name={label}
        data-state={status.state}
        data-staged-op={stagedOp}
        onClick={onClick}
        onMouseEnter={onHover}
        onFocus={onHover}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            (onActivate ?? onClick)?.();
          }
        }}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "shrink-0 transition-colors",
              selected ? "text-primary" : "text-muted-foreground",
            )}
          >
            <ComponentIcon image={image} name={label} size="sm" />
          </span>
          <p
            className="truncate text-[12.5px] font-semibold leading-4 tracking-[-0.015em] text-foreground"
            title={label}
          >
            {label}
          </p>
          {isProgressing && (
            <Spinner className="ml-auto size-3 shrink-0 text-sky-600 dark:text-sky-400" />
          )}
        </div>

        {subtitle && (
          <p
            className="mt-0.5 truncate pl-[20px] text-[11px] leading-3.5 text-muted-foreground/80"
            title={subtitle}
          >
            {subtitle}
          </p>
        )}

        {showAlert && (
          <p
            className={cn(
              "mt-2 truncate border-t border-border/60 pt-1.5 text-[11px]",
              isFailed
                ? "text-rose-600 dark:text-rose-400"
                : "text-muted-foreground",
            )}
            title={status.message ?? status.state}
          >
            {status.message ??
              (status.state === "deploying"
                ? "Deploying..."
                : status.state === "pending"
                  ? "Pending..."
                  : status.state)}
          </p>
        )}
      </div>
    </div>
  );
}

function isComponentNodeData(data: unknown): data is ComponentNodeData {
  return (
    typeof data === "object" &&
    data !== null &&
    "label" in data &&
    "status" in data
  );
}

export function ComponentNode({ data }: NodeProps) {
  if (!isComponentNodeData(data)) return null;
  return (
    <>
      <Handle
        type="target"
        position={Position.Left}
        className="!size-0 !border-0 !bg-transparent"
      />
      <ComponentNodeCard {...data} />
      <Handle
        type="source"
        position={Position.Right}
        className="!size-0 !border-0 !bg-transparent"
      />
    </>
  );
}
