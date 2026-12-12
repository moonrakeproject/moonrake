import { StatusBadge, type StatusTone } from "@moonrake/ui";
import { ArrowRight, Cube } from "@phosphor-icons/react";
import {
  Background,
  BackgroundVariant,
  type Node,
  ReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Link } from "react-router";
import { cn } from "@/lib/utils";

const imageSlugMap: Record<string, string> = {
  postgres: "postgresql",
  nginx: "nginx",
  redis: "redis",
  mysql: "mysql",
  mongo: "mongodb",
  mongodb: "mongodb",
  node: "nodedotjs",
  python: "python",
  ruby: "ruby",
  php: "php",
  golang: "go",
  go: "go",
  mariadb: "mariadb",
  rabbitmq: "rabbitmq",
  elasticsearch: "elasticsearch",
  grafana: "grafana",
  prometheus: "prometheus",
};

function getIconSlug(image?: string): string | null {
  if (!image) return null;
  const name = image.split(":")[0]?.split("/").pop() || "";
  return imageSlugMap[name] || null;
}

function MiniIcon({ image }: { image?: string }) {
  const slug = getIconSlug(image);
  if (!slug) return <Cube className="size-3 text-muted-foreground" weight="regular" />;
  const url = `https://cdn.simpleicons.org/${slug}`;
  return (
    <div
      className="size-3 bg-foreground/65"
      style={{
        maskImage: `url(${url})`,
        maskSize: "contain",
        maskRepeat: "no-repeat",
        maskPosition: "center",
        WebkitMaskImage: `url(${url})`,
        WebkitMaskSize: "contain",
        WebkitMaskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
      }}
    />
  );
}

export interface ProjectComponentSummary {
  id: string;
  name: string;
  image?: string;
  status: string;
}

type ComponentStatus = "running" | "pending" | "degraded" | "failed";

const statusBg: Record<ComponentStatus, string> = {
  running: "bg-card",
  pending: "bg-severity-info/5",
  degraded: "bg-severity-warning/5",
  failed: "bg-severity-critical/5",
};

const statusRing: Record<ComponentStatus, string> = {
  running: "ring-foreground/[0.08]",
  pending: "ring-severity-info/30",
  degraded: "ring-severity-warning/30",
  failed: "ring-severity-critical/30",
};

function MiniNode({
  data,
}: {
  data: { label: string; status: ComponentStatus; image?: string };
}) {
  const hasIssue = data.status !== "running";
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 rounded-md bg-card px-2.5 py-1.5 shadow-sm ring-1",
        statusRing[data.status],
        hasIssue && statusBg[data.status],
      )}
    >
      <MiniIcon image={data.image} />
      <span className="truncate text-[8px] font-medium text-foreground/75">
        {data.label}
      </span>
    </div>
  );
}

const nodeTypes = { mini: MiniNode };

const COLS = 3;
const X_GAP = 100;
const Y_GAP = 40;

function toComponentStatus(status: string): ComponentStatus {
  if (
    status === "running" ||
    status === "pending" ||
    status === "degraded" ||
    status === "failed"
  ) {
    return status;
  }
  return "pending";
}

export function MiniCanvas({
  components,
  className,
}: {
  components: ProjectComponentSummary[];
  className?: string;
}) {
  const nodes: Node[] = components.map((comp, i) => ({
    id: comp.id,
    position: { x: (i % COLS) * X_GAP, y: Math.floor(i / COLS) * Y_GAP },
    data: {
      label: comp.name,
      status: toComponentStatus(comp.status),
      image: comp.image,
    },
    type: "mini",
    draggable: false,
    selectable: false,
    connectable: false,
  }));

  return (
    <div className={cn("h-28 overflow-hidden", className)}>
      <ReactFlow
        nodes={nodes}
        edges={[]}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.4, maxZoom: 1.5, minZoom: 1.5 }}
        zoomOnScroll={false}
        zoomOnPinch={false}
        zoomOnDoubleClick={false}
        panOnScroll={false}
        panOnDrag={false}
        preventScrolling={false}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={14} size={0.6} />
      </ReactFlow>
    </div>
  );
}

export type ProjectStatus = "healthy" | "pending" | "degraded" | "failed";

const statusBorderClass: Record<ProjectStatus, string> = {
  healthy: "border-border",
  pending: "border-severity-info/30",
  degraded: "border-severity-warning/30",
  failed: "border-severity-critical/30",
};

const statusToneMap: Record<ProjectStatus, StatusTone> = {
  healthy: "success",
  pending: "info",
  degraded: "warning",
  failed: "critical",
};

export interface ProjectCardProps {
  name: string;
  slug?: string;
  status?: ProjectStatus;
  statusMessage?: string;
  components?: ProjectComponentSummary[];
  href?: string;
  onClick?: () => void;
}

export function ProjectCard({
  name,
  slug,
  status,
  statusMessage,
  components = [],
  href,
  onClick,
}: ProjectCardProps) {
  const shellClass = cn(
    "group block w-full cursor-pointer overflow-hidden rounded-[10px] border bg-card text-left shadow-[0_1px_2px_rgba(14,22,23,0.03)] transition-colors duration-150 hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)] dark:hover:border-white/[0.16]",
    status ? statusBorderClass[status] : "border-border",
  );

  const inner = (
    <>
      {components.length > 0 ? (
        <MiniCanvas
          components={components}
          className="border-b border-border bg-surface/45"
        />
      ) : (
        <div className="relative flex h-28 items-center justify-center overflow-hidden border-b border-border bg-surface/55 bg-[radial-gradient(color-mix(in_oklch,var(--foreground)_11%,transparent)_1px,transparent_1px)] [background-size:14px_14px]">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-card/85 px-2 py-1 text-[11px] text-muted-foreground backdrop-blur-[2px]">
            <Cube className="size-3 text-muted-foreground/75" weight="regular" />
            No components
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-[13.5px] font-medium tracking-[-0.012em] text-foreground">
            {name}
          </p>
          {slug && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
              {slug}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {status && status !== "healthy" && statusMessage && (
            <StatusBadge
              tone={statusToneMap[status]}
              size="sm"
              dot
              pulse={status === "pending"}
            >
              {statusMessage}
            </StatusBadge>
          )}
          <ArrowRight
            className="size-3.5 text-muted-foreground/50 transition-all duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
            weight="regular"
          />
        </div>
      </div>
    </>
  );

  if (href) {
    return (
      <Link
        to={href}
        className={shellClass}
        data-testid="project-card"
        data-slug={slug}
      >
        {inner}
      </Link>
    );
  }

  return (
    <button
      type="button"
      className={shellClass}
      onClick={onClick}
      data-testid="project-card"
      data-slug={slug}
    >
      {inner}
    </button>
  );
}
