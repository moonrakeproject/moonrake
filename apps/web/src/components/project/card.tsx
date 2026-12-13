import { StatusBadge, type StatusTone } from "@moonrake/ui";
import { ArrowRight, Stack } from "@phosphor-icons/react";
import { Link } from "react-router";
import type * as api from "@/lib/api";

function phaseTone(phase?: api.ProjectPhase): StatusTone {
  switch (phase) {
    case "Active":
      return "success";
    case "Pending":
      return "info";
    case "Terminating":
      return "warning";
    default:
      return "neutral";
  }
}

export interface ProjectCardArgs {
  name: string;
  slug: string;
  phase?: api.ProjectPhase;
  environments?: readonly string[];
  href?: string;
  onClick?: () => void;
}

export function ProjectCard({
  name,
  slug,
  phase,
  environments = [],
  href,
  onClick,
}: ProjectCardArgs) {
  const showSlug = name.trim().toLowerCase() !== slug.toLowerCase();
  const visibleEnvs = environments.slice(0, 4);
  const overflowEnvs = environments.length - visibleEnvs.length;

  const shellClass =
    "group flex w-full cursor-pointer flex-col justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3.5 text-left transition-colors duration-150 hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

  const inner = (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[14px] font-medium tracking-[-0.012em] text-foreground">
              {name}
            </p>
            {phase && phase !== "Active" && (
              <StatusBadge
                tone={phaseTone(phase)}
                size="sm"
                dot
                pulse={phase === "Pending" || phase === "Terminating"}
              >
                {phase}
              </StatusBadge>
            )}
          </div>
          {showSlug && (
            <p className="truncate font-mono text-[11.5px] text-muted-foreground">
              {slug}
            </p>
          )}
        </div>

        <ArrowRight
          className="mt-0.5 size-4 shrink-0 text-muted-foreground/45 transition-all duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
          weight="regular"
        />
      </div>

      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Stack
          weight="regular"
          className="size-3.5 shrink-0 text-muted-foreground/70"
        />
        {visibleEnvs.length > 0 ? (
          <span className="truncate font-mono text-[11.5px]">
            {visibleEnvs.join(" · ")}
            {overflowEnvs > 0 ? ` · +${overflowEnvs}` : ""}
          </span>
        ) : (
          <span className="text-[11.5px]">No environments</span>
        )}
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
